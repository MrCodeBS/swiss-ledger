import assert from 'node:assert/strict';
import test from 'node:test';
import { formatMinor, formatSwissMinor, parseDecimalToMinor } from '../src/domain/money.ts';
import { computeSwissMod10CheckDigit, formatQrrReference, validateQrrReference } from '../src/domain/qr-mod10.ts';

test('money parser converts decimal strings to exact minor units without float drift', () => {
    const a = parseDecimalToMinor('0.10');
    const b = parseDecimalToMinor('0.20');
    assert.equal(a + b, 30n);
    assert.equal(formatMinor(a + b), '0.30');

    assert.equal(parseDecimalToMinor("4'250.00"), 425000n);
    assert.equal(parseDecimalToMinor('-123.5'), -12350n);
    assert.equal(formatMinor(-12350n), '-123.50');
    assert.equal(formatSwissMinor(1282000n), "12'820.00");
    assert.equal(formatSwissMinor(-1384517400n), "-13'845'174.00");
});

test('money parser rejects invalid formats or sub-cent precision', () => {
    assert.throws(() => parseDecimalToMinor('12.345'));
    assert.throws(() => parseDecimalToMinor('CHF 10.00'));
    assert.throws(() => parseDecimalToMinor(''));
});

test('Swiss Mod-10 validates official SIX QRR reference and rejects tampered check digits', () => {
    const officialVector = '210000000003139471430009017';
    assert.equal(computeSwissMod10CheckDigit(officialVector.slice(0, 26)), 7);
    assert.equal(validateQrrReference(officialVector).valid, true);

    const formatted = formatQrrReference(officialVector);
    assert.equal(formatted, '21 00000 00003 13947 14300 09017');
    assert.equal(validateQrrReference(formatted).valid, true);

    const tampered = '210000000003139471430009018';
    const res = validateQrrReference(tampered);
    assert.equal(res.valid, false);
    assert.equal(res.expectedCheckDigit, 7);
});
