import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { classifyAndExtractDocument } from '../src/dms/classifier.ts';
import { parsePolicyForm } from '../src/insurance/policy.ts';
import { documentRole, readPolicies, readPolicy } from '../src/insurance/policy-reader.ts';
import { findOverlaps, insuranceOverview } from '../src/insurance/overview.ts';
import { renewPolicy } from '../src/insurance/renewals.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

/** A list of premiums with a subtotal for each part, as Swiss health insurers print it. */
const POLICY = `Muster Krankenkasse
Musterstrasse 1
6000 Luzern
Hans Muster
VERSICHERUNGSPOLICE                              8000 Zürich
Policennummer:              11-222-333-444
Police gültig ab:           01.01.2027
(Diese Police ersetzt alle bisherigen Versionen.)
Erstellungsgrund:           Versicherungsänderung gemäss Antrag
Übersicht Total Nettoprämien                                       Monatsprämie CHF
Prämienzahler Hans Muster 111-22-333
KVG    Hausarztversicherung Muster (KVG)                                     300.10
VVG    Zahnpflegeversicherung (AVB-Version 01.2020)              22.50        320.30
Total Nettoprämie KVG und VVG                                                320.30
Versicherungen nach Bundesgesetz über die Krankenversicherung (KVG)          Monatsprämie CHF
Hausarztversicherung Muster (KVG)                                            305.20
Verteilung des Ertrages aus Umweltabgabe an die Bevölkerung       -5.10       300.10
Der Prämienanteil Unfall in Höhe von CHF 21.40 ist bereits abgezogen
Jahresfranchise CHF 300.-
Hausarzt: Beispiel Anna, 8000 Zürich
Total Nettoprämie KVG                                                        300.10
VERSICHERUNGSPOLICE
Versicherungen nach Versicherungsvertragsgesetz (VVG)                        Monatsprämie CHF
Zahnpflegeversicherung (AVB-Version 01.2020)                                  20.20
Krankheit und Unfall
75 % des vom Zahnarzt in Rechnung gestellten Betrages,
höchstens CHF 2'000.- pro Kalenderjahr
Vertragsablauf 31.12.2027. Ohne Kündigung verlängert sich der Vertrag stillschweigend um ein Jahr.
Total Nettoprämie VVG                                                         20.20
`;

test('reads a health policy with a list of premiums', () => {
    assert.equal(documentRole(POLICY), 'POLICY');
    assert.deepEqual(readPolicy(POLICY), {
        kind: 'HEALTH',
        policyNumber: '11-222-333-444',
        coverage: [
            'Valid from 2027-01-01',
            'Basic (KVG): cancellation must arrive by 2027-11-30',
            'Supplementary (VVG): cancellation must arrive by 2027-09-30 (usual 3 months, check the AVB)',
            'Basic (KVG) CHF 300.10, supplementary (VVG) CHF 20.20',
            'Family doctor: Beispiel Anna, 8000 Zürich',
            'Zahnpflegeversicherung: 75 % des vom Zahnarzt in Rechnung gestellten Betrages',
            'Renews by itself unless cancelled',
        ].join('\n'),
        items: [
            { name: 'Hausarztversicherung Muster (KVG)', covered: true, limitMinor: null, deductibleMinor: 30000n },
            { name: 'Zahnpflegeversicherung', covered: true, limitMinor: 200000n, deductibleMinor: null },
            { name: 'Unfall (KVG)', covered: false, limitMinor: null, deductibleMinor: null },
        ],
        currency: 'CHF',
        deductibleMinor: 30000n,
        premiumMinor: 32030n,
        premiumPeriod: 'MONTH',
        endDate: '2027-12-31',
        cancelBy: '2027-09-30',
    });
});

/** Supplementary insurance only: product names that say little, with the details below each price. */
const SUPPLEMENT = `Muster Versicherungen AG
Versicherte Person:                 Hans Muster
Versicherten-Nr.:   1234567         Herr
Gültig ab:          01.01.2027      Hans Muster
Eintritt:           01.01.2020
Bern, 05.10.2026
Versicherungspolice
                                                                Monatsprämie
Sie sind versichert für:                                                 CHF
beispielo plus (VVG)                                                   41.30
Spitalzusatzversicherung für Nichtrauchende
flexible Abteilung Akutspitäler
weltweite Deckung im Notfall
mit Unfalleinschluss
Schadenversicherung
Versicherungsdauer: 01.01.2027 bis 31.12.2027,
stillschweigende Verlängerung um ein Jahr
AVB Ausgabe 01.01.2022
tagessatz (VVG)                                                         4.20
Spitaltaggeld CHF 100.- pro Tag
weltweite Deckung im Notfall
Summenversicherung
Versicherungsdauer: 01.01.2027 bis 31.12.2027,
stillschweigende Verlängerung um ein Jahr
ZB Ausgabe 01.01.2022
Total pro Monat                                                        45.50
Freundliche Grüsse
`;

