import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { type AuditEntry, checkAuditLog, checkpointOf, nextAuditEntry, parseCheckpoint } from '../src/audit/audit-log.ts';
import { checkAuditLogWithCobol } from '../src/cobol/audit-check.ts';
import { createVaultRepository } from '../src/db/factory.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

const binDir = process.env.COBOL_BIN_DIR;
const compiled = Boolean(binDir) && existsSync(join(binDir ?? '', 'audit_check'));

function sampleLog(count: number): AuditEntry[] {
    const log: AuditEntry[] = [];
    for (let i = 1; i <= count; i++) {
        log.push(nextAuditEntry(log.at(-1) ?? null, { actorType: 'user', action: 'update_document_metadata', entityType: 'document', metadata: { asn: i } }));
    }
    return log;
}

const problems = (log: AuditEntry[], checkpoint: string | null = null) =>
    checkAuditLogWithCobol(log, checkpoint ? parseCheckpoint(checkpoint) : null).problems;

test('an untouched audit log has no problems', () => {
    const log = sampleLog(5);
    assert.deepEqual(log.map((e) => e.entryNo), [1, 2, 3, 4, 5]);
    assert.deepEqual(problems(log), []);
    assert.deepEqual(problems(log, checkpointOf(log[2])), []);
    assert.deepEqual(problems([]), []);
});

test('finds changed, removed and inserted entries', () => {
    const log = sampleLog(5);
    for (const change of [{ details: '{"asn":99}' }, { recordedAt: '2020-01-01T00:00:00.000Z' }, { actorType: 'worker' as const }]) {
        assert.deepEqual(problems(log.map((e) => (e.entryNo === 3 ? { ...e, ...change } : e))), [{ entryNo: 3, reason: 'CHANGED' }]);
    }
    assert.deepEqual(problems(log.filter((e) => e.entryNo !== 3)), [{ entryNo: 4, reason: 'GAP' }]);
    assert.deepEqual(problems(log.slice(1)), [{ entryNo: 2, reason: 'GAP' }]);

    // Correcting the checksum of a changed entry breaks the one after it.
    const forged = nextAuditEntry(log[1], { actorType: 'user', action: 'sign_in', entityType: 'session' });
    assert.deepEqual(problems([log[0], log[1], forged, log[3], log[4]]), [{ entryNo: 4, reason: 'CHANGED' }]);
});

test('a checkpoint finds removed last entries and a rewritten log', () => {
    const log = sampleLog(5);
    const checkpoint = checkpointOf(log[4]);
    assert.deepEqual(problems(log.slice(0, 4)), []);
    assert.deepEqual(problems(log.slice(0, 4), checkpoint), [{ entryNo: 5, reason: 'CHECKPOINT' }]);
    assert.deepEqual(problems([], checkpoint), [{ entryNo: 5, reason: 'CHECKPOINT' }]);
    const rewritten = sampleLog(5).map((e) => ({ ...e }));
    rewritten[4] = nextAuditEntry(rewritten[3], { actorType: 'user', action: 'sign_in', entityType: 'session' });
    assert.deepEqual(problems(rewritten), []);
    assert.deepEqual(problems(rewritten, checkpoint), [{ entryNo: 5, reason: 'CHECKPOINT' }]);
    for (const bad of ['', '5', '0-' + 'a'.repeat(64), '5-xyz', `5-${'a'.repeat(63)}`]) assert.throws(() => parseCheckpoint(bad));
});

test('COBOL and TypeScript agree on 3,000 entries', { skip: !compiled && 'audit_check is not compiled' }, () => {
    const log = sampleLog(3000)
        .filter((e) => e.entryNo % 701 !== 0)
        .map((e) => (e.entryNo % 500 === 0 ? { ...e, details: '{}' } : e));
    const checkpoint = { entryNo: 3001, hash: 'a'.repeat(64) };
    const expected = checkAuditLog(log, checkpoint);
    assert.equal(expected.length, 11);
    assert.deepEqual(checkAuditLogWithCobol(log, checkpoint), { problems: expected, engine: 'gnucobol' });
});

test('the app records what changed and shows when the log was altered', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-'));
    const sqlitePath = join(dir, 'test.sqlite');
    const repo = createVaultRepository({ databaseUrl: '', sqlitePath });
    const server = createSinghGlobalServer({ repo, vaultDir: join(dir, 'vault') });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const send = (method: string, path: string, body: unknown) =>
        fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const audit = async (query = '') => (await fetch(`${base}/api/audit${query}`)).json();
    try {
        const { documents } = await (await fetch(`${base}/api/dms/search`)).json();
        const doc = documents[0];
        const start = (await audit()).total;

        await send('PATCH', `/api/documents/${doc.asn}`, { correspondent: 'Neuer Name AG' });
        await send('PATCH', `/api/documents/${doc.asn}`, { correspondent: 'Neuer Name AG' });
        await send('POST', '/api/triage/INV-002', { decision: 'PAY' });

        const log = await audit();
        assert.equal(log.total, start + 2, 'saving without a change is not recorded');
        assert.deepEqual(log.problems, []);
        assert.equal(log.entries[0].action, 'override_invoice_decision');
        assert.deepEqual(log.entries[0].details, { invoiceId: 'INV-002', from: 'NOT_PAY', to: 'PAY' });
        assert.deepEqual(log.entries[1].details, { asn: doc.asn, changes: { correspondent: [doc.correspondent, 'Neuer Name AG'] } });

        const db = new DatabaseSync(sqlitePath);
        db.prepare("UPDATE audit_entries SET details = replace(details, 'Neuer Name AG', 'Anderer AG') WHERE entry_no = ?").run(start + 1);
        assert.deepEqual((await audit()).problems, [{ entryNo: start + 1, reason: 'CHANGED' }]);
        db.prepare('DELETE FROM audit_entries WHERE entry_no > ?').run(start);
        db.close();
        assert.deepEqual((await audit()).problems, []);
        assert.deepEqual((await audit(`?checkpoint=${log.checkpoint}`)).problems, [{ entryNo: start + 2, reason: 'CHECKPOINT' }]);
        assert.equal((await fetch(`${base}/api/audit?checkpoint=abc`)).status, 400);
    } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
