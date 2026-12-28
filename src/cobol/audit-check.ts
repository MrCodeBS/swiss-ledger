import { spawnSync } from 'node:child_process';
import { type AuditEntry, type AuditProblem, auditHash, type Checkpoint, checkAuditLog } from '../audit/audit-log.ts';
import { type CobolEngine, resolveBinary } from './client.ts';

function runAuditCheck(log: readonly AuditEntry[], checkpoint: Checkpoint | null): AuditProblem[] | null {
    const bin = resolveBinary('audit_check');
    if (!bin) return null;
    const lines = log.map((e, i) => ['ENTRY', e.entryNo, e.hash, auditHash(log[i - 1]?.hash ?? '', e)].join('|'));
    if (checkpoint) lines.unshift(`CHECKPOINT|${checkpoint.entryNo}|${checkpoint.hash}`);
    const res = spawnSync(bin, [], {
        input: `${lines.join('\n')}\n`,
        encoding: 'utf8',
        timeout: 30_000,
        maxBuffer: 16 * 1024 * 1024,
    });
    // 4 means the check ran and found problems.
    if (res.error !== undefined || (res.status !== 0 && res.status !== 4)) return null;

    const rows = res.stdout.trim().split(/\r?\n/).map((line) => line.split('|'));
    const problems = rows
        .filter(([kind]) => kind === 'PROBLEM')
        .map(([, entryNo, reason]) => ({ entryNo: Number(entryNo), reason: reason as AuditProblem['reason'] }));
    const [kind, entries, count] = rows.at(-1) ?? [];
    return kind === 'END' && Number(entries) === log.length && Number(count) === problems.length ? problems : null;
}

/** Finds entries that were changed or removed after they were written. */
export function checkAuditLogWithCobol(
    log: readonly AuditEntry[],
    checkpoint: Checkpoint | null = null,
): { problems: AuditProblem[]; engine: CobolEngine } {
    const problems = runAuditCheck(log, checkpoint);
    return problems ? { problems, engine: 'gnucobol' } : { problems: checkAuditLog(log, checkpoint), engine: 'ts-fallback' };
}
