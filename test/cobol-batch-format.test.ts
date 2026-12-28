import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { formatStatementAsFixedWidthBatch, TXREC_RECORD_LENGTH } from '../src/cobol/batch-format.ts';
import { parseCamt053Xml } from '../src/connectors/camt053-parser.ts';

test('formats ZKB CAMT.053 statement into exact 100-byte TXREC.cpy batch records', () => {
    const xml = readFileSync('fixtures/bank-imports/zkb/2026-11-zkb-camt053.xml', 'utf8');
    const statement = parseCamt053Xml(xml, 'zkb', 'fixtures/bank-imports/zkb/2026-11-zkb-camt053.xml');

    const batch = formatStatementAsFixedWidthBatch(statement);
    const lines = batch.replace(/\r?\n$/, '').split('\n');
    assert.equal(lines.length, 4);

    for (const line of lines) {
        assert.equal(line.length, TXREC_RECORD_LENGTH);
    }

    // Verify TXREC.cpy offsets on the EWZ QRR transaction record (line 1).
    const ewzLine = lines[1];
    assert.equal(ewzLine.slice(0, 1), 'T');
    assert.equal(ewzLine.slice(1, 25).trimEnd(), 'ZKB-REF-20261104-8812');
    assert.equal(ewzLine.slice(25, 29), 'DBIT');
    assert.equal(ewzLine.slice(29, 32), 'CHF');
    assert.equal(ewzLine.slice(32, 47), '000000000034280');
    assert.equal(ewzLine.slice(47, 55), '20261104');
    assert.equal(ewzLine.slice(55, 56), 'B');
    assert.equal(ewzLine.slice(56, 83), '210000000003139471430009017');

    const expectedDat = readFileSync('services/cobol-ledger/test/sample_batch.dat', 'utf8').replaceAll('\r\n', '\n');
    assert.equal(batch, expectedDat);
});
