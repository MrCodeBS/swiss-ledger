import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveBinary } from '../src/cobol/client.ts';
import { detectAmount } from '../src/dms/classifier.ts';
import { checkItemsWithCobol, matchDocumentsWithCobol } from '../src/cobol/policy.ts';
import { findOverlaps, insuranceOverview } from '../src/insurance/overview.ts';
import { type CoverageItem, parsePolicyForm } from '../src/insurance/policy.ts';
import { documentRole, readPolicy } from '../src/insurance/policy-reader.ts';
import { checkItems, matchDocuments, type PolicyDocument, type PolicyKey, renewPolicy } from '../src/insurance/renewals.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

const household = (end = '31.12.2028', number = '12.345.678') => `Muster Versicherungen AG
Police Nr. ${number}
Hausrat- und Privathaftpflichtversicherung
Vertragsdauer 01.01.2026 bis ${end}
Kündigungsfrist 3 Monate
Versicherte Leistungen   Versicherungssumme   Selbstbehalt
Feuer   CHF 80'000   CHF 0
Einfacher Diebstahl auswärts   CHF 2'000   CHF 200
Glasbruch   3000.–   200.–
Privathaftpflicht   CHF 5'000'000   –
Jahresprämie total CHF 312.40
Nicht versichert: Erdbeben, Vandalismus
`;
const HEALTH = `Muster Krankenkasse AG
Versicherungspolice 2026 gültig ab 01.01.2026
Obligatorische Krankenpflegeversicherung KVG Franchise CHF 2'500 CHF 280.50
Zusatzversicherung Ambulant CHF 18.20
Zahnversicherung CHF 12.00
Unfalldeckung ausgeschlossen
Monatsprämie total CHF 310.70
`;
const BILL = `Muster Versicherungen AG
Prämienrechnung
Police 12.345.678
Rechnung Nr. 99
Zahlbar bis 31.01.2027
Prämie total CHF 330.00
`;

const short = (items: readonly CoverageItem[]) =>
    items.map((i) => `${i.covered ? '+' : '-'} ${i.name} ${i.limitMinor ?? '?'} ${i.deductibleMinor ?? '?'}`);

test('reads what a policy covers, up to which amount and what it excludes', () => {
    const policy = readPolicy(household());
    assert.deepEqual(short(policy.items), [
        '+ Feuer 8000000 0',
        '+ Einfacher Diebstahl auswärts 200000 20000',
        '+ Glasbruch 300000 20000',
        '+ Privathaftpflicht 500000000 ?',
        '- Erdbeben ? ?',
        '- Vandalismus ? ?',
    ]);
    assert.deepEqual([policy.kind, policy.coverage, policy.policyNumber], ['HOUSEHOLD', null, '12.345.678']);
});

test('an amount without a label is not taken for the insured sum', () => {
    const policy = readPolicy(HEALTH);
    assert.deepEqual(short(policy.items), [
        '+ Obligatorische Krankenpflegeversicherung KVG ? 250000',
        '+ Zusatzversicherung Ambulant ? ?',
        '+ Zahnversicherung ? ?',
        '- Unfalldeckung ? ?',
    ]);
    assert.deepEqual([policy.kind, policy.premiumMinor, policy.premiumPeriod], ['HEALTH', 31070n, 'MONTH']);
});

test('columns are read by their heading, not by their order', () => {
    const swapped = readPolicy('Leistung  Selbstbehalt  Versicherungssumme\nFeuer  CHF 200  CHF 80000');
    assert.deepEqual(short(swapped.items), ['+ Feuer 8000000 20000']);
    const premium = readPolicy('Deckung  Versicherungssumme  Prämie\nGlasbruch  CHF 3000  CHF 40.00');
    assert.deepEqual(short(premium.items), ['+ Glasbruch 300000 ?']);
    const oneOfTwo = readPolicy('Leistung  Versicherungssumme  Selbstbehalt\nGlasbruch  CHF 200');
    assert.deepEqual(short(oneOfTwo.items), ['+ Glasbruch ? ?'], 'it could be either');
    const labelled = readPolicy('Diebstahl auswärts: Versicherungssumme CHF 2000, Selbstbehalt CHF 200');
    assert.deepEqual(short(labelled.items), ['+ Diebstahl auswärts 200000 20000']);
});

