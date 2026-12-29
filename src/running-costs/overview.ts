import { regularCostsWithCobol, totalCostsWithCobol } from '../cobol/running-costs.ts';
import type { DmsDocument } from '../dms/vault.ts';
import type { Currency, NormalizedTransaction } from '../domain/types.ts';
import type { InsurancePolicy } from '../insurance/policy.ts';
import { type SpendingCategory, spendingCategory } from '../spending/categories.ts';
import { ownTransfers } from '../spending/months.ts';
import { cardCharges } from './card-statement.ts';
import { costInText } from './document-costs.ts';
import { type CostTotal, type Interval, yearlyAmount } from './regular.ts';

export interface CostDocument extends DmsDocument {
    text: string;
}

export interface RunningCost {
    name: string;
    /** Something you can cancel, unlike rent or taxes. */
    subscription: boolean;
    source: 'BANK' | 'CARD' | 'BILLS' | 'POLICY' | 'DOCUMENT';
    /** A price that only stands in the text of a document is not part of the total. */
    counted: boolean;
    currency: Currency;
    interval: Interval;
    amountMinor: bigint;
    yearlyMinor: bigint;
    varies: boolean;
    lastDate: string | null;
    asn: number | null;
}

interface Payment {
    name: string;
    category: SpendingCategory;
    currency: Currency;
    date: string;
    amountMinor: bigint;
    asn: number | null;
}

/** Shopping is a habit, and a card bill or cash is spent on something else. */
const NOT_A_RUNNING_COST = new Set<SpendingCategory>(['GROCERIES', 'EATING_OUT', 'CARD', 'CASH']);
const SUBSCRIPTIONS =
    /\babo\b|abonnement|swisscom|sunrise|\bsalt\b|\bwingo\b|\byallo\b|telecom|telekom|mobile|internet|apple|google|microsoft|adobe|openai|chatgpt|anthropic|youtube|dropbox|verlag|zeitung|fitness|\bgym\b|halbtax|mitglied|verein/i;
const BILL_TYPES = new Set(['INVOICE', 'UTILITIES', 'INSURANCE']);
const PRICE_TYPES = new Set(['INVOICE', 'UTILITIES', 'CONTRACT', 'LETTER']);
const MAX_PRICE_AGE_DAYS = 400;

const LEGAL_FORM = /^(?:ag|sa|gmbh|sàrl|ltd|inc|llc|bv|genossenschaft)$/;
const words = (name: string) => name.normalize('NFC').toLowerCase().split(/[^\p{L}\d]+/u).filter((w) => w && !/\d/.test(w) && !LEGAL_FORM.test(w));

/** "CSS Versicherung" and "CSS Kranken-Versicherung AG" are the same. */
function sameName(a: string, b: string): boolean {
    const [short, long] = [words(a), words(b)].sort((x, y) => x.length - y.length);
    return short.length > 0 && short.every((w) => long.includes(w));
}

const sameInsurer = (a: string, b: string) => sameName(a, b) || (words(a).length > 0 && words(a)[0] === words(b)[0]);

const isSubscription = (name: string, category: SpendingCategory) => category === 'LEISURE' || category === 'SHOPPING' || SUBSCRIPTIONS.test(name);

/**
 * Looks for the same amount first, because one company can charge for two
 * subscriptions. What is left can still be regular with changing amounts.
 */
function findRegular(payments: readonly Payment[], asOf: string, source: 'BANK' | 'CARD' | 'BILLS'): RunningCost[] {
    const found: RunningCost[] = [];
    let left = [...payments].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    for (const amountOf of [(p: Payment) => String(p.amountMinor), () => '']) {
        const groups = new Map<string, Payment[]>();
        for (const p of left) {
            const receiver = words(p.name).join(' ');
            const key = `${p.currency}|${receiver}|${amountOf(p)}`;
            if (receiver) groups.set(key, [...(groups.get(key) ?? []), p]);
        }
        const series = Array.from(groups.values());
        const { costs } = regularCostsWithCobol(series, asOf);
        const used = new Set<Payment>();
        costs.forEach((cost, i) => {
            if (!cost) return;
            for (const p of series[i]) used.add(p);
            const last = series[i][series[i].length - 1];
            found.push({ ...cost, name: last.name, subscription: isSubscription(last.name, last.category), source, counted: true, currency: last.currency, lastDate: last.date, asn: last.asn });
        });
        left = left.filter((p) => !used.has(p));
    }
    return found;
}

