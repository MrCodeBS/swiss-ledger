import { moneyIn } from '../dms/classifier.ts';
import type { FixedCost, Interval } from './regular.ts';

const SUBSCRIPTION = /\babo\b|\babonnement|grundgebühr|monatsgebühr|jahresgebühr|mitgliederbeitrag|mitgliedschaft|jahresbeitrag|\bsubscription\b|\bmembership\b/i;
const RENT = /\bmietzins\b|bruttomiete|\bmonatsmiete\b/i;
const NOT_A_COST = /lohn|gehalt|salär|salary|kaution|depot|gutschrift|rabatt|gratis/i;
const PERIODS: Array<[Interval, RegExp]> = [
    ['QUARTER', /pro quartal|vierteljähr|quarterly/i],
    ['MONTH', /pro monat|monatlich|monats(?:gebühr|miete)|\/\s?(?:mt\b|monat)|per month|monthly/i],
    ['YEAR', /pro jahr|jährlich|jahres(?:gebühr|beitrag)|\/\s?jahr|per year|yearly/i],
];

/** A price with its period, such as "Abo Mobile CHF 59.00 pro Monat". Null if there is none or more than one. */
export function costInText(text: string): (FixedCost & { subscription: boolean }) | null {
    const found = new Map<string, FixedCost & { subscription: boolean }>();
    for (const line of text.normalize('NFC').split(/\r?\n/)) {
        const subscription = SUBSCRIPTION.test(line);
        if ((!subscription && !RENT.test(line)) || NOT_A_COST.test(line)) continue;
        const interval = PERIODS.find(([, words]) => words.test(line))?.[0];
        const amounts = moneyIn(line);
        if (!interval || amounts.length !== 1 || amounts[0].amountMinor === 0n) continue;
        const { currency, amountMinor } = amounts[0];
        found.set(`${currency}|${interval}|${amountMinor}`, { currency, interval, amountMinor, subscription });
    }
    return found.size === 1 ? Array.from(found.values())[0] : null;
}