test('finds exclusions in lists and sentences', () => {
    const list = readPolicy('Nicht versichert sind:\n- Schäden durch Haustiere\n• Krieg\nKontakt: Muster AG');
    assert.deepEqual(short(list.items), ['- Schäden durch Haustiere ? ?', '- Krieg ? ?']);
    assert.deepEqual(short(readPolicy('Grobfahrlässigkeit: nicht versichert').items), ['- Grobfahrlässigkeit ? ?']);
    assert.deepEqual(short(readPolicy('Not covered: Earthquake').items), ['- Earthquake ? ?']);
    assert.deepEqual(short(readPolicy('Unfalldeckung: Nein').items), ['- Unfalldeckung ? ?']);
    assert.deepEqual(short(readPolicy('Ohne Unfall CHF 0.00').items), ['- Unfall ? ?']);
    assert.deepEqual(readPolicy('Ohne Kündigung verlängert sich der Vertrag.').items, []);
});

test('an insured sum is not what the document costs', () => {
    assert.equal(detectAmount("Versicherungssumme Privathaftpflicht CHF 10'000'000.00\nJahresprämie CHF 98.00").amountMinor, 9800n);
    assert.equal(detectAmount("Leistung  Versicherungssumme\nFeuer  CHF 80'000.00").amountMinor, 0n);
    assert.equal(detectAmount('Tasche CHF 80.00\nHut CHF 20.00').amountMinor, 8000n);
});

test('tells a policy from its bill and from other letters', () => {
    assert.equal(documentRole(household()), 'POLICY');
    assert.equal(documentRole(HEALTH), 'POLICY');
    assert.equal(documentRole(BILL), 'BILL');
    assert.equal(readPolicy(BILL).policyNumber, '12.345.678');
    assert.equal(documentRole('Muster Krankenkasse AG\nLeistungsabrechnung\nIhre Police 12.345.678\nArzt CHF 80.00'), 'OTHER');
    assert.equal(documentRole('Guten Tag\nDanke für Ihren Anruf.'), 'OTHER');
});

const policyKey = (no: number, number: string, insurer = 'MUSTER AG', kind = 'HOUSEHOLD', endDate = '2027-12-31'): PolicyKey => ({ no, number, insurer, kind, endDate });
const documentKey = (no: number, number: string, role: PolicyDocument['role'] = 'POLICY', insurer = 'MUSTER AG', kind = 'HOUSEHOLD', endDate = '2028-12-31'): PolicyDocument => ({ no, number, role, insurer, kind, endDate });

