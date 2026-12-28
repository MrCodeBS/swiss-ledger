import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveBinary } from '../src/cobol/client.ts';
import { checkRetentionWithCobol } from '../src/cobol/retention.ts';
import { checkRetention, type RetentionInput } from '../src/dms/retention.ts';

const doc = (asn: number, date: string, docType: RetentionInput['docType'] = 'INVOICE', amountMinor = 100n): RetentionInput => ({ asn, date, docType, amountMinor });

test('documents are kept until the end of the tenth year', () => {
    const docs = [doc(1, '2016-01-01'), doc(2, '2016-12-31'), doc(3, '2017-01-01'), doc(4, '2024-02-29')];
    assert.deepEqual([...checkRetention(docs, '2026-12-31')], [[1, '2026-12-31'], [2, '2026-12-31'], [3, '2027-12-31'], [4, '2034-12-31']]);
    assert.deepEqual([...checkRetention(docs, '2027-01-01')], [[1, null], [2, null], [3, '2027-12-31'], [4, '2034-12-31']]);
});

test('only letters without an amount are free earlier', () => {
    const docs = [doc(1, '2026-05-01', 'LETTER', 0n), doc(2, '2026-05-01', 'LETTER', 1n), doc(3, '2026-05-01', 'CONTRACT', 0n)];
    assert.deepEqual([...checkRetention(docs, '2026-12-28')], [[1, null], [2, '2036-12-31'], [3, '2036-12-31']]);
});

test('certificates and company papers are always kept', () => {
    const docs = [doc(1, '1998-07-01', 'CERTIFICATE', 0n), doc(2, '2001-03-15', 'COMPANY', 0n), doc(3, '2001-03-15', 'CONTRACT', 0n)];
    assert.deepEqual([...checkRetention(docs, '2026-12-29')], [[1, 'always'], [2, 'always'], [3, null]]);
});

test('a date that does not exist is refused', () => {
    for (const date of ['2026-02-29', '2026-13-01', '', '01.05.2026']) assert.throws(() => checkRetention([doc(1, date)], '2026-12-28'), /date/);
    assert.throws(() => checkRetention([], '2026-02-30'), /date/);
});

test('COBOL and TypeScript agree on every retention date', { skip: !resolveBinary('retention_check') && 'needs GnuCOBOL' }, () => {
    const types: RetentionInput['docType'][] = ['LETTER', 'INVOICE', 'TAX', 'CERTIFICATE', 'COMPANY'];
    const docs = Array.from({ length: 300 }, (_, i) =>
        doc(i + 1, `${2008 + (i % 20)}-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`, types[i % types.length], BigInt(i % 4)),
    );
    for (const today of ['2026-12-31', '2027-01-01']) {
        const result = checkRetentionWithCobol(docs, today);
        assert.equal(result.engine, 'gnucobol');
        assert.deepEqual([...result.keepUntil], [...checkRetention(docs, today)]);
    }
});
