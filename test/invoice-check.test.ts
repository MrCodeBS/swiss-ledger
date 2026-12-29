import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { type CompanyRegister, mentionsCompany, ZefixRegister } from '../src/connectors/zefix.ts';
import { SqliteVaultRepository } from '../src/db/sqlite-repository.ts';
import { readInvoice } from '../src/dms/invoice-extractor.ts';
import type { DmsDocument } from '../src/dms/vault.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

const UID = 'CHE-106.083.195';
const IBAN = 'CH93 0076 2011 6238 5295 7';

function invoiceText(changes: Record<string, string> = {}): string {
    const f = {
        sender: 'Muster Söhne AG', uid: UID, number: 'RE-2026-0815', issued: '01.11.2026', due: 'Zahlbar bis 01.12.2026',
        subtotal: '1\'000.00', vat: '81.00', total: '1\'081.00', iban: IBAN, ...changes,
    };
    return [
        f.sender, 'Bahnhofstrasse 1, 8001 Zürich', `${f.uid} MWST`, '', 'Rechnung',
        `Rechnungsnummer: ${f.number}`, `Rechnungsdatum: ${f.issued}`, f.due,
        `Zwischensumme CHF ${f.subtotal}`, `MWST 8.1% CHF ${f.vat}`, `Rechnungsbetrag CHF ${f.total}`, `IBAN ${f.iban}`,
    ].join('\n');
}

const doc = { asn: 7, docType: 'INVOICE', currency: 'CHF', amountMinor: 0n, qrrReference: null, iban: null } as unknown as DmsDocument;

test('reads every checked field from a Swiss invoice', () => {
    const { invoice, unchecked } = readInvoice(doc, invoiceText());
    assert.deepEqual(unchecked, ['QR']);
    assert.equal(invoice.id, 'ASN-000007');
    assert.equal(invoice.vendorUid, 'CHE106083195');
    assert.equal(invoice.invoiceNumber, 'RE-2026-0815');
    assert.equal(invoice.iban, 'CH9300762011623852957');
    assert.deepEqual([invoice.subtotalMinor, invoice.vatMinor, invoice.totalMinor], [100000n, 8100n, 108100n]);
    assert.deepEqual([invoice.issueDate, invoice.dueDate], ['2026-11-01', '2026-12-01']);
});

test('handles payment terms, two VAT rates, 5-Rappen rounding and missing fields', () => {
    assert.equal(readInvoice(doc, invoiceText({ due: 'Zahlbar innert 30 Tagen' })).invoice.dueDate, '2026-12-01');

    const twoRates = invoiceText({ subtotal: '150.00', vat: '8.10\nMWST 2.6% CHF 1.30', total: '159.40' });
    const rates = readInvoice(doc, twoRates).invoice;
    assert.equal(rates.vatMinor, 940n);

    const rounded = readInvoice(doc, invoiceText({ subtotal: '99.95', vat: '8.10', total: '108.05' })).invoice;
    assert.equal(rounded.subtotalMinor + rounded.vatMinor, rounded.totalMinor);

    const bare = readInvoice(doc, `Hallo\nTotal CHF 20.00\nIBAN ${IBAN}`);
    assert.deepEqual(bare.unchecked, ['UID', 'INVOICE_NUMBER', 'VAT', 'DATES', 'QR']);
});

test('a QR code that pays someone else than the printed invoice is noticed', () => {
    const spc = (iban: string) =>
        ['SPC', '0200', '1', iban, 'S', 'Muster Söhne AG', '', '', '8001', 'Zürich', 'CH', '', '', '', '', '', '', '', '1081.00', 'CHF', '', '', '', '', '', '', '', 'NON', '', '', 'EPD'].join('\n');
    const other = readInvoice(doc, `${invoiceText()}\n${spc('CH5600230230123456789')}`).invoice;
    assert.equal(other.iban, 'CH9300762011623852957');
    assert.equal(other.qrIban, 'CH5600230230123456789');

    const both = `${invoiceText()}\nCH56 0023 0230 1234 5678 9\n${spc('CH5600230230123456789')}`;
    assert.equal(readInvoice(doc, both).invoice.iban, 'CH5600230230123456789');
});

