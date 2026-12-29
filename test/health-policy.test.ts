import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { classifyAndExtractDocument } from '../src/dms/classifier.ts';
import { documentRole, readPolicy } from '../src/insurance/policy-reader.ts';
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
        coverage: null,
        items: [
            { name: 'Hausarztversicherung Muster (KVG)', covered: true, limitMinor: null, deductibleMinor: null },
            { name: 'Zahnpflegeversicherung', covered: true, limitMinor: 200000n, deductibleMinor: null },
            { name: 'Unfall (KVG)', covered: false, limitMinor: null, deductibleMinor: null },
        ],
        currency: 'CHF',
        deductibleMinor: 30000n,
        premiumMinor: 32030n,
        premiumPeriod: 'MONTH',
        endDate: '2027-12-31',
        cancelBy: null,
    });
});

test('subtotals that do not add up leave the premium empty', () => {
    const p = readPolicy(POLICY.replace(/^(Total Nettoprämie KVG und VVG\s+)320\.30$/m, '$1999.99'));
    assert.deepEqual([p.premiumMinor, p.premiumPeriod], [null, null]);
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
