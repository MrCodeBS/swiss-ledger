import { isValidIsoDate } from './classifier.ts';
import type { DmsDocument } from './vault.ts';

const RETENTION_YEARS = 10;
const PERMANENT_TYPES = new Set<DmsDocument['docType']>(['CERTIFICATE', 'COMPANY']);

/** The last day to keep a document, 'always', or null when it may be deleted. */
export type KeepUntil = string | 'always' | null;

export type RetentionInput = Pick<DmsDocument, 'asn' | 'date' | 'docType' | 'amountMinor'>;

/**
 * How long each document should be kept. Swiss businesses must keep records for
 * ten years after the end of the year (Art. 958f CO). For private papers this
 * is only advice. Certificates and company papers are always worth keeping.
 */
export function checkRetention(docs: readonly RetentionInput[], today: string): Map<number, KeepUntil> {
    if (!isValidIsoDate(today)) throw new Error(`Invalid date: ${today}`);
    return new Map(
        docs.map((d) => {
            if (!isValidIsoDate(d.date)) throw new Error(`Invalid date in document ${d.asn}: ${d.date}`);
            if (PERMANENT_TYPES.has(d.docType)) return [d.asn, 'always'];
            const keepUntil = `${Number(d.date.slice(0, 4)) + RETENTION_YEARS}-12-31`;
            const free = (d.docType === 'LETTER' && d.amountMinor === 0n) || keepUntil < today;
            return [d.asn, free ? null : keepUntil];
        }),
    );
}