const MATCH_CASES: Array<[PolicyKey[], PolicyDocument, string, number | null]> = [
    [[], documentKey(1, '12345678'), 'NEW', null],
    [[policyKey(1, '12345678')], documentKey(1, '12345678'), 'RENEWAL', 1],
    [[policyKey(1, '12345678')], documentKey(1, '12345678', 'POLICY', 'MUSTER AG', 'HOUSEHOLD', '2027-12-31'), 'SAME', 1],
    [[policyKey(1, '12345678')], documentKey(1, '12345678', 'POLICY', 'MUSTER AG', 'HOUSEHOLD', ''), 'MAYBE', 1],
    [[policyKey(1, '12345678')], documentKey(1, '12345678', 'BILL', 'ANDERS GESCHRIEBEN', 'OTHER', ''), 'BILL', 1],
    [[policyKey(1, '12345678')], documentKey(1, '99999999'), 'NEW', null],
    [[policyKey(1, '')], documentKey(1, '12345678'), 'MAYBE', 1],
    [[policyKey(1, ''), policyKey(2, '')], documentKey(1, ''), 'NEW', null],
    [[policyKey(1, ''), policyKey(2, '12345678')], documentKey(1, '12345678'), 'RENEWAL', 2],
    [[policyKey(1, '')], documentKey(1, '', 'POLICY', 'MUSTER AG', 'LEGAL'), 'NEW', null],
    [[policyKey(1, '')], documentKey(1, '', 'BILL', 'MUSTER AG', 'OTHER', ''), 'MAYBE', 1],
    [[policyKey(1, '')], documentKey(1, '', 'BILL', 'FREMD AG', 'OTHER', ''), 'NEW', null],
    // The same kind from another insurer: a change of insurer, if only one policy can be meant.
    [[policyKey(1, '12345678')], documentKey(1, '99999999', 'POLICY', 'FREMD AG'), 'SWITCH', 1],
    [[policyKey(1, '')], documentKey(1, '', 'POLICY', 'FREMD AG'), 'SWITCH', 1],
    [[policyKey(1, '12345678'), policyKey(2, '22345678')], documentKey(1, '99999999', 'POLICY', 'FREMD AG'), 'NEW', null],
    [[policyKey(1, '12345678')], documentKey(1, '99999999', 'POLICY', 'FREMD AG', 'LEGAL'), 'NEW', null],
    [[policyKey(1, '12345678', 'MUSTER AG', 'OTHER')], documentKey(1, '99999999', 'POLICY', 'FREMD AG', 'OTHER'), 'NEW', null],
    [[policyKey(1, '12345678')], documentKey(1, '99999999', 'BILL', 'FREMD AG'), 'NEW', null],
    [[policyKey(1, '12345678'), policyKey(2, '', 'FREMD AG')], documentKey(1, '99999999', 'POLICY', 'FREMD AG'), 'MAYBE', 2],
];

test('matches renewals and bills to the policy that is already there', () => {
    for (const [policies, doc, result, policy] of MATCH_CASES) {
        assert.deepEqual(matchDocuments(policies, [doc]), [{ no: 1, result, policy }], JSON.stringify([policies, doc]));
    }
});

test('a renewal changes only what the new policy says', () => {
    const form = { insurer: 'Muster AG', policyNumber: '1', endDate: '2027-12-31', cancelBy: '2027-09-30', premium: '100', premiumPeriod: 'YEAR', deductible: '200', items: [{ name: 'Glas' }] };
    const stored = parsePolicyForm('x', form);
    const renewed = renewPolicy(stored, parsePolicyForm('', { insurer: 'MUSTER', docAsn: 7, endDate: '2028-12-31', premium: '120' , premiumPeriod: 'YEAR' }));
    assert.deepEqual(renewed, { ...stored, docAsn: 7, endDate: '2028-12-31', cancelBy: null, premiumMinor: 12000n });
    const euro = renewPolicy(stored, parsePolicyForm('', { insurer: 'MUSTER', currency: 'EUR' }));
    assert.deepEqual([euro.premiumMinor, euro.deductibleMinor, euro.endDate, euro.cancelBy], [null, null, '2027-12-31', '2027-09-30']);
});

test('flags amounts that cannot be right', () => {
    const items: CoverageItem[] = [
        { name: 'a', covered: true, limitMinor: 200000n, deductibleMinor: 20000n },
        { name: 'b', covered: true, limitMinor: 20000n, deductibleMinor: 200000n },
        { name: 'c', covered: true, limitMinor: 0n, deductibleMinor: null },
        { name: 'd', covered: true, limitMinor: null, deductibleMinor: 20000n },
        { name: 'e', covered: true, limitMinor: 20000n, deductibleMinor: 20000n },
        { name: 'f', covered: false, limitMinor: null, deductibleMinor: null },
    ];
    assert.deepEqual(checkItems(items), [false, true, true, false, true, false]);
    assert.deepEqual(checkItemsWithCobol(items).toCheck, [false, true, true, false, true, false]);
    assert.deepEqual(checkItemsWithCobol([]).toCheck, []);
});

test('COBOL and TypeScript match policies and check amounts alike', { skip: !resolveBinary('policy_check') && 'needs GnuCOBOL' }, () => {
    for (const [policies, doc] of MATCH_CASES) {
        assert.deepEqual(matchDocumentsWithCobol(policies, [doc]), { matches: matchDocuments(policies, [doc]), engine: 'gnucobol' });
    }
    const amounts = [null, 0n, 1n, 19999n, 20000n, 999999999999999n];
    const items = amounts.flatMap((limitMinor) => amounts.map((deductibleMinor) => ({ name: 'x', covered: true, limitMinor, deductibleMinor })));
    assert.deepEqual(checkItemsWithCobol(items), { toCheck: checkItems(items), engine: 'gnucobol' });
});

