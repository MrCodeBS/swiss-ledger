import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { classifyAndExtractDocument } from '../src/dms/classifier.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

const classify = (text: string, filename = 'scan.txt') => classifyAndExtractDocument({ filename, text, rawBytes: Buffer.from(text) });

test('certificates and company papers get their own category', () => {
    const cases: Array<[string, string]> = [
        ['Arbeitszeugnis\nMuster AG\nAnna Beispiel war als Mitarbeiterin bei uns taetig.', 'CERTIFICATE'],
        ['Zertifikat\nAnna Beispiel hat den Kurs erfolgreich abgeschlossen', 'CERTIFICATE'],
        ['Kanton Beispiel\nFähigkeitszeugnis\nAnna Beispiel', 'CERTIFICATE'],
        ['Certificate of completion\nAnna Beispiel', 'CERTIFICATE'],
        ['Statuten der Muster Beispiel GmbH\nSitz in der Gemeinde Musterwil\nStammkapital CHF 20000\nVertrag, Vereinbarung, Kündigungsfrist', 'COMPANY'],
        ['Öffentliche Urkunde\nGründungsprotokoll\nMuster Beispiel GmbH', 'COMPANY'],
        ['Handelsregisteramt Musterland\nHandelsregisterauszug\nMuster Beispiel GmbH', 'COMPANY'],
    ];
    for (const [text, docType] of cases) {
        const result = classify(text);
        assert.equal(result.docType, docType, text);
        assert.ok(result.tags.includes(docType.toLowerCase()), text);
    }
    assert.equal(classify('', 'Zertifikat - Anna Beispiel.pdf').docType, 'CERTIFICATE');
});

test('other papers that mention a certificate keep their category', () => {
    assert.equal(classify('Rechnung Nr. 5\nMuster AG, ISO 9001 Zertifikat\nTotal CHF 10.00').docType, 'INVOICE');
    assert.equal(classify('Ärztliches Zeugnis\nAnna Beispiel ist arbeitsunfähig').docType, 'HEALTH');
    assert.equal(classify('Guten Tag\nIhre Anmeldung war erfolgreich.').docType, 'LETTER');
});

test('finds who issued a certificate or an official paper', () => {
    const cases: Array<[string, string]> = [
        ['Zertifikat\nAnna Beispiel\nAusgestellt von: Lernhaus Muster am 03.02.2026', 'Lernhaus Muster'],
        ['Diplom\nAnna Beispiel\nverliehen durch die Berufsschule Musterwil, den 1. Mai 2026', 'Berufsschule Musterwil'],
        ['Certificate\nIssued by Example Academy on 2026-02-03', 'Example Academy'],
        ['Hochschule für Technik Muster\nBachelor\nAnna Beispiel', 'Hochschule für Technik Muster'],
        ['Notariat Musterwil\nÖffentliche Urkunde', 'Notariat Musterwil'],
        ['Handelsregisteramt Musterland\nAuszug', 'Handelsregisteramt Musterland'],
        ['Statuten der Muster Beispiel GmbH mit Sitz in Musterwil', 'Muster Beispiel GmbH'],
        ['Statuten\nder\nMuster Beispiel GmbH', 'Muster Beispiel GmbH'],
    ];
    for (const [text, sender] of cases) {
        const result = classify(text);
        assert.equal(result.correspondent, sender, text);
        assert.ok(!result.guessed.includes('sender'), text);
    }
});

test('a CV belongs to its owner, not to a company in it', () => {
    const cv = 'Anna Beispiel\nBerufserfahrung\n2022 bis 2026 Swisscom (Schweiz) AG\nKundenberatung Versicherung, Police und Insurance\nAusbildung\n';
    for (const [text, filename] of [[cv, 'Anna_Beispiel_Lebenslauf.pdf'], [cv, 'CV Anna Beispiel.pdf'], [`Lebenslauf\n${cv}`, 'Anna_Beispiel.pdf']]) {
        const result = classify(text, filename);
        assert.deepEqual([result.docType, result.correspondent], ['EMPLOYMENT', 'Anna Beispiel'], filename);
        assert.ok(result.guessed.includes('sender'), filename);
    }
});

test('a company named far down in the text is only a guess', () => {
    const text = `${'Guten Tag\n'.repeat(15)}Frueher war ich bei Swisscom\n03.02.2026`;
    assert.deepEqual(classify(text).guessed, ['sender']);
});

test('ordinary sentences are not taken for a sender', () => {
    for (const line of ['Der Betrag ist insgesamt korrekt', 'Er hat an der Hochschule studiert', 'Schule: siehe oben', 'Gesamt']) {
        assert.equal(classify(`Guten Tag\n${line}`, 'brief.txt').correspondent, 'Brief', line);
    }
});

test('a date of birth is not the date of the document', () => {
    for (const birth of ['geb. 12.03.2004', 'geboren am 12. März 2004', 'Geburtsdatum: 2004-03-12', 'born on 2004-03-12']) {
        assert.equal(classify(`Zertifikat\nAnna Beispiel, ${birth}\nMusterwil, 03.02.2026`).date, '2026-02-03', birth);
        assert.ok(classify(`Zertifikat\nAnna Beispiel, ${birth}`).guessed.includes('date'), birth);
    }
});

