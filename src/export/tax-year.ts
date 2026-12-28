import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { taxYearTotalsWithCobol } from '../cobol/tax-year.ts';
import type { StoredLink, VaultRepository } from '../db/repository.ts';
import { foldAscii } from '../dms/classification-rules.ts';
import type { DmsDocument } from '../dms/vault.ts';
import { formatMinor } from '../domain/money.ts';
import type { NormalizedTransaction } from '../domain/types.ts';
import { createZip, type ZipEntry } from './zip.ts';

export interface TaxYearSummary {
    year: number;
    transactions: number;
    documents: number;
    proofFiles: number;
    missingReceipts: number;
    /** Proof files that are gone or no longer match their stored SHA-256. */
    problems: string[];
}

export interface TaxYearExport {
    filename: string;
    zip: Buffer;
    summary: TaxYearSummary;
}

/** A cell holding free text from outside, such as a bank or a scanned letter. */
interface TextCell {
    text: string | null;
}

type Cell = string | TextCell;

function text(value: string | null): TextCell {
    return { text: value };
}

/**
 * Spreadsheets run cells starting with = + - @ as formulas. A payment message
 * is written by a stranger, so such text gets a leading apostrophe.
 */
function renderCell(cell: Cell): string {
    let value = typeof cell === 'string' ? cell : (cell.text ?? '');
    if (typeof cell !== 'string' && /^[\s]*[=+\-@]/.test(value)) {
        value = `'${value}`;
    }
    return /[";\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/** Semicolons and a BOM make Excel open the file correctly with Swiss settings. */
function toCsv(header: readonly string[], rows: readonly (readonly Cell[])[]): Buffer {
    const lines = [header, ...rows].map((row) => row.map(renderCell).join(';'));
    return Buffer.from(`\uFEFF${lines.join('\r\n')}\r\n`, 'utf8');
}

function asnLabel(asn: number): string {
    return `ASN-${String(asn).padStart(6, '0')}`;
}

// ASCII only: some unzip tools still garble umlauts in file names.
function proofPath(doc: DmsDocument): string {
    const sender =
        foldAscii(doc.correspondent)
            .replace(/[^A-Za-z0-9]+/g, '-')
            .slice(0, 60)
            .replace(/^-+|-+$/g, '') || 'Unknown';
    const ext = /^\.[a-z0-9]{1,8}$/i.exec(extname(doc.sourceFile))?.[0].toLowerCase() ?? '';
    return `proofs/${doc.date}_${sender}_${doc.currency}-${formatMinor(doc.amountMinor)}_${asnLabel(doc.asn)}${ext}`;
}

function txKey(bankId: string, ref: string): string {
    return `${bankId}:${ref}`;
}

/** Years that have bank entries or documents, newest first. */
export async function listExportYears(repo: VaultRepository): Promise<number[]> {
    const transactions = await repo.listTransactions();
    const { documents } = await repo.searchDocuments('*');
    const years = new Set<number>();
    for (const date of [...transactions.map((t) => t.bookingDate), ...documents.map((d) => d.date)]) {
        const year = Number(date.slice(0, 4));
        if (year > 0) years.add(year);
    }
    return Array.from(years).sort((a, b) => b - a);
}

function transactionRow(tx: NormalizedTransaction, docs: readonly DmsDocument[]): Cell[] {
    const signed = tx.creditDebit === 'DBIT' ? -tx.amountMinor : tx.amountMinor;
    return [
        tx.bookingDate,
        tx.valueDate ?? '',
        tx.bankId,
        tx.accountIban,
        tx.currency,
        formatMinor(signed),
        text(tx.counterpartyName),
        text(tx.remittanceInfo),
        text(tx.qrReference),
        text(tx.acctSvcrRef),
        docs.map((d) => d.docType).join(', '),
        docs.map((d) => asnLabel(d.asn)).join(', '),
    ];
}

const TRANSACTION_HEADER = [
    'booking_date',
    'value_date',
    'bank',
    'iban',
    'currency',
    'amount',
    'counterparty',
    'message',
    'qr_reference',
    'bank_reference',
    'document_category',
    'documents',
];

/**
 * Collects one year for a tax return: booked entries, documents, balances,
 * payments without a receipt, the original files, and their checksums.
 */
export async function buildTaxYearExport(repo: VaultRepository, year: number): Promise<TaxYearExport> {
    if (!Number.isInteger(year) || year < 1900 || year > 9999) {
        throw new Error(`Invalid tax year: ${year}`);
    }
    const prefix = `${year}-`;
    const yearEnd = `${year}-12-31`;

    const accounts = await repo.listAccounts();
    // PENDING entries come from alert emails and are not official bank records.
    const transactions = (await repo.listTransactions()).filter(
        (t) => t.bookingStatus === 'BOOKED' && t.bookingDate.startsWith(prefix),
    );
    const { documents: allDocuments } = await repo.searchDocuments('*');
    const links: StoredLink[] = await repo.listLinks();

    const byAsn = new Map(allDocuments.map((d) => [d.asn, d]));
    const docsByTx = new Map<string, DmsDocument[]>();
    for (const link of links) {
        const doc = byAsn.get(link.asn);
        if (!doc) continue;
        const key = txKey(link.bankId, link.txRef);
        docsByTx.set(key, [...(docsByTx.get(key) ?? []), doc]);
    }
    const docsFor = (tx: NormalizedTransaction) => docsByTx.get(txKey(tx.bankId, tx.acctSvcrRef)) ?? [];

    // An invoice dated in December but paid in January belongs to both years.
    const linkedAsns = new Set(transactions.flatMap((t) => docsFor(t).map((d) => d.asn)));
    const documents = allDocuments
        .filter((d) => d.date.startsWith(prefix) || linkedAsns.has(d.asn))
        .sort((a, b) => a.date.localeCompare(b.date) || a.asn - b.asn);

    const problems: string[] = [];
    const proofs: ZipEntry[] = [];
    const documentRows: Cell[][] = [];
    for (const doc of documents) {
        let path = '';
        if (!doc.sourceFile || !existsSync(doc.sourceFile)) {
            problems.push(`${asnLabel(doc.asn)}: original file is missing`);
        } else {
            const data = readFileSync(doc.sourceFile);
            path = proofPath(doc);
            proofs.push({ path, data });
            if (createHash('sha256').update(data).digest('hex') !== doc.sha256) {
                problems.push(`${asnLabel(doc.asn)}: file changed since it was archived`);
            }
        }
        documentRows.push([
            asnLabel(doc.asn),
            doc.date,
            doc.docType,
            text(doc.correspondent),
            doc.currency,
            formatMinor(doc.amountMinor),
            text(doc.qrrReference),
            text(doc.tags.join(', ')),
            path,
            doc.sha256,
        ]);
    }

    const { totals } = taxYearTotalsWithCobol(transactions.map((t) => ({ ...t, receipts: docsFor(t).length })), year);
    const unproven = totals.missing.map((i) => transactions[i]);

    const entries: ZipEntry[] = [
        {
            path: 'transactions.csv',
            data: toCsv(TRANSACTION_HEADER, transactions.map((t) => transactionRow(t, docsFor(t)))),
        },
        {
            path: 'missing-receipts.csv',
            data: toCsv(TRANSACTION_HEADER, unproven.map((t) => transactionRow(t, []))),
        },
        {
            path: 'totals.csv',
            data: toCsv(
                ['currency', 'iban', 'entries', 'money_in', 'money_out', 'payments_without_receipt', 'amount_without_receipt'],
                totals.rows.map((r) => [
                    r.currency,
                    r.accountIban ?? 'all accounts',
                    String(r.entries),
                    formatMinor(r.inMinor),
                    formatMinor(r.outMinor),
                    String(r.missing),
                    formatMinor(r.missingMinor),
                ]),
            ),
        },
        {
            path: 'documents.csv',
            data: toCsv(
                ['id', 'date', 'category', 'sender', 'currency', 'amount', 'qr_reference', 'tags', 'file', 'sha256'],
                documentRows,
            ),
        },
        {
            path: 'balances.csv',
            data: toCsv(
                ['bank', 'iban', 'currency', 'closing_balance', 'balance_date', 'is_year_end', 'reconciled'],
                accounts.map((a) => [
                    a.bankId,
                    a.iban,
                    a.currency,
                    formatMinor(a.closingBalanceMinor),
                    a.balanceAsOf ?? '',
                    a.balanceAsOf === yearEnd ? 'yes' : 'no',
                    a.balanced ? 'yes' : 'no',
                ]),
            ),
        },
        ...proofs,
    ];

    const summary: TaxYearSummary = {
        year,
        transactions: transactions.length,
        documents: documents.length,
        proofFiles: proofs.length,
        missingReceipts: unproven.length,
        problems,
    };

    entries.push({ path: 'README.txt', data: Buffer.from(renderReadme(summary, yearEnd), 'utf8') });
    const sums = entries.map((e) => `${createHash('sha256').update(e.data).digest('hex')}  ${e.path}`);
    entries.push({ path: 'SHA256SUMS', data: Buffer.from(`${sums.join('\n')}\n`, 'utf8') });

    return { filename: `tax-year-${year}.zip`, zip: createZip(entries), summary };
}

function renderReadme(s: TaxYearSummary, yearEnd: string): string {
    return [
        `Tax year ${s.year}`,
        '',
        `transactions.csv      ${s.transactions} booked bank entries`,
        `missing-receipts.csv  ${s.missingReceipts} payments without a linked document`,
        'totals.csv            money in and out per account and currency',
        `documents.csv         ${s.documents} documents dated or paid in ${s.year}`,
        `proofs/               ${s.proofFiles} original files`,
        'balances.csv          latest imported balance per account',
        'SHA256SUMS            checksums, verify with: sha256sum -c SHA256SUMS',
        '',
        `Check balances.csv: the balance is for ${yearEnd} only where is_year_end is "yes".`,
        'Otherwise import the statement that ends on that date and export again.',
        '',
        s.problems.length > 0 ? 'Problems found:' : 'All archived files were found and are unchanged.',
        ...s.problems.map((p) => `- ${p}`),
        '',
        'This is a record of your data, not tax advice.',
        '',
    ].join('\n');
}
