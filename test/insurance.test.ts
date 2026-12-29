import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readPolicy } from '../src/insurance/policy-reader.ts';
import { type InsurancePolicy, lastDayOfNotice, parsePolicyForm, yearlyPremiums } from '../src/insurance/policy.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

const HOUSEHOLD = `Muster Versicherung AG
Hausratversicherung
Police Nr. 12.345.678
Vertragsdauer: 01.01.2025 - 31.12.2027
Kündigungsfrist: 3 Monate
Versicherungssumme Hausrat CHF 60'000
Selbstbehalt pro Schadenfall CHF 200
Jahresprämie CHF 312.40
`;

test('reads a policy document', () => {
    assert.deepEqual(readPolicy(HOUSEHOLD), {
        kind: 'HOUSEHOLD',
        person: null,
        policyNumber: '12.345.678',
        coverage: null,
        items: [{ name: 'Hausrat', covered: true, limitMinor: 6000000n, deductibleMinor: null }],
        currency: 'CHF',
        deductibleMinor: 20000n,
        premiumMinor: 31240n,
        premiumPeriod: 'YEAR',
        endDate: '2027-12-31',
        cancelBy: '2027-09-30',
    });
});

test('reads a health policy where the 10% share is not an amount', () => {
    const p = readPolicy("Krankenversicherung nach KVG\nFranchise: CHF 2'500\nSelbstbehalt 10%\nMonatliche Prämie Fr. 312.05\nKündigung schriftlich bis 30. November 2026");
    assert.deepEqual([p.kind, p.deductibleMinor, p.premiumMinor, p.premiumPeriod, p.cancelBy], ['HEALTH', 250000n, 31205n, 'MONTH', '2026-11-30']);
});

test('leaves unclear values empty instead of guessing', () => {
    const p = readPolicy('Selbstbehalt Diebstahl CHF 200\nSelbstbehalt Elementar CHF 500\nPrämie Hausrat CHF 100.00\nPrämie Glas CHF 40.00\nVertragsende auf Anfrage');
    assert.deepEqual([p.deductibleMinor, p.premiumMinor, p.premiumPeriod, p.endDate, p.cancelBy], [null, null, null, null, null]);
    assert.equal(readPolicy('Prämie Hausrat CHF 100.00\nPrämie Glas CHF 40.00\nTotal Prämie CHF 140.00').premiumMinor, 14000n);
    assert.equal(readPolicy('').kind, 'OTHER');
});

test('the last day of notice is never too late', () => {
    assert.equal(lastDayOfNotice('2026-12-31', 3), '2026-09-30');
    assert.equal(lastDayOfNotice('2027-01-01', 3), '2026-09-30');
    assert.equal(lastDayOfNotice('2027-05-31', 3), '2027-02-28');
    assert.equal(lastDayOfNotice('2027-06-15', 3), '2027-03-15');
    assert.equal(lastDayOfNotice('2027-02-28', 1), '2027-01-31');
});

test('checks the form', () => {
    const ok = parsePolicyForm('x', { insurer: ' Muster AG ', premium: "1’200.50", premiumPeriod: 'YEAR' });
    assert.deepEqual([ok.insurer, ok.kind, ok.currency, ok.premiumMinor, ok.deductibleMinor], ['Muster AG', 'OTHER', 'CHF', 120050n, null]);
    for (const bad of [
        {}, { insurer: 'A', premium: '10' }, { insurer: 'A', deductible: '-5' }, { insurer: 'A', deductible: '1e3' },
        { insurer: 'A', cancelBy: '2026-02-30' }, { insurer: 'A', endDate: '2026-01-01', cancelBy: '2026-02-01' },
        { insurer: 'A', kind: 'BOAT' }, { insurer: 'A', docAsn: '1' }, { insurer: 5 }, { insurer: 'A', coverage: 'x'.repeat(501) },
    ]) {
        assert.throws(() => parsePolicyForm('x', bad), JSON.stringify(bad));
    }
});

test('adds up premiums per year and currency', () => {
    const base = parsePolicyForm('x', { insurer: 'A' });
    const policies: InsurancePolicy[] = [
        { ...base, premiumMinor: 1005n, premiumPeriod: 'MONTH' },
        { ...base, premiumMinor: 5000n, premiumPeriod: 'HALF_YEAR' },
        { ...base, premiumMinor: 100n, premiumPeriod: 'QUARTER', currency: 'EUR' },
        base,
    ];
    assert.deepEqual(yearlyPremiums(policies), [{ currency: 'CHF', amountMinor: 22060n }, { currency: 'EUR', amountMinor: 400n }]);
});

test('policies can be added from a document, changed and removed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'insurance-'));
    const server = createSinghGlobalServer({
        sqlitePath: join(dir, 'x.sqlite'),
        vaultDir: join(dir, 'vault'),
        importsDir: join(dir, 'none'),
        inboxDir: join(dir, 'none'),
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const send = async (method: string, path: string, body?: unknown) => {
        const res = await fetch(base + path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: res.status, data: await res.json() };
    };
    try {
        assert.deepEqual((await send('GET', '/insurance')).data.policies, []);
        const upload = await send('POST', '/upload/document', { filename: 'police.txt', contentBase64: Buffer.from(HOUSEHOLD).toString('base64') });
        const { asn } = upload.data.document;

        const { suggestion } = (await send('GET', `/insurance/suggestion/${asn}`)).data;
        assert.deepEqual([suggestion.docAsn, suggestion.insurer, suggestion.deductible, suggestion.cancelBy], [asn, 'Muster Versicherung AG', '200.00', '2027-09-30']);
        assert.deepEqual((await send('GET', '/insurance')).data.policies, [], 'nothing is saved before the user confirms');

        const created = await send('POST', '/insurance', suggestion);
        assert.equal(created.status, 201);
        const { id } = created.data.policy;
        const changed = await send('PUT', `/insurance/${id}`, { ...suggestion, deductible: '500' });
        assert.equal(changed.data.policy.deductible, '500.00');

        const list = (await send('GET', '/insurance')).data;
        assert.equal(list.policies.length, 1);
        assert.deepEqual(list.yearly, [{ currency: 'CHF', amountSwiss: '312.40' }]);

        assert.equal((await send('POST', '/insurance', { insurer: 'A', docAsn: 999 })).status, 400);
        assert.equal((await send('GET', '/insurance/suggestion/999')).status, 404);
        assert.equal((await send('PUT', '/insurance/00000000-0000-0000-0000-000000000000', suggestion)).status, 404);
        assert.equal((await send('DELETE', `/insurance/${id}`)).status, 200);
        assert.equal((await send('DELETE', `/insurance/${id}`)).status, 404);
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});