test('a salary certificate is dated by its year, not by the birthday next to the AHV number', () => {
    for (const label of ['N.AVS\n', 'AHV-Nr. 756.1234.5678.97\n', 'No AVS: ']) {
        const result = classify(`Lohnausweis\n${label}12.03.2004\n01.01.2025\n31.12.2025\nMuster AG`);
        assert.deepEqual([result.date, result.docType], ['2025-01-01', 'TAX'], label);
    }
});

test('says which details are only guesses', () => {
    assert.deepEqual(classify('', 'Statuten Muster.pdf').guessed, ['sender', 'date']);
    assert.deepEqual(classify('Guten Tag\n03.02.2026', 'brief.txt').guessed, ['sender']);
    // A company in the file name says little about a picture without any text.
    const picture = classify('', 'pfp_Swisscom_SA.jpg');
    assert.deepEqual([picture.correspondent, picture.guessed], ['Swisscom (Schweiz) AG', ['sender', 'date']]);
    assert.deepEqual(classify('Guten Tag', 'swisscom_2026-02-03.txt').guessed, []);
    assert.deepEqual(classify('Muster AG\nGuten Tag', 'brief.txt').guessed, ['date']);
    assert.deepEqual(classify('Muster AG\n03.02.2026', 'brief.txt').guessed, []);
    assert.deepEqual(classify('From: Anna Beispiel\n', 'brief_2026-02-03.txt').guessed, []);
});

// biome-ignore lint: test helper
type Api = (method: string, path: string, body?: unknown) => Promise<{ status: number; data: any }>;

async function withApp(dir: string, run: (api: Api) => Promise<void>): Promise<void> {
    const server = createSinghGlobalServer({ sqlitePath: join(dir, 'x.sqlite'), vaultDir: join(dir, 'vault'), seedFixtures: false });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
        await run(async (method, path, body) => {
            const res = await fetch(base + path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
            return { status: res.status, data: await res.json() };
        });
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
}

const upload = (api: Api, filename: string, text: string, fields = {}) =>
    api('POST', '/api/upload/document', { filename, contentBase64: Buffer.from(text).toString('base64'), ...fields });

function tempDir(t: { after(fn: () => void): void }): string {
    const dir = mkdtempSync(join(tmpdir(), 'guesses-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
}

test('guessed details are listed until someone confirms them', async (t) => {
    await withApp(tempDir(t), async (api) => {
        const first = await upload(api, 'brief.txt', 'Guten Tag\n');
        assert.deepEqual(first.data.document.guessed, ['sender', 'date']);
        await upload(api, 'klar.txt', 'Muster AG\n03.02.2026\n');
        const typed = await upload(api, 'getippt.txt', 'Hallo\n', { correspondent: 'Anna Beispiel', date: '2026-02-03' });
        assert.deepEqual(typed.data.document.guessed, []);

        assert.equal((await api('GET', '/api/overview')).data.toCheck, 1);
        const list = (await api('GET', '/api/dms/search?check=yes')).data;
        assert.deepEqual([list.toCheck, list.documents.map((d: { asn: number }) => d.asn)], [1, [1]]);

        // Only what was looked at counts as confirmed.
        assert.deepEqual((await api('PATCH', '/api/documents/1', { docType: 'LETTER' })).data.document.guessed, ['sender', 'date']);
        assert.deepEqual((await api('PATCH', '/api/documents/1', { correspondent: 'Brief' })).data.document.guessed, ['date']);
        assert.deepEqual((await api('PATCH', '/api/documents/1', { date: '2026-02-03' })).data.document.guessed, []);
        assert.equal((await api('GET', '/api/dms/search?check=yes')).data.toCheck, 0);
    });
});

test('umlauts in a file name stay readable', async (t) => {
    await withApp(tempDir(t), async (api) => {
        const { data } = await upload(api, 'Einverständnis_Grüße.txt', '???\n');
        assert.equal(data.document.correspondent, 'Einverstaendnis Gruesse');
    });
});

test('documents from an older version are checked for guesses once', async (t) => {
    const dir = tempDir(t);
    await withApp(dir, async (api) => {
        await upload(api, 'Statuten_Muster.txt', '???\n');
        await upload(api, 'klar.txt', 'Muster AG\n03.02.2026\n');
        await upload(api, 'alt.txt', 'Hallo\n');
        await upload(api, 'pfp_Swisscom_SA.txt', ' \n');
        await upload(api, 'Anna_Beispiel_Lebenslauf.txt', 'Swisscom AG\n03.02.2026\n');
        await api('PATCH', '/api/documents/3', { correspondent: 'Anna Beispiel', date: '2025-01-01' });
    });
    const db = new DatabaseSync(join(dir, 'x.sqlite'));
    db.exec("UPDATE documents SET correspondent = 'Swisscom (Schweiz) AG' WHERE asn = 5");
    db.exec('ALTER TABLE documents DROP COLUMN guessed');
    db.close();

    await withApp(dir, async (api) => {
        for (let i = 0; i < 50 && (await api('GET', '/api/overview')).data.toCheck === 0; i += 1) await new Promise((r) => setTimeout(r, 50));
        const { documents } = (await api('GET', '/api/dms/search?sort=newest')).data;
        const guessed = Object.fromEntries(documents.map((d: { asn: number; guessed: string[] }) => [d.asn, d.guessed]));
        assert.deepEqual(guessed, { 1: ['sender', 'date'], 2: [], 3: [], 4: ['sender', 'date'], 5: ['sender'] });
    });
});