test('the overview counts coverage inside combined policies', () => {
    const policy = (form: object) => parsePolicyForm('x', { insurer: 'A', ...form });
    const overview = insuranceOverview(
        [
            policy({ kind: 'HOUSEHOLD', items: [{ name: 'Privathaftpflicht', covered: true }, { name: 'Rechtsschutz', covered: false }] }),
            policy({ kind: 'TRAVEL', endDate: '2025-12-31' }),
        ],
        '2026-12-29',
    );
    const status = Object.fromEntries(overview.map((o) => [o.kind, o.status]));
    assert.deepEqual([status.HOUSEHOLD, status.LIABILITY, status.LEGAL, status.TRAVEL, status.HEALTH], ['FOUND', 'FOUND', 'NOT_FOUND', 'ENDED', 'NOT_FOUND']);
});

test('warns when two current policies cover the same', () => {
    const policy = (id: string, form: object) => parsePolicyForm(id, { insurer: id, ...form });
    const household = policy('home', { kind: 'HOUSEHOLD', items: [{ name: 'Privathaftpflicht' }] });
    const liability = policy('liability', { kind: 'LIABILITY', endDate: '2027-12-31' });
    const car = policy('car', { kind: 'VEHICLE', items: [{ name: 'Haftpflicht' }] });
    const ended = policy('ended', { kind: 'HOUSEHOLD', endDate: '2025-12-31' });
    const other = policy('other', { kind: 'OTHER' });
    const all = [household, liability, car, ended, other];
    const today = '2026-12-29';
    assert.deepEqual(findOverlaps(household, all, today), [{ policyId: 'liability', kinds: ['LIABILITY'], sameKind: false }]);
    assert.deepEqual(findOverlaps(policy('new', { kind: 'HOUSEHOLD' }), all, today), [{ policyId: 'home', kinds: ['HOUSEHOLD'], sameKind: true }]);
    assert.deepEqual(findOverlaps(policy('new', { kind: 'OTHER' }), all, today), []);
    const twice = insuranceOverview(all, today).filter((o) => o.insuredTwice).map((o) => o.kind);
    assert.deepEqual(twice, ['LIABILITY']);
});

test('checks coverage lines from the form', () => {
    const { items } = parsePolicyForm('x', { insurer: 'A', items: [{ name: ' Glas ', covered: true, limit: "3'000", deductible: '' }] });
    assert.deepEqual(items, [{ name: 'Glas', covered: true, limitMinor: 300000n, deductibleMinor: null }]);
    for (const bad of ['x', [null], [{ name: '' }], [{ name: 'a', limit: '-1' }], [{ name: 'a', covered: 'yes' }], [{ name: 'a'.repeat(101) }], Array.from({ length: 61 }, () => ({ name: 'a' }))]) {
        assert.throws(() => parsePolicyForm('x', { insurer: 'A', items: bad }), JSON.stringify(bad).slice(0, 80));
    }
});