/** What the card statements list. The same statement can be there as a PDF and as a scan. */
function cardPayments(documents: readonly CostDocument[]): Payment[] {
    const payments = new Map<string, Payment>();
    for (const { asn, text } of documents) {
        for (const charge of cardCharges(text)) {
            const key = `${charge.date}|${charge.name}|${charge.currency}|${charge.amountMinor}`;
            if (!payments.has(key)) payments.set(key, { ...charge, category: spendingCategory(charge.name, null), asn });
        }
    }
    return Array.from(payments.values());
}

export interface RunningCostSources {
    transactions: readonly NormalizedTransaction[];
    ownIbans: readonly string[];
    policies: readonly InsurancePolicy[];
    documents: readonly CostDocument[];
    today: string;
}

/** Subscriptions and other costs that come back, each listed once, the largest first. */
export function runningCosts({ transactions, ownIbans, policies, documents, today }: RunningCostSources): { items: RunningCost[]; totals: CostTotal[] } {
    const booked = transactions.filter((tx) => tx.bookingStatus === 'BOOKED');
    const transfers = ownTransfers(transactions, ownIbans);
    const paid = booked
        .filter((tx) => tx.creditDebit === 'DBIT' && !transfers.has(tx))
        .map((tx) => ({
            name: tx.counterpartyName ?? tx.remittanceInfo ?? '',
            category: spendingCategory(tx.counterpartyName, tx.remittanceInfo),
            currency: tx.currency, date: tx.bookingDate, amountMinor: tx.amountMinor, asn: null,
        }))
        .filter((p) => !NOT_A_RUNNING_COST.has(p.category));
    // A statement from March says nothing about April, so it is judged by its own last day.
    const lastBooking = booked.reduce((latest, tx) => (tx.bookingDate > latest ? tx.bookingDate : latest), '');
    const items = lastBooking ? findRegular(paid, lastBooking, 'BANK') : [];

    const charges = cardPayments(documents);
    const lastCharge = charges.reduce((latest, c) => (c.date > latest ? c.date : latest), '');
    if (lastCharge) items.push(...findRegular(charges.filter((c) => !NOT_A_RUNNING_COST.has(c.category)), lastCharge, 'CARD'));

    const insurers = items.filter((i) => spendingCategory(i.name, null) === 'INSURANCE');
    for (const p of policies) {
        if (p.premiumMinor === null || p.premiumPeriod === null || (p.endDate !== null && p.endDate < today)) continue;
        if (insurers.some((i) => sameInsurer(i.name, p.insurer))) continue;
        const cost = { interval: p.premiumPeriod, amountMinor: p.premiumMinor };
        items.push({ ...cost, name: p.insurer, subscription: false, source: 'POLICY', counted: true, currency: p.currency, yearlyMinor: yearlyAmount(cost), varies: false, lastDate: null, asn: p.docAsn });
    }

    const isNew = (name: string, listed: readonly RunningCost[]) => !listed.some((i) => sameName(i.name, name));
    const bills = documents
        .filter((d) => BILL_TYPES.has(d.docType) && d.amountMinor > 0n && !d.guessed?.includes('date'))
        .map((d) => ({ name: d.correspondent, category: spendingCategory(d.correspondent, null), currency: d.currency, date: d.date, amountMinor: d.amountMinor, asn: d.asn }))
        .filter((b) => !NOT_A_RUNNING_COST.has(b.category));
    items.push(...findRegular(bills, today, 'BILLS').filter((i) => isNew(i.name, items)));

    for (const d of [...documents].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.asn - a.asn))) {
        const age = (Date.parse(today) - Date.parse(d.date)) / 86_400_000;
        if (!PRICE_TYPES.has(d.docType) || (d.docType !== 'CONTRACT' && age > MAX_PRICE_AGE_DAYS) || !isNew(d.correspondent, items.filter((i) => i.source !== 'POLICY'))) continue;
        const cost = costInText(d.text);
        if (cost) items.push({ ...cost, name: d.correspondent, source: 'DOCUMENT', counted: false, yearlyMinor: yearlyAmount(cost), varies: false, lastDate: null, asn: d.asn });
    }

    items.sort((a, b) => (a.yearlyMinor < b.yearlyMinor ? 1 : a.yearlyMinor > b.yearlyMinor ? -1 : a.name < b.name ? -1 : 1));
    return { items, totals: totalCostsWithCobol(items.filter((i) => i.counted)).totals };
}
