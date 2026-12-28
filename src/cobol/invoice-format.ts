import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    evaluateInvoiceTriage,
    type ExtractedInvoice,
    type InvoiceDecision,
    type InvoiceTriageReport,
    type PaidInvoiceRecord,
    type TriageBlacklist,
    type TriageReason,
} from '../domain/invoice-triage.ts';
import { normalizeIban, normalizeSwissUid } from '../domain/swiss-validators.ts';

export const INVREC_RECORD_LENGTH = 220;

function padRight(value: string, width: number): string {
    return value.slice(0, width).padEnd(width, ' ');
}

function formatImplied15(minor: bigint | null): string {
    if (minor === null || minor < 0n) {
        return '000000000000000';
    }
    return minor.toString().padStart(15, '0').slice(-15);
}

function compactDate(isoDate: string): string {
    return isoDate.replaceAll('-', '').slice(0, 8).padEnd(8, ' ');
}

function formatInvoiceRecord(inv: ExtractedInvoice): string {
    const uid = inv.vendorUid ? normalizeSwissUid(inv.vendorUid) : '';
    const iban = normalizeIban(inv.iban);
    const qrIban = inv.qrIban ? normalizeIban(inv.qrIban) : '';
    const qrr = inv.qrrReference ? inv.qrrReference.replace(/\s+/g, '') : '';

    const record =
        padRight(inv.id, 16) +
        padRight(inv.invoiceNumber, 20) +
        padRight(uid, 12) +
        padRight(iban, 34) +
        padRight(inv.currency, 3) +
        formatImplied15(inv.subtotalMinor) +
        formatImplied15(inv.vatMinor) +
        formatImplied15(inv.totalMinor) +
        compactDate(inv.issueDate) +
        compactDate(inv.dueDate) +
        (inv.hasQr ? 'Y' : 'N') +
        padRight(qrIban, 21) +
        formatImplied15(inv.qrTotalMinor) +
        padRight(qrr, 27) +
        ' '.repeat(10);

    if (record.length !== INVREC_RECORD_LENGTH) {
        throw new Error(`Invalid INVREC record length ${record.length} for ${inv.id}`);
    }
    return record;
}

/**
 * Formats extracted invoices into the fixed 220-byte layout defined in
 * services/cobol-ledger/copybooks/INVREC.cpy.
 */
export function formatInvoicesAsFixedWidthBatch(invoices: readonly ExtractedInvoice[]): string {
    if (invoices.length === 0) {
        return '';
    }
    return `${invoices.map(formatInvoiceRecord).join('\n')}\n`;
}

function formatBlacklistFile(blacklist: TriageBlacklist): string {
    const lines: string[] = [];
    for (const iban of blacklist.ibans) {
        lines.push(`IBAN${padRight(normalizeIban(iban), 34)}`);
    }
    for (const uid of blacklist.uids) {
        lines.push(`UID ${padRight(normalizeSwissUid(uid), 34)}`);
    }
    return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

function formatPaidFile(paidInvoices: readonly PaidInvoiceRecord[]): string {
    const lines: string[] = [];
    for (const item of paidInvoices) {
        if (item.qrrReference) {
            lines.push(`QRR ${padRight(item.qrrReference.replace(/\s+/g, ''), 48)}`);
        }
        const uid = item.vendorUid ? normalizeSwissUid(item.vendorUid) : '';
        const key = `${uid}|${item.invoiceNumber.trim().toUpperCase()}`;
        lines.push(`KEY ${padRight(key, 48)}`);
    }
    return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

function resolveInvoiceTriageBinary(): string | null {
    const dir = process.env.COBOL_BIN_DIR;
    if (!dir) {
        return null;
    }
    const candidate = join(dir, process.platform === 'win32' ? 'invoice_triage.exe' : 'invoice_triage');
    return existsSync(candidate) ? candidate : null;
}

export function triageInvoicesWithCobol(
    invoices: readonly ExtractedInvoice[],
    blacklist: TriageBlacklist = { ibans: [], uids: [] },
    paidInvoices: readonly PaidInvoiceRecord[] = [],
): InvoiceTriageReport {
    const bin = resolveInvoiceTriageBinary();
    if (bin) {
        const workDir = mkdtempSync(join(tmpdir(), 'hv-triage-'));
        try {
            const invPath = join(workDir, 'invoices.dat');
            const blPath = join(workDir, 'blacklist.dat');
            const paidPath = join(workDir, 'paid.dat');
            const outPath = join(workDir, 'decisions.txt');

            writeFileSync(invPath, formatInvoicesAsFixedWidthBatch(invoices), 'utf8');
            writeFileSync(blPath, formatBlacklistFile(blacklist), 'utf8');
            writeFileSync(paidPath, formatPaidFile(paidInvoices), 'utf8');

            const res = spawnSync(bin, [invPath, blPath, paidPath, outPath], { encoding: 'utf8' });
            if (res.error === undefined && existsSync(outPath)) {
                return parseCobolDecisionReport(readFileSync(outPath, 'utf8'));
            }
        } finally {
            rmSync(workDir, { recursive: true, force: true });
        }
    }

    return evaluateInvoiceTriage(invoices, blacklist, paidInvoices);
}

function parseCobolDecisionReport(reportText: string): InvoiceTriageReport {
    const decisions: InvoiceDecision[] = [];
    const counts: Record<string, number> = {};

    for (const rawLine of reportText.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) {
            continue;
        }
        if (line.startsWith('DECISION|')) {
            const [, invoiceId, decisionRaw, reasonRaw, rereadRaw] = line.split('|');
            decisions.push({
                invoiceId,
                decision: decisionRaw === 'PAY' ? 'PAY' : 'NOT_PAY',
                reason: reasonRaw as TriageReason,
                rereadRequired: rereadRaw === 'REREAD=Y',
            });
            continue;
        }
        const eq = line.indexOf('=');
        if (eq > 0) {
            counts[line.slice(0, eq)] = Number(line.slice(eq + 1));
        }
    }

    return {
        decisions,
        totalInvoices: counts.TOTAL_INVOICES ?? decisions.length,
        payCount: counts.PAY_COUNT ?? decisions.filter((d) => d.decision === 'PAY').length,
        notPayCount: counts.NOT_PAY_COUNT ?? decisions.filter((d) => d.decision === 'NOT_PAY').length,
        rereadCount: counts.REREAD_COUNT ?? decisions.filter((d) => d.rereadRequired).length,
        engine: 'gnucobol',
    };
}
