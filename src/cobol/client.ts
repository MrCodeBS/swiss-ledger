import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { formatMinor, parseDecimalToMinor } from '../domain/money.ts';
import { validateQrrReference } from '../domain/qr-mod10.ts';
import type { LedgerRollupResult, ParsedStatement } from '../domain/types.ts';

export type CobolEngine = 'gnucobol' | 'ts-fallback';

export function resolveBinary(name: string): string | null {
    const dir = process.env.COBOL_BIN_DIR;
    if (!dir) {
        return null;
    }
    const candidate = join(dir, process.platform === 'win32' ? `${name}.exe` : name);
    return existsSync(candidate) ? candidate : null;
}

export function verifyQrrWithCobol(reference: string): { valid: boolean; engine: 'gnucobol' | 'ts-fallback' } {
    const bin = resolveBinary('qr_mod10');
    if (bin) {
        const normalized = reference.replace(/\s+/g, '');
        const res = spawnSync(bin, [], {
            input: `${normalized}\n`,
            encoding: 'utf8',
        });
        if (res.error === undefined && res.stdout) {
            const line = res.stdout.trim();
            if (line === 'VALID') {
                return { valid: true, engine: 'gnucobol' };
            }
            if (line.startsWith('INVALID')) {
                return { valid: false, engine: 'gnucobol' };
            }
        }
    }

    return {
        valid: validateQrrReference(reference).valid,
        engine: 'ts-fallback',
    };
}

export function rollupStatementWithCobol(statement: ParsedStatement): LedgerRollupResult {
    const bin = resolveBinary('ledger_rollup');
    const lines: string[] = [];

    if (statement.openingBalance) {
        lines.push(`OPEN|${formatMinor(statement.openingBalance.signedMinor)}`);
    }
    for (const tx of statement.transactions) {
        lines.push(`${tx.creditDebit}|${formatMinor(tx.amountMinor)}`);
    }
    if (statement.closingBalance) {
        lines.push(`CLOSE|${formatMinor(statement.closingBalance.signedMinor)}`);
    }

    if (bin) {
        const res = spawnSync(bin, [], {
            input: `${lines.join('\n')}\n`,
            encoding: 'utf8',
        });
        if (res.error === undefined && res.stdout) {
            const kv = parseKeyValues(res.stdout);
            if (kv.COMPUTED_CLOSE && kv.TOTAL_CRDT && kv.TOTAL_DBIT && kv.DIFF && kv.STATUS) {
                return {
                    computedCloseMinor: parseDecimalToMinor(kv.COMPUTED_CLOSE),
                    totalCreditMinor: parseDecimalToMinor(kv.TOTAL_CRDT),
                    totalDebitMinor: parseDecimalToMinor(kv.TOTAL_DBIT),
                    diffMinor: parseDecimalToMinor(kv.DIFF),
                    balanced: kv.STATUS === 'BALANCED',
                    engine: 'gnucobol',
                };
            }
        }
    }

    let totalCreditMinor = 0n;
    let totalDebitMinor = 0n;
    for (const tx of statement.transactions) {
        if (tx.creditDebit === 'CRDT') {
            totalCreditMinor += tx.amountMinor;
        } else {
            totalDebitMinor += tx.amountMinor;
        }
    }

    const openMinor = statement.openingBalance?.signedMinor ?? 0n;
    const computedCloseMinor = openMinor + totalCreditMinor - totalDebitMinor;
    const diffMinor = statement.closingBalance ? computedCloseMinor - statement.closingBalance.signedMinor : 0n;

    return {
        computedCloseMinor,
        totalCreditMinor,
        totalDebitMinor,
        diffMinor,
        balanced: diffMinor === 0n,
        engine: 'ts-fallback',
    };
}

function parseKeyValues(stdout: string): Record<string, string> {
    const result: Record<string, string> = {};
    for (const rawLine of stdout.split(/\r?\n/)) {
        const idx = rawLine.indexOf('=');
        if (idx > 0) {
            result[rawLine.slice(0, idx).trim()] = rawLine.slice(idx + 1).trim();
        }
    }
    return result;
}
