import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { crc32, inflateRawSync } from 'node:zlib';
import { SqliteVaultRepository } from '../src/db/sqlite-repository.ts';
import type { DmsDocument } from '../src/dms/vault.ts';
import type { NormalizedTransaction } from '../src/domain/types.ts';
import { buildTaxYearExport, listExportYears } from '../src/export/tax-year.ts';
import { createZip } from '../src/export/zip.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

/** Reads an archive through its central directory, the way unzip tools do. */
function readZip(zip: Buffer): Map<string, Buffer> {
    const end = zip.length - 22;
    assert.equal(zip.readUInt32LE(end), 0x06054b50);
    const files = new Map<string, Buffer>();
    let pos = zip.readUInt32LE(end + 16);
    for (let i = 0; i < zip.readUInt16LE(end + 10); i += 1) {
        assert.equal(zip.readUInt32LE(pos), 0x02014b50);
        const crc = zip.readUInt32LE(pos + 16);
        const compressedSize = zip.readUInt32LE(pos + 20);
        const nameLength = zip.readUInt16LE(pos + 28);
        const local = zip.readUInt32LE(pos + 42);
        const name = zip.toString('utf8', pos + 46, pos + 46 + nameLength);
        assert.equal(zip.readUInt32LE(local), 0x04034b50);
        const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
        const data = inflateRawSync(zip.subarray(start, start + compressedSize));
        assert.equal(crc32(data), crc);
        files.set(name, data);
        pos += 46 + nameLength;
    }
    return files;
}

function rows(files: Map<string, Buffer>, name: string): string[] {
    return files.get(name)!.toString('utf8').replace('\uFEFF', '').trimEnd().split('\r\n').slice(1);
}

function tx(ref: string, bookingDate: string, extra: Partial<NormalizedTransaction> = {}): NormalizedTransaction {
    return {
        bankId: 'zkb',
        accountIban: 'CH9300762011623852957',
        bookingStatus: 'BOOKED',
        creditDebit: 'DBIT',
        currency: 'CHF',
        amountMinor: 5000n,
        bookingDate,
        valueDate: null,
        acctSvcrRef: ref,
        ntryRef: null,
        counterpartyName: 'Muster AG',
        counterpartyIban: null,
        qrReference: null,
        qrReferenceType: null,
        qrReferenceValid: null,
        remittanceInfo: null,
        sourceFile: 'test.xml',
        ...extra,
    };
}

test('ZIP archives round-trip, are reproducible, and reject unsafe or duplicate paths', () => {
    const entries = [
        { path: 'leer.txt', data: Buffer.alloc(0) },
        { path: 'proofs/Zürich.txt', data: Buffer.from('Grüezi '.repeat(500)) },
    ];
    const zip = createZip(entries);
    const files = readZip(zip);
    for (const e of entries) assert.deepEqual(files.get(e.path), e.data);
    assert.deepEqual(createZip(entries), zip);
    assert.throws(() => createZip([{ path: '../x', data: Buffer.alloc(0) }]), /Unsafe path/);
    assert.throws(() => createZip([entries[0], entries[0]]), /Duplicate path/);
});

