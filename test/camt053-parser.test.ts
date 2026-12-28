import assert from 'node:assert/strict';
import test from 'node:test';
import { rollupStatementWithCobol } from '../src/cobol/client.ts';
import { ingestAllBankFolders } from '../src/connectors/camt053-folder.ts';
import { parseCamt053Xml } from '../src/connectors/camt053-parser.ts';

test('ingests ZKB (.08), UBS (.04), and PostFinance (.08) CAMT.053 fixtures with balanced rollups', async () => {
    const statements = await ingestAllBankFolders('fixtures/bank-imports');
    assert.equal(statements.length, 3);

    const byBank = new Map(statements.map((s) => [s.bankId, s]));

    const zkb = byBank.get('zkb');
    assert.ok(zkb);
    assert.equal(zkb.accountIban, 'CH9300762011623852957');
    assert.equal(zkb.transactions.length, 2);
    assert.equal(zkb.transactions[0].amountMinor, 34280n);
    assert.equal(zkb.transactions[0].creditDebit, 'DBIT');
    assert.equal(zkb.transactions[0].qrReference, '210000000003139471430009017');
    assert.equal(zkb.transactions[0].qrReferenceType, 'QRR');
    assert.equal(zkb.transactions[0].qrReferenceValid, true);
    assert.equal(zkb.transactions[0].counterpartyName, 'EWZ Elektrizitätswerk der Stadt Zürich');

    const zkbRollup = rollupStatementWithCobol(zkb);
    assert.equal(zkbRollup.balanced, true);
    assert.equal(zkbRollup.diffMinor, 0n);
    assert.equal(zkbRollup.computedCloseMinor, 384270n);

    const ubs = byBank.get('ubs');
    assert.ok(ubs);
    assert.equal(ubs.accountIban, 'CH5600230230123456789');
    assert.equal(ubs.transactions.length, 2);
    assert.equal(ubs.transactions[0].creditDebit, 'CRDT');
    assert.equal(ubs.transactions[0].counterpartyName, 'Helvetia Tech AG');
    assert.equal(ubs.transactions[1].creditDebit, 'DBIT');
    assert.equal(rollupStatementWithCobol(ubs).balanced, true);

    const pf = byBank.get('postfinance');
    assert.ok(pf);
    assert.equal(pf.accountIban, 'CH3909000000123456789');
    assert.equal(pf.transactions.length, 2);
    assert.equal(pf.transactions[1].qrReference, '310000000000000000001234566');
    assert.equal(pf.transactions[1].qrReferenceValid, true);
    assert.equal(rollupStatementWithCobol(pf).balanced, true);
});

test('folder connector skips already-seen SHA-256 statements on repeat runs', async () => {
    const seen = new Set<string>();
    const first = await ingestAllBankFolders('fixtures/bank-imports', seen);
    assert.equal(first.length, 3);

    const second = await ingestAllBankFolders('fixtures/bank-imports', seen);
    assert.equal(second.length, 0);
});

test('CAMT.053 parser generates deterministic AcctSvcrRef fallback when bank omits it', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.04">
      <BkToCstmrStmt>
        <Stmt>
          <Id>SYNTH-1</Id>
          <Acct><Id><IBAN>CH9300762011623852957</IBAN></Id><Ccy>CHF</Ccy></Acct>
          <Ntry>
            <Amt Ccy="CHF">19.90</Amt>
            <CdtDbtInd>DBIT</CdtDbtInd>
            <BookgDt><Dt>2026-11-15</Dt></BookgDt>
            <NtryDtls><TxDtls><RltdPties><Cdtr><Nm>Migros</Nm></Cdtr></RltdPties></TxDtls></NtryDtls>
          </Ntry>
        </Stmt>
      </BkToCstmrStmt>
    </Document>`;

    const a = parseCamt053Xml(xml, 'zkb', 'a.xml');
    const b = parseCamt053Xml(xml, 'zkb', 'b.xml');
    assert.match(a.transactions[0].acctSvcrRef, /^SYNTH-[0-9a-f]{20}$/);
    assert.equal(a.transactions[0].acctSvcrRef, b.transactions[0].acctSvcrRef);
});
