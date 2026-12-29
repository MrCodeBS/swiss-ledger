import assert from 'node:assert/strict';
import test from 'node:test';
import { bankIn, type BankDocument, listBanks } from '../src/domain/banks.ts';

const doc = (asn: number, docType: string, correspondent: string, text = ''): BankDocument => ({ asn, docType, correspondent, text });

test('recognises banks by name', () => {
    assert.equal(bankIn('Zürcher Kantonalbank'), 'Zürcher Kantonalbank');
    assert.equal(bankIn('ZKB'), 'Zürcher Kantonalbank');
    assert.equal(bankIn('UBS Switzerland AG'), 'UBS');
    assert.equal(bankIn('Bank Cler AG'), 'Bank Cler');
    assert.equal(bankIn('Raiffeisenbank Muster'), 'Raiffeisen');
    assert.equal(bankIn('Musterische Kantonalbank'), 'Musterische Kantonalbank', 'a bank the list does not know');
    for (const other of ['Muster AG', 'Subset AG', 'Datenbank AG', 'Neonlicht GmbH', 'Likewise AG', 'Powerbank Shop']) assert.equal(bankIn(other), null, other);
});

test('lists the banks with statements and those found in documents', () => {
    const banks = listBanks(
        [{ bankId: 'zkb' }, { bankId: 'zkb' }, { bankId: 'ubs' }],
        [
            doc(1, 'BANK_STMT', 'Zürcher Kantonalbank'),
            doc(2, 'LETTER', 'Migros Bank AG'),
            doc(3, 'BANK_STMT', 'Migros Bank'),
            doc(4, 'BANK_STMT', 'scan0001', 'PostFinance\nKontoauszug'),
            doc(5, 'BANK_STMT', 'scan0002', 'Kontoauszug\nZahlung an Valiant\nZahlung an Revolut'),
        ],
    );
    assert.deepEqual(banks, [
        { name: 'UBS', accounts: 1, documents: [] },
        { name: 'Zürcher Kantonalbank', accounts: 2, documents: [1] },
        { name: 'Migros Bank', accounts: 0, documents: [2, 3] },
        { name: 'PostFinance', accounts: 0, documents: [4] },
    ]);
});

test('a job application or an invoice does not make it your bank', () => {
    assert.deepEqual(listBanks([], [
        doc(1, 'EMPLOYMENT', 'UBS Switzerland AG'),
        doc(2, 'CERTIFICATE', 'Migros Bank AG'),
        doc(3, 'INVOICE', 'Muster AG', 'Zahlbar an: PostFinance'),
        doc(4, 'COMPANY', 'Bank Cler AG'),
    ]), []);
});