test('reads a policy with only supplementary health insurance', () => {
    assert.equal(documentRole(SUPPLEMENT), 'POLICY');
    const item = (name: string) => ({ name, covered: true, limitMinor: null, deductibleMinor: null });
    assert.deepEqual(readPolicy(SUPPLEMENT), {
        kind: 'HEALTH',
        policyNumber: '1234567',
        coverage: [
            'Valid from 2027-01-01',
            'Supplementary (VVG): cancellation must arrive by 2027-09-30 (usual 3 months, check the AVB)',
            'beispielo plus (VVG): flexible Abteilung Akutspitäler, weltweite Deckung im Notfall, mit Unfalleinschluss',
            'tagessatz (VVG): weltweite Deckung im Notfall',
            'Renews by itself unless cancelled',
        ].join('\n'),
        items: [item('beispielo plus (VVG): Spitalzusatzversicherung für Nichtrauchende'), item('tagessatz (VVG): Spitaltaggeld CHF 100.- pro Tag')],
        currency: 'CHF',
        deductibleMinor: null,
        premiumMinor: 4550n,
        premiumPeriod: 'MONTH',
        endDate: '2027-12-31',
        cancelBy: '2027-09-30',
    });
    const old = parsePolicyForm('x', { insurer: 'Muster', coverage: 'tagessatz (VVG): nur in der Schweiz' });
    assert.doesNotMatch(renewPolicy(old, { ...old, coverage: readPolicy(SUPPLEMENT).coverage }).coverage ?? '', /nur in der Schweiz/);
});

test('subtotals that do not add up leave the premium empty', () => {
    const p = readPolicy(POLICY.replace(/^(Total Nettoprämie KVG und VVG\s+)320\.30$/m, '$1999.99'));
    assert.deepEqual([p.premiumMinor, p.premiumPeriod], [null, null]);
});

test('parts of the premium that do not add up are not noted', () => {
    const notes = readPolicy(POLICY.replace(/^(Total Nettoprämie VVG\s+)20\.20$/m, '$199.90')).coverage ?? '';
    assert.doesNotMatch(notes, /Basic \(KVG\) CHF/);
    assert.match(notes, /^Valid from 2027-01-01/);
});

test('fills in the cancellation date of a health insurance', () => {
    const dates = (text: string) => {
        const { cancelBy, coverage } = readPolicy(text);
        return [cancelBy, coverage?.match(/arrive by/g)?.length ?? 0];
    };
    const basic = 'Muster Krankenkasse\nVersicherungspolice\nObligatorische Krankenpflegeversicherung (KVG)\nGültig ab: 01.01.2027';
    assert.deepEqual(dates(basic), ['2027-11-30', 1]);
    // 30 November 2030 is a Saturday, 30 September 2029 a Sunday.
    assert.deepEqual(dates(basic.replace('2027', '2030')), ['2030-11-29', 1]);
    assert.deepEqual(dates(POLICY.replace('31.12.2027', '31.12.2029')), ['2029-09-28', 2]);
    // What the policy itself says comes first.
    assert.deepEqual(dates(`${POLICY}\nKündigungsfrist: 6 Monate`), ['2027-06-30', 0]);
    // Without any date nobody can tell the year.
    assert.deepEqual(dates(basic.replace('Gültig ab: 01.01.2027', '')), [null, 0]);
});

test('a renewal replaces the notes from the old document and keeps your own', () => {
    const stored = parsePolicyForm('x', { insurer: 'Muster', coverage: 'Valid from 2026-01-01\nAsk about glasses\nBasic (KVG) CHF 280.00, supplementary (VVG) CHF 20.20\nBasic (KVG): cancellation must arrive by 2026-11-30' });
    const read = parsePolicyForm('', { insurer: 'Muster', coverage: 'Valid from 2027-01-01\nRenews by itself unless cancelled' });
    assert.equal(renewPolicy(stored, read).coverage, 'Ask about glasses\nValid from 2027-01-01\nRenews by itself unless cancelled');
    assert.equal(renewPolicy(stored, { ...read, coverage: null }).coverage, stored.coverage);
});