test('tax export selects one year, lists missing receipts, and reports altered files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tax-export-'));
    const repo = new SqliteVaultRepository(join(dir, 'test.sqlite'));
    try {
        await repo.init();
        await repo.upsertStatement(
            {
                bankId: 'zkb',
                statementId: 'S1',
                accountIban: 'CH9300762011623852957',
                currency: 'CHF',
                openingBalance: null,
                closingBalance: { kind: 'CLBD', creditDebit: 'CRDT', currency: 'CHF', signedMinor: 123456n, date: '2026-12-31' },
                transactions: [
                    tx('OLD', '2025-12-31'),
                    tx('PAID-IN-JAN', '2026-01-05'),
                    tx('NO-RECEIPT', '2026-03-01', { remittanceInfo: '=HYPERLINK("http://evil";"x")' }),
                    tx('SALARY', '2026-03-25', { creditDebit: 'CRDT', amountMinor: 700000n }),
                    tx('ALERT', '2026-04-01', { bookingStatus: 'PENDING' }),
                ],
                sourceFile: 'test.xml',
                fileSha256: 'abc',
            },
            true,
        );

        const makeDoc = (name: string, date: string): DmsDocument => {
            const sourceFile = join(dir, name);
            writeFileSync(sourceFile, name);
            return {
                asn: 0,
                sha256: createHash('sha256').update(name).digest('hex'),
                date,
                docType: 'INVOICE',
                correspondent: 'Zürich / Müller & Söhne',
                currency: 'CHF',
                amountMinor: 5000n,
                qrrReference: null,
                iban: null,
                tags: [],
                storagePath: '',
                status: 'A',
                sourceFile,
            };
        };
        const { documents } = await repo.insertDocuments([
            makeDoc('december.pdf', '2025-12-20'),
            makeDoc('altered.pdf', '2026-02-01'),
            makeDoc('unrelated.pdf', '2025-06-01'),
        ]);
        const paid = (await repo.listTransactions()).find((t) => t.acctSvcrRef === 'PAID-IN-JAN')!;
        await repo.saveLinks([
            { asn: documents[0].asn, txRef: paid.acctSvcrRef, strategy: 'AMOUNT_DATE', confidence: '0.90', document: documents[0], transaction: paid },
        ]);
        writeFileSync(join(dir, 'altered.pdf'), 'tampered');

        assert.deepEqual(await listExportYears(repo), [2026, 2025]);
        const { zip, summary } = await buildTaxYearExport(repo, 2026);
        const files = readZip(zip);

        const booked = rows(files, 'transactions.csv');
        assert.equal(booked.length, 3);
        assert.match(booked[0], /;-50\.00;.*;INVOICE;ASN-000001$/);
        assert.match(booked[2], /;7000\.00;/);

        const missing = rows(files, 'missing-receipts.csv');
        assert.equal(missing.length, 1);
        assert.ok(missing[0].includes(`"'=HYPERLINK(""http://evil"";""x"")"`), 'formula text must be neutralised');

        assert.deepEqual(rows(files, 'totals.csv'), [
            'CHF;CH9300762011623852957;3;7000.00;100.00;1;50.00',
            'CHF;all accounts;3;7000.00;100.00;1;50.00',
        ]);
        assert.equal(rows(files, 'documents.csv').length, 2);
        assert.ok(files.has('proofs/2025-12-20_Zuerich-Mueller-Soehne_CHF-50.00_ASN-000001.pdf'));
        assert.match(rows(files, 'balances.csv')[0], /;1234\.56;2026-12-31;yes;yes$/);

        assert.deepEqual(summary.problems, ['ASN-000002: file changed since it was archived']);
        assert.match(files.get('README.txt')!.toString('utf8'), /ASN-000002: file changed/);

        for (const line of files.get('SHA256SUMS')!.toString('utf8').trimEnd().split('\n')) {
            const [sum, path] = line.split('  ');
            assert.equal(createHash('sha256').update(files.get(path)!).digest('hex'), sum);
        }

        rmSync(join(dir, 'altered.pdf'));
        const again = await buildTaxYearExport(repo, 2026);
        assert.deepEqual(again.summary.problems, ['ASN-000002: original file is missing']);
        await assert.rejects(buildTaxYearExport(repo, 0), /Invalid tax year/);
    } finally {
        await repo.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

test('starting with your own empty folders loads no sample data', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'own-data-'));
    const server = createSinghGlobalServer({
        sqlitePath: join(dir, 'own.sqlite'),
        vaultDir: join(dir, 'vault'),
        importsDir: join(dir, 'imports'),
        inboxDir: join(dir, 'inbox'),
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
        const overview = (await (await fetch(`${base}/api/overview`)).json()) as {
            accounts: unknown[];
            triage: unknown[];
            exportYears: number[];
        };
        assert.deepEqual([overview.accounts, overview.triage, overview.exportYears], [[], [], []]);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test('web server offers the export years and downloads the archive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tax-export-web-'));
    const server = createSinghGlobalServer({ sqlitePath: join(dir, 'web.sqlite'), vaultDir: join(dir, 'vault') });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
        const overview = (await (await fetch(`${base}/api/overview`)).json()) as { exportYears: number[] };
        assert.deepEqual(overview.exportYears, [2026]);

        const res = await fetch(`${base}/api/export/tax-year/2026`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), 'application/zip');
        assert.match(res.headers.get('content-disposition') ?? '', /tax-year-2026\.zip/);
        const files = readZip(Buffer.from(await res.arrayBuffer()));
        assert.equal([...files.keys()].filter((k) => k.startsWith('proofs/')).length, 3);
        assert.match(files.get('README.txt')!.toString('utf8'), /All archived files were found and are unchanged/);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});