test('uploaded policies are suggested, renewed and never counted without a yes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coverage-'));
    const server = createSinghGlobalServer({ sqlitePath: join(dir, 'x.sqlite'), vaultDir: join(dir, 'vault'), seedFixtures: false });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    // biome-ignore lint: test helper
    const send = async (method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> => {
        const res = await fetch(base + path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: res.status, data: await res.json() };
    };
    const upload = async (filename: string, text: string) =>
        (await send('POST', '/upload/document', { filename, contentBase64: Buffer.from(text).toString('base64') })).data.document.asn as number;
    const insurance = async () => (await send('GET', '/insurance')).data;
    const found = async () => (await insurance()).suggestions.map((s: { asn: number; result: string }) => [s.asn, s.result]);
    try {
        const first = await upload('police.txt', household());
        await upload('brief.txt', 'Muster Versicherungen AG\nKrankenkasse\nDanke für Ihren Anruf.');
        const { policies, suggestions, overview } = await insurance();
        assert.deepEqual([policies, suggestions.length, suggestions[0].result], [[], 1, 'NEW']);
        assert.ok(overview.every((o: { status: string }) => o.status === 'NOT_FOUND'), 'nothing counts before it is saved');

        const created = await send('POST', '/insurance', suggestions[0].policy);
        assert.equal(created.status, 201);
        const { id, items } = created.data.policy;
        assert.deepEqual(items[1], { name: 'Einfacher Diebstahl auswärts', covered: true, limit: '2000.00', limitSwiss: "2'000.00", deductible: '200.00', deductibleSwiss: '200.00', toCheck: false });
        assert.deepEqual(await found(), []);

        const bill = await upload('rechnung.txt', BILL);
        const renewal = await upload('police-neu.txt', household('31.12.2029'));
        const next = await insurance();
        assert.deepEqual((await found()).sort(), [[bill, 'BILL'], [renewal, 'RENEWAL']]);
        assert.ok(next.suggestions.every((s: { policyId: string }) => s.policyId === id));

        assert.equal((await send('POST', `/insurance/documents/${bill}`, { policyId: id })).status, 200);
        const change = next.suggestions.find((s: { asn: number }) => s.asn === renewal).policy;
        assert.equal((await send('PUT', `/insurance/${id}`, change)).status, 200);
        assert.deepEqual(await found(), [], 'neither the bill nor the old policy comes back');
        const [policy] = (await insurance()).policies;
        assert.deepEqual([policy.endDate, policy.docAsn, policy.otherDocs], ['2029-12-31', renewal, [first, bill]]);

        const other = await upload('andere.txt', household('31.12.2028', '87.654.321'));
        assert.deepEqual(await found(), [[other, 'NEW']]);
        assert.equal((await send('POST', `/insurance/documents/${other}`, { policyId: null })).status, 200);
        assert.deepEqual(await found(), []);

        assert.equal((await send('POST', '/insurance/documents/999', { policyId: null })).status, 404);
        assert.equal((await send('POST', `/insurance/documents/${other}`, { policyId: 'x' })).status, 400);
        assert.equal((await send('PUT', `/insurance/${id}`, { insurer: 'B' })).data.policy.items.length, items.length, 'lines stay when they are not sent');

        // A second policy of the same kind may mean paying twice.
        await send('PUT', `/insurance/${id}`, { insurer: 'Muster Versicherungen AG', kind: 'HOUSEHOLD', policyNumber: '12.345.678' });
        const second = await upload('zweite.txt', household('31.12.2028', '44.444.444'));
        const [double] = (await insurance()).suggestions;
        assert.deepEqual([double.asn, double.result, double.overlaps[0].policyId, double.overlaps[0].sameKind], [second, 'NEW', id, true]);
        await send('POST', `/insurance/documents/${second}`, { policyId: null });

        // A change of insurer: the new policy takes the place and the documents of the old one.
        const fremd = await upload('fremd.txt', household('31.12.2030', '55.666.777').replaceAll('Muster', 'Fremd'));
        const [change2] = (await insurance()).suggestions;
        assert.deepEqual([change2.asn, change2.result, change2.policyId, change2.renewed], [fremd, 'SWITCH', id, null]);
        assert.equal((await send('POST', '/insurance', { ...change2.policy, replaces: 'x' })).status, 400);
        assert.equal((await insurance()).policies.length, 1, 'nothing is saved when the old policy is unknown');
        const replaced = await send('POST', '/insurance', { ...change2.policy, replaces: id });
        assert.equal(replaced.status, 201);
        const after = await insurance();
        assert.deepEqual(after.policies.map((p: { id: string; docAsn: number; otherDocs: number[] }) => [p.id, p.docAsn, p.otherDocs]), [
            [replaced.data.policy.id, fremd, [first, bill, renewal]],
        ]);
        assert.deepEqual(after.suggestions, []);

        await send('DELETE', `/insurance/${replaced.data.policy.id}`);
        assert.deepEqual(await found(), [], 'a policy you deleted is not suggested again');
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});