test('Zefix lookup sends only the UID and separates "not registered" from "unavailable"', async () => {
    const bodies: string[] = [];
    const answer = (status: number, names: string[]) =>
        (async (_url: unknown, init?: RequestInit) => {
            bodies.push(String(init?.body));
            return new Response(JSON.stringify({ results: { bindings: names.map((n) => ({ name: { value: n } })) } }), { status });
        }) as typeof fetch;

    assert.deepEqual(await new ZefixRegister(answer(200, ['CSS Versicherung AG'])).findNames(UID), ['CSS Versicherung AG']);
    assert.match(bodies[0], /CHE106083195/);
    assert.equal(await new ZefixRegister(answer(200, [])).findNames(UID), null);
    await assert.rejects(new ZefixRegister(answer(503, [])).findNames(UID), /503/);
    await assert.rejects(new ZefixRegister(answer(200, [])).findNames('CHE1" } DROP'), /Invalid UID/);
    assert.equal(bodies.length, 3);

    assert.ok(mentionsCompany('Rechnung der MÜLLER & Söhne, Bern', ['Müller & Söhne AG']));
    assert.ok(!mentionsCompany('Rechnung der Huber AG', ['Müller & Söhne AG']));
});

test('uploaded invoices are checked, compared with the register, and held when something is wrong', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'invoice-check-'));
    let names: string[] | null | Error = ['Muster Söhne AG'];
    const companyRegister: CompanyRegister = {
        findNames: async () => {
            if (names instanceof Error) throw names;
            return names;
        },
    };
    const server = createSinghGlobalServer({
        sqlitePath: join(dir, 'x.sqlite'), vaultDir: join(dir, 'vault'), importsDir: join(dir, 'i'), inboxDir: join(dir, 'd'), companyRegister,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const upload = async (text: string, extra: object = {}) => {
        const res = await fetch(`${base}/api/upload/document`, {
            method: 'POST',
            body: JSON.stringify({ filename: 'rechnung.txt', contentBase64: Buffer.from(text).toString('base64'), ...extra }),
        });
        return ((await res.json()) as { invoiceCheck: { decision: string; reason: string; registerStatus: string; registerName: string } | null }).invoiceCheck;
    };
    const verdict = async (text: string) => {
        const c = await upload(text);
        return [c?.decision, c?.reason, c?.registerStatus];
    };
    try {
        assert.deepEqual(await verdict(invoiceText()), ['PAY', 'OK', 'MATCH']);
        assert.deepEqual(await verdict(`${invoiceText()}\nMahnung`), ['NOT_PAY', 'DUPLICATE_INVOICE', 'MATCH']);
        assert.deepEqual(await verdict(invoiceText({ number: 'A-2', vat: '80.00' })), ['NOT_PAY', 'VAT_MATH_MISMATCH', 'MATCH']);
        assert.deepEqual(await verdict(invoiceText({ number: 'A-3', iban: 'CH94 0076 2011 6238 5295 7' })), ['NOT_PAY', 'INVALID_IBAN', 'MATCH']);
        assert.deepEqual(await verdict(invoiceText({ number: 'A-4', uid: 'CHE-106.083.196' })), ['NOT_PAY', 'INVALID_UID', null]);
        assert.deepEqual(await verdict(invoiceText({ number: 'A-5', due: 'Zahlbar bis 01.10.2026' })), ['NOT_PAY', 'DUE_BEFORE_ISSUE', 'MATCH']);
        assert.deepEqual(await verdict('Rechnung\nRechnungsnummer: A-6\nTotal CHF 50.00'), ['NOT_PAY', 'MISSING_DATA', null]);

        names = ['Ganz Andere GmbH'];
        assert.deepEqual(await verdict(invoiceText({ number: 'B-1' })), ['NOT_PAY', 'REGISTER_MISMATCH', 'NAME_DIFFERS']);
        names = null;
        assert.deepEqual(await verdict(invoiceText({ number: 'B-2' })), ['PAY', 'OK', 'NOT_FOUND']);
        names = new Error('offline');
        assert.deepEqual(await verdict(invoiceText({ number: 'B-3' })), ['PAY', 'OK', 'UNAVAILABLE']);

        // Without a UID, the same number counts as a duplicate only from the same sender.
        const plain = { uid: '', number: 'C-1' };
        assert.deepEqual(await verdict(invoiceText(plain)), ['PAY', 'OK', null]);
        assert.deepEqual(await verdict(`${invoiceText(plain)}\nKopie`), ['NOT_PAY', 'DUPLICATE_INVOICE', null]);
        assert.deepEqual(await verdict(invoiceText({ ...plain, sender: 'Huber Garten AG' })), ['PAY', 'OK', null]);

        assert.equal(await upload('Kassenbon\nMigros\nTotal CHF 12.50\nDanke für Ihren Einkauf', { docType: 'RECEIPT' }), null);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test('the overview only lists checks of invoices and says which are complete', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'invoice-list-'));
    const register: CompanyRegister = { findNames: async (uid) => (uid.endsWith('195') ? ['Muster Söhne AG'] : null) };
    const server = createSinghGlobalServer({ sqlitePath: join(dir, 'x.sqlite'), vaultDir: join(dir, 'vault'), seedFixtures: false, companyRegister: register });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const upload = async (text: string) => {
        const res = await fetch(`${base}/upload/document`, { method: 'POST', body: JSON.stringify({ filename: 'x.txt', docType: 'INVOICE', contentBase64: Buffer.from(text).toString('base64') }) });
        return ((await res.json()) as { document: { asn: number } }).document.asn;
    };
    const listed = async () => {
        const { triage } = (await (await fetch(`${base}/overview`)).json()) as { triage: Array<{ invoiceId: string; complete: boolean; sender: string }> };
        return triage.map((t) => [Number(t.invoiceId.slice(4)), t.complete, t.sender]).sort();
    };
    const change = (asn: number, docType: string) => fetch(`${base}/documents/${asn}`, { method: 'PATCH', body: JSON.stringify({ docType }) });
    try {
        const full = await upload(invoiceText());
        const short = await upload(`Muster Söhne AG\nRechnung\nRechnungsnummer: K-1\nRechnungsbetrag CHF 50.00\nIBAN ${IBAN}`);
        const unknown = await upload(invoiceText({ number: 'K-2', uid: 'CHE-200.000.018' }));
        assert.deepEqual(await listed(), [[full, true, 'Muster Söhne AG'], [short, false, 'Muster Söhne AG'], [unknown, false, 'Muster Söhne AG']]);

        // Somebody corrects the category, or throws the document away.
        await change(short, 'BANK_STMT');
        await fetch(`${base}/documents/${unknown}`, { method: 'DELETE' });
        assert.deepEqual((await listed()).map(([asn]) => asn), [full]);
        await change(short, 'INVOICE');
        assert.deepEqual((await listed()).map(([asn]) => asn), [full, short]);
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test('databases from before the register check are upgraded and keep their decisions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'invoice-upgrade-'));
    const path = join(dir, 'old.sqlite');
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE invoice_decisions (invoice_id TEXT PRIMARY KEY, invoice_number TEXT NOT NULL, vendor_uid TEXT, iban TEXT NOT NULL,
        currency TEXT NOT NULL, total_minor TEXT NOT NULL, decision TEXT NOT NULL, reason TEXT NOT NULL, reread_required INTEGER NOT NULL DEFAULT 0);
        INSERT INTO invoice_decisions VALUES ('X-1', '1', NULL, '${IBAN}', 'CHF', '100', 'PAY', 'OK', 0);`);
    old.close();
    const repo = new SqliteVaultRepository(path);
    try {
        await repo.init();
        const [check] = await repo.listInvoiceDecisions();
        assert.deepEqual([check.invoiceId, check.decision, check.unchecked, check.registerStatus], ['X-1', 'PAY', [], null]);
    } finally {
        await repo.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});
