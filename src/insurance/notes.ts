import { lastWorkdayOfNoticeWithCobol } from '../cobol/insurance.ts';
import { findDate } from '../dms/classifier.ts';
import { formatSwissMinor } from '../domain/money.ts';

const START = /(?:gültig ab|versicherungsbeginn|vertragsbeginn|valid from)\s*:?\s*(\S.*)$/i;
const DOCTOR = /^(?:Hausarzt|Hausärztin|Hausarztpraxis)\s*:\s*(\S.{2,100})$/;
const PART_TOTAL = /^total\b.*prämie\s+(KVG|VVG)\s+(\d[\d'’]*)\.(\d{2})$/i;
const BASIC = /\(KVG\)|nach KVG\b|^KVG\s|obligatorische krankenpflege/i;
const SUPPLEMENTARY = /^VVG\s|\(VVG\)\s+\d|versicherungen nach .*VVG|prämie VVG/i;
const RENEWS = /verlängert sich[^.]{0,80}stillschweigend|stillschweigende[^.]{0,20}verlängerung|renews? automatically/i;

/** Begins the note that says who a policy is for. It stays when the policy is renewed. */
export const INSURED = 'Insured: ';

/** How the notes below begin, to tell them from what somebody typed. */
const FROM_DOCUMENT = /^(?:Valid from \d|Basic \(KVG\)|Supplementary \(VVG\)|Family doctor: |Renews by itself |.{2,100}: \d{1,3} % |.{2,60}\((?:KVG|VVG)\): )/;

/** What the premium of a health insurance is made of, if both parts add up to it. */
function premiumParts(lines: readonly string[], currency: string, premiumMinor: bigint | null): string | null {
    const parts: Record<string, bigint> = { KVG: 0n, VVG: 0n };
    for (const line of lines) {
        const m = PART_TOTAL.exec(line);
        if (m) parts[m[1].toUpperCase()] += BigInt(m[2].replace(/\D/g, '') + m[3]);
    }
    const { KVG, VVG } = parts;
    if (KVG === 0n || VVG === 0n || KVG + VVG !== premiumMinor) return null;
    return `Basic (KVG) ${currency} ${formatSwissMinor(KVG)}, supplementary (VVG) ${currency} ${formatSwissMinor(VVG)}`;
}

export interface HealthDeadlines {
    basic: string | null;
    supplementary: string | null;
}

/**
 * Basic insurance ends with the year if the letter arrives by the last working
 * day of November. The law sets no date for supplementary insurance. Three
 * months are usual, the conditions of the insurer decide.
 */
export function healthDeadlines(lines: readonly string[], endDate: string | null): HealthDeadlines {
    const start = findDate(lines.map((l) => START.exec(l)?.[1]).find(Boolean) ?? '');
    const year = (endDate ?? start)?.slice(0, 4);
    const has = (words: RegExp) => lines.some((l) => words.test(l));
    return {
        basic: year && has(BASIC) ? lastWorkdayOfNoticeWithCobol(`${year}-12-31`, 1).cancelBy : null,
        supplementary: year && has(SUPPLEMENTARY) ? lastWorkdayOfNoticeWithCobol(endDate ?? `${year}-12-31`, 3).cancelBy : null,
    };
}

/** Details of a policy that have no field of their own. */
export function readNotes(lines: readonly string[], shares: readonly string[], currency: string, premiumMinor: bigint | null, deadlines: HealthDeadlines | null): string[] {
    const found = (label: RegExp) => lines.map((l) => label.exec(l)?.[1]).find(Boolean);
    const start = findDate(found(START) ?? '');
    const doctor = found(DOCTOR);
    return [
        start && `Valid from ${start}`,
        deadlines?.basic && `Basic (KVG): cancellation must arrive by ${deadlines.basic}`,
        deadlines?.supplementary && `Supplementary (VVG): cancellation must arrive by ${deadlines.supplementary} (usual 3 months, check the AVB)`,
        premiumParts(lines, currency, premiumMinor),
        doctor && `Family doctor: ${doctor.replace(/\s+/g, ' ')}`,
        ...shares,
        RENEWS.test(lines.join(' ')) && 'Renews by itself unless cancelled',
    ].filter((note): note is string => Boolean(note));
}

/** The notes of a newer document, after what somebody typed. */
export function renewNotes(stored: string | null, read: string | null): string | null {
    if (stored === null || read === null) return read ?? stored;
    const fresh = read.split('\n');
    const own = stored.split('\n').filter((l) => !FROM_DOCUMENT.test(l) && !fresh.includes(l));
    return [...own, ...fresh].join('\n').slice(0, 500);
}
