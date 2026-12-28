import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { lastDayOfNoticeWithCobol, yearlyPremiumsWithCobol } from '../src/cobol/insurance.ts';
import { type InsurancePolicy, lastDayOfNotice, parsePolicyForm, yearlyPremiums } from '../src/insurance/policy.ts';

const binDir = process.env.COBOL_BIN_DIR;
const compiled = Boolean(binDir) && existsSync(join(binDir ?? '', 'insurance_calc'));

const policy = (premium: string, premiumPeriod: string, currency = 'CHF'): InsurancePolicy =>
    parsePolicyForm('x', { insurer: 'A', premium, premiumPeriod, currency });

test('yearly premiums are listed as CHF, EUR, USD', () => {
    const policies = [policy('10', 'QUARTER', 'EUR'), policy('312.05', 'MONTH'), policy('50', 'HALF_YEAR'), parsePolicyForm('x', { insurer: 'B' })];
    assert.deepEqual(yearlyPremiumsWithCobol(policies).totals, [{ currency: 'CHF', amountMinor: 384460n }, { currency: 'EUR', amountMinor: 4000n }]);
    assert.deepEqual(yearlyPremiumsWithCobol([]).totals, []);
});

test('the last day of notice', () => {
    assert.equal(lastDayOfNoticeWithCobol('2028-05-31', 3).cancelBy, '2028-02-29');
    assert.equal(lastDayOfNoticeWithCobol('2027-01-01', 3).cancelBy, '2026-09-30');
});

test('amounts too large for the COBOL fields still add up', () => {
    const result = yearlyPremiumsWithCobol([policy('999999999999.99', 'MONTH'), policy('9999999999999', 'MONTH')]);
    assert.deepEqual(result, { totals: [{ currency: 'CHF', amountMinor: 13199999999998788n }], engine: 'ts-fallback' });
});

test('COBOL and TypeScript agree', { skip: !compiled && 'insurance_calc is not compiled' }, () => {
    for (let day = Date.UTC(2027, 0, 1); day <= Date.UTC(2028, 11, 31); day += 9 * 86_400_000) {
        const end = new Date(day).toISOString().slice(0, 10);
        for (const months of [1, 3, 6, 12]) {
            assert.deepEqual(lastDayOfNoticeWithCobol(end, months), { cancelBy: lastDayOfNotice(end, months), engine: 'gnucobol' }, `${end} ${months}`);
        }
    }
    const policies = [policy('0.05', 'MONTH', 'USD'), policy('1234567.89', 'QUARTER', 'EUR'), policy('0', 'YEAR')];
    assert.deepEqual(yearlyPremiumsWithCobol(policies), { totals: yearlyPremiums(policies), engine: 'gnucobol' });
});