test('a policy that mentions a dentist is filed as insurance', () => {
    const typeOf = (text: string) => classifyAndExtractDocument({ filename: 'scan.pdf', text, rawBytes: Buffer.from(text) }).docType;
    assert.equal(typeOf(POLICY), 'INSURANCE');
    assert.equal(typeOf('Zahnarztpraxis Muster\nBehandlung vom 03.02.2026\nIhre Versicherung vergütet einen Teil.'), 'HEALTH');
});

test('a policy is suggested even when it was filed under another category', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'health-policy-'));
    const server = createSinghGlobalServer({ sqlitePath: join(dir, 'x.sqlite'), vaultDir: join(dir, 'vault'), seedFixtures: false });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const upload = async (filename: string, docType: string, text: string) => {
        const res = await fetch(`${base}/upload/document`, { method: 'POST', body: JSON.stringify({ filename, docType, contentBase64: Buffer.from(text).toString('base64') }) });
        return ((await res.json()) as { document: { asn: number } }).document.asn;
    };
    try {
        const policy = await upload('police.txt', 'HEALTH', POLICY);
        await upload('app.txt', 'CONTRACT', 'Muster App\nPrivacy Policy\nPolicy No. 12345678\nValid until 31.12.2027');
        await upload('rechnung.txt', 'HEALTH', 'Zahnarzt Muster\nRechnung\nVersicherungsvertrag Nr. 12345678\nTotal CHF 80.00');
        const { suggestions } = (await (await fetch(`${base}/insurance`)).json()) as { suggestions: Array<{ asn: number; role: string }> };
        assert.deepEqual(suggestions.map((s) => [s.asn, s.role]), [[policy, 'POLICY']]);
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

/** A cover letter, then a page for each person of the family. */
const page = (person: string, number: string, franchise = '300.00') => `Ihr Service Center
Versicherungsnehmerin
Dora Muster, 8000 Zürich
Police Grundversicherung (KVG)
Policen-Nr. ${number}
Gültig ab 01.01.2026
${person}, 8000 Zürich, 01.02.1990, weiblich
Hausarztmodell
Medizinische Behandlung beim Arzt
- Jahresfranchise CHF ${franchise}`;
const FAMILY = ['Muster Krankenkasse', ...Array.from({ length: 12 }, (_, i) => `Adresszeile ${i}`), 'Ihre Police - herzlich willkommen', 'Guten Tag',
    page('Anna Muster', '11.11111-1.001'), page('Beat Muster', '11.11111-1.002'), page('Beat Muster', '11.11111-1.002'), page('Cora Muster', '11.11111-1.003', '2500.00')].join('\n');

test('reads one policy for each person of a family', () => {
    const read = readPolicies(FAMILY);
    assert.deepEqual(read.map((p) => [p.policyNumber, p.kind, p.deductibleMinor]), [
        ['11.11111-1.001', 'HEALTH', 30000n],
        ['11.11111-1.002', 'HEALTH', 30000n],
        ['11.11111-1.003', 'HEALTH', 250000n],
    ]);
    assert.deepEqual(read.map((p) => p.coverage?.split('\n')[0]), ['Insured: Anna Muster', 'Insured: Beat Muster', 'Insured: Cora Muster']);
    assert.deepEqual(readPolicies(POLICY), [readPolicy(POLICY)]);
});

test('two people with the same kind of insurance are not insured twice', () => {
    const policy = (id: string, insured: string, docAsn = '') => parsePolicyForm(id, { insurer: 'Muster', kind: 'HEALTH', policyNumber: id, coverage: insured && `Insured: ${insured}`, ...(docAsn && { docAsn: Number(docAsn) }) });
    const twice = (...policies: Array<ReturnType<typeof policy>>) => insuranceOverview(policies, '2026-06-01').find((o) => o.kind === 'HEALTH')?.insuredTwice;
    const anna = policy('a', 'Anna Muster', '1');
    assert.equal(twice(anna, policy('b', 'Beat Muster', '2')), false);
    assert.equal(twice(anna, policy('b', 'anna muster', '2')), true);
    assert.equal(twice(anna, policy('b', '', '2')), true, 'nobody knows who it is for');
    assert.equal(twice(anna, policy('b', '', '1')), false, 'one document holds the policies of a family');
    assert.deepEqual(findOverlaps(anna, [policy('b', 'Beat Muster', '2')], '2026-06-01'), []);
});

test('offers the policies of a family one after the other', async () => {
    assert.equal(classifyAndExtractDocument({ filename: 'scan.pdf', text: FAMILY, rawBytes: Buffer.from(FAMILY) }).docType, 'INSURANCE');
    const dir = mkdtempSync(join(tmpdir(), 'health-policy-'));
    const server = createSinghGlobalServer({ sqlitePath: join(dir, 'x.sqlite'), vaultDir: join(dir, 'vault'), seedFixtures: false });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const post = async (path: string, body: unknown) => (await fetch(`${base}${path}`, { method: 'POST', body: JSON.stringify(body) })).json();
    const upload = async (filename: string, date: string, text: string) =>
        ((await post('/upload/document', { filename, docType: 'HEALTH', date, contentBase64: Buffer.from(text).toString('base64') })) as { document: { asn: number } }).document.asn;
    const suggestions = async () => ((await (await fetch(`${base}/insurance`)).json()) as { suggestions: Array<{ asn: number; result: string; policies: number; policy: { policyNumber: string }; overlaps: unknown[] }> }).suggestions;
    const numbers = async () => (await suggestions()).map((s) => s.policy.policyNumber.slice(-1)).join('');
    try {
        const family = await upload('scan.txt', '2026-01-01', FAMILY);
        assert.deepEqual((await suggestions()).map((s) => [s.asn, s.result, s.policies]), [[family, 'NEW', 3], [family, 'NEW', 3], [family, 'NEW', 3]]);

        // Saving one person keeps the others, and the form starts with the next one.
        const read = async (query = '') => ((await (await fetch(`${base}/insurance/suggestion/${family}${query}`)).json()) as { suggestion: { policyNumber: string }; policies: number });
        const save = async (number: string) => (await post('/insurance', { insurer: 'Muster Krankenkasse', kind: 'HEALTH', policyNumber: number, docAsn: family })) as { policy: { id: string } };
        const first = await save('11.11111-1.001');
        assert.equal(await numbers(), '23');
        assert.deepEqual((await suggestions()).map((s) => [s.result, s.overlaps.length]), [['NEW', 0], ['NEW', 0]]);
        assert.deepEqual([(await read()).suggestion.policyNumber, (await read()).policies], ['11.11111-1.002', 3]);
        assert.equal((await read(`?policy=${first.policy.id}`)).suggestion.policyNumber, '11.11111-1.001');
        await save('11.11111-1.002');
        assert.equal(await numbers(), '3');
        await save('11.11111-1.003');
        assert.equal(await numbers(), '');

        // The papers of the next year hold a change for each of them.
        const next = await upload('scan27.txt', '2027-01-01', FAMILY.replaceAll('01.01.2026', '01.01.2027'));
        assert.equal(await numbers(), '123');
        await fetch(`${base}/insurance/${first.policy.id}`, { method: 'PUT', body: JSON.stringify({ insurer: 'Muster Krankenkasse', kind: 'HEALTH', policyNumber: '11.11111-1.001', docAsn: next }) });
        assert.equal(await numbers(), '23');
        await post(`/insurance/documents/${next}`, { policyId: null });
        assert.equal(await numbers(), '');
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test('an older policy of a family does not replace a newer one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'health-policy-'));
    const server = createSinghGlobalServer({ sqlitePath: join(dir, 'x.sqlite'), vaultDir: join(dir, 'vault'), seedFixtures: false });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const post = async (path: string, body: unknown) => (await fetch(`${base}${path}`, { method: 'POST', body: JSON.stringify(body) })).json();
    const upload = async (filename: string, date: string, text: string) =>
        ((await post('/upload/document', { filename, docType: 'HEALTH', date, contentBase64: Buffer.from(text).toString('base64') })) as { document: { asn: number } }).document.asn;
    const suggestions = async () => ((await (await fetch(`${base}/insurance`)).json()) as { suggestions: Array<{ asn: number; result: string }> }).suggestions;
    try {
        const family = await upload('scan.txt', '2026-01-01', FAMILY);

        // The new insurer was saved first. The old policy does not replace it.
        const newer = await upload('neu.txt', '2027-01-01', POLICY.replaceAll('Muster Krankenkasse', 'Andere Krankenkasse'));
        await post('/insurance', { insurer: 'Andere Krankenkasse', kind: 'HEALTH', policyNumber: '11-222-333-444', docAsn: newer });
        assert.deepEqual((await suggestions()).map((s) => [s.asn, s.result]), [[family, 'EARLIER'], [family, 'EARLIER'], [family, 'EARLIER']]);
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});
