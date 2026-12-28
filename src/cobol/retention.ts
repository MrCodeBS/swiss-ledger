import { spawnSync } from 'node:child_process';
import { checkRetention, type KeepUntil, type RetentionInput } from '../dms/retention.ts';
import { type CobolEngine, resolveBinary } from './client.ts';

function runRetentionCheck(docs: readonly RetentionInput[], today: string): Map<number, KeepUntil> | null {
    const bin = resolveBinary('retention_check');
    if (!bin) return null;
    const lines = docs.map((d) => ['DOC', d.asn, d.date, d.docType, d.amountMinor].join('|'));
    const res = spawnSync(bin, [], {
        input: `TODAY|${today}\n${lines.join('\n')}\n`,
        encoding: 'utf8',
        timeout: 30_000,
        maxBuffer: 16 * 1024 * 1024,
    });
    if (res.error !== undefined || res.status !== 0) return null;

    const keepUntil = new Map<number, KeepUntil>();
    let count = -1;
    for (const line of res.stdout.split(/\r?\n/)) {
        const [kind, value, date] = line.trim().split('|');
        if (kind === 'KEEP') keepUntil.set(Number(value), date);
        else if (kind === 'ALWAYS') keepUntil.set(Number(value), 'always');
        else if (kind === 'FREE') keepUntil.set(Number(value), null);
        else if (kind === 'END') count = Number(value);
    }
    return count === docs.length && keepUntil.size === count ? keepUntil : null;
}

/** How long each document should be kept; null means it may be deleted. */
export function checkRetentionWithCobol(
    docs: readonly RetentionInput[],
    today: string,
): { keepUntil: Map<number, KeepUntil>; engine: CobolEngine } {
    const keepUntil = runRetentionCheck(docs, today);
    return keepUntil ? { keepUntil, engine: 'gnucobol' } : { keepUntil: checkRetention(docs, today), engine: 'ts-fallback' };
}
