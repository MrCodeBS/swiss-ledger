import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyAndExtractDocument } from '../src/dms/classifier.ts';
import { cardCharges } from '../src/running-costs/card-statement.ts';
import { type CostDocument, runningCosts } from '../src/running-costs/overview.ts';

const STATEMENT = `Muster Bank
Kreditkartenabrechnung vom 20.11.2026
Karte 1234 56XX XXXX 7890
Datum Valuta Beschreibung Betrag CHF
01.11.26 02.11.26 Saldovortrag 1'200.00
03.11.26 04.11.26 Ihre Zahlung - Vielen Dank 1'200.00 -
05.11.26 06.11.26 NETFLIX.COM Amsterdam NL 20.90
07.11.26 09.11.26 SPOTIFY P2A3B4 Stockholm SE EUR 10.99 11.25
Umrechnungskurs 1.0056 vom 07.11.26 CHF 11.05
Bearbeitungsgebühr 1.75% CHF 0.20
10.11.2026 11.11.2026 Hotel Beispiel Zürich CH 1'234.50
12.11.26 13.11.26 Digitec Galaxus Zürich CH -49.00
Total 1'266.65`;

test('reads the charges of a card statement', () => {
    assert.deepEqual(cardCharges(STATEMENT), [
        { date: '2026-11-05', name: 'NETFLIX.COM Amsterdam NL', currency: 'CHF', amountMinor: 2090n },
        { date: '2026-11-07', name: 'SPOTIFY P2A3B4 Stockholm SE', currency: 'CHF', amountMinor: 1125n },
        { date: '2026-11-10', name: 'Hotel Beispiel Zürich CH', currency: 'CHF', amountMinor: 123450n },
    ]);
});

test('reads a PDF that has every cell on its own line', () => {
    const cells = ['Kreditkartenabrechnung', '05.11.26', '06.11.26', 'NETFLIX.COM', 'Amsterdam NL', '20.90', '07.11.26', '09.11.26', 'SPOTIFY', 'EUR', '10.99', '11.25', '08.11.26', '09.11.26', 'Gutschrift Beispiel', '5.00', '-', 'Total', '27.15'];
    assert.deepEqual(cardCharges(cells.join('\n')).map((c) => [c.date, c.name, c.amountMinor]), [
        ['2026-11-05', 'NETFLIX.COM Amsterdam NL', 2090n],
        ['2026-11-07', 'SPOTIFY', 1125n],
    ]);
});

test('other documents have no card charges', () => {
    assert.deepEqual(cardCharges('Muster Telecom AG\nRechnung, zahlbar mit Kreditkarte\n05.11.26 Anruf 0.30'), []);
    assert.deepEqual(cardCharges('Kreditkartenabrechnung\n31.02.26 01.03.26 Netflix 20.90'), []);
});

test('subscriptions paid by card are running costs, the card bill is not', () => {
    const statement = (asn: number, month: string, spotify: string) => ({
        asn, date: `2026-${month}-20`, correspondent: 'Viseca', amountMinor: 50000n, docType: 'INVOICE', currency: 'CHF', guessed: [],
        text: `Viseca Kreditkartenabrechnung\n05.${month}.26 06.${month}.26 NETFLIX.COM Amsterdam NL 20.90\n07.${month}.26 09.${month}.26 SPOTIFY P${asn}X Stockholm SE EUR 10.99 ${spotify}\n10.${month}.26 11.${month}.26 Coop Zürich CH 50.00`,
    }) as unknown as CostDocument;
    const documents = [statement(1, '10', '11.20'), statement(2, '11', '11.25'), statement(3, '12', '11.25')];
    // The same statement as a scan must not count twice.
    documents.push({ ...documents[2], asn: 4 });
    const { items, totals } = runningCosts({ transactions: [], ownIbans: [], policies: [], documents, today: '2026-12-29' });
    assert.deepEqual(items.map((i) => [i.name, i.source, i.subscription, i.amountMinor, i.varies, i.asn]), [
        ['NETFLIX.COM Amsterdam NL', 'CARD', true, 2090n, false, 3],
        ['SPOTIFY P3X Stockholm SE', 'CARD', true, 1125n, true, 3],
    ]);
    assert.deepEqual(totals, [{ currency: 'CHF', monthlyMinor: 3215n, yearlyMinor: 38580n }]);
});

test('a card bill is filed as a bank statement', () => {
    const typeOf = (text: string) => classifyAndExtractDocument({ filename: 'scan.pdf', text, rawBytes: Buffer.from(text) }).docType;
    assert.equal(typeOf('Swisscard AECS GmbH\nRechnung Ihrer Kreditkarte\nZahlbar bis 15.01.2027'), 'BANK_STMT');
    // What was bought must not decide where the bill goes.
    assert.equal(typeOf('Swisscard AECS GmbH\nRechnung\nKartennummer XXXX 1234\nTransaktionsdatum Betrag\n05.12.2026 Swisscom Energie 59.00\n06.12.2026 Apotheke Medizin 20.00'), 'BANK_STMT');
    assert.equal(typeOf('Kreditkartenabrechnung\n05.12.2026 Beispiel Versicherung 59.00'), 'BANK_STMT');
    assert.equal(typeOf('Quittung\nBezahlt mit Kreditkarte\nTotal CHF 12.00'), 'RECEIPT');
    assert.equal(typeOf('Lebenslauf\nHackathon bei Viseca gewonnen'), 'EMPLOYMENT');
});

test('reads an English statement with one date per line', () => {
    const text = `Swisscard AECS GmbH
Statement date                   20.12.2026
Date                      Transaction                                        Amount in CHF
24.11.2026                YOUR PAYMENT – THANK YOU                                  640.10

New transactions
                          1234 56XXXX X7890 MUSTER HANS American Express
05.12.2026                NETFLIX.COM, AMSTERDAM                                     20.90
06.12.2026                COOP-1234 BEISPIEL, MUSTERWIL                               9.95
07.12.2026                BEISPIEL* DIENST ABC, DUBLIN 2                             22.40
                          CHF 21.85, +2.5% exchange fee (Foreign transaction)
                          Total new transactions                                     53.25`;
    assert.deepEqual(cardCharges(text).map((c) => [c.date, c.name, c.amountMinor]), [
        ['2026-12-05', 'NETFLIX.COM, AMSTERDAM', 2090n],
        ['2026-12-06', 'COOP-1234 BEISPIEL, MUSTERWIL', 995n],
        ['2026-12-07', 'BEISPIEL* DIENST ABC, DUBLIN 2', 2240n],
    ]);
    // Swisscom sends bills, but here it was only paid with the card.
    const bill = text.replace('NETFLIX.COM', 'SWISSCOM ENERGIE');
    assert.equal(classifyAndExtractDocument({ filename: 'scan.pdf', text: bill, rawBytes: Buffer.from(bill) }).docType, 'BANK_STMT');
});
