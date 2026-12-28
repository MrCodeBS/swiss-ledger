import { createHash } from 'node:crypto';
import type { RepositoryAuditEntry } from '../db/repository.ts';

export interface AuditEntry {
    entryNo: number;
    recordedAt: string;
    actorType: RepositoryAuditEntry['actorType'];
    action: string;
    entityType: string;
    /** JSON, kept as text: the checksum needs exactly the same characters every time. */
    details: string;
    hash: string;
}

export interface Checkpoint {
    entryNo: number;
    hash: string;
}

export interface AuditProblem {
    entryNo: number;
    reason: 'GAP' | 'CHANGED' | 'CHECKPOINT';
}

/** Includes the checksum of the entry before, so changing one entry shows in the chain. */
export function auditHash(previousHash: string, e: Omit<AuditEntry, 'hash'>): string {
    const content = JSON.stringify([previousHash, e.entryNo, e.recordedAt, e.actorType, e.action, e.entityType, e.details]);
    return createHash('sha256').update(content).digest('hex');
}

export function nextAuditEntry(last: Checkpoint | null, entry: RepositoryAuditEntry): AuditEntry {
    const next = {
        entryNo: (last?.entryNo ?? 0) + 1,
        recordedAt: new Date().toISOString(),
        actorType: entry.actorType,
        action: entry.action,
        entityType: entry.entityType,
        details: JSON.stringify(entry.metadata ?? {}),
    };
    return { ...next, hash: auditHash(last?.hash ?? '', next) };
}

export function checkpointOf(entry: Checkpoint): string {
    return `${entry.entryNo}-${entry.hash}`;
}

export function parseCheckpoint(raw: string): Checkpoint {
    const match = /^([1-9]\d{0,8})-([0-9a-f]{64})$/.exec(raw.trim().toLowerCase());
    if (!match) throw new Error('This is not a complete checkpoint code');
    return { entryNo: Number(match[1]), hash: match[2] };
}

/** TypeScript version of audit_check.cbl. */
export function checkAuditLog(log: readonly AuditEntry[], checkpoint: Checkpoint | null = null): AuditProblem[] {
    const problems: AuditProblem[] = [];
    let last: AuditEntry | null = null;
    for (const entry of log) {
        if (entry.entryNo !== (last?.entryNo ?? 0) + 1) problems.push({ entryNo: entry.entryNo, reason: 'GAP' });
        else if (entry.hash !== auditHash(last?.hash ?? '', entry)) problems.push({ entryNo: entry.entryNo, reason: 'CHANGED' });
        last = entry;
    }
    if (checkpoint && !log.some((e) => e.entryNo === checkpoint.entryNo && e.hash === checkpoint.hash)) {
        problems.push({ entryNo: checkpoint.entryNo, reason: 'CHECKPOINT' });
    }
    return problems;
}
