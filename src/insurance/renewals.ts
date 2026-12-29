import { renewNotes } from './notes.ts';
import type { CoverageItem, InsurancePolicy } from './policy.ts';

/** What identifies a stored policy. Empty text means unknown. */
export interface PolicyKey {
    no: number;
    number: string;
    insurer: string;
    kind: string;
    endDate: string;
}

export interface PolicyDocument extends PolicyKey {
    role: 'POLICY' | 'BILL';
}

export type MatchResult = 'NEW' | 'RENEWAL' | 'SAME' | 'BILL' | 'MAYBE' | 'SWITCH';

export interface DocumentMatch {
    no: number;
    result: MatchResult;
    policy: number | null;
}

/**
 * Finds the stored policy a document belongs to. The policy number decides.
 * Without one, insurer and kind can only hint at a policy. The same kind from
 * another insurer is a change of insurer, if only one policy can be meant.
 */
export function matchDocuments(policies: readonly PolicyKey[], docs: readonly PolicyDocument[]): DocumentMatch[] {
    return docs.map((doc) => {
        const same = policies.find((p) => doc.number !== '' && p.number === doc.number);
        if (!same) {
            const alike = policies.filter(
                (p) =>
                    (doc.number === '' || p.number === '') &&
                    p.insurer === doc.insurer &&
                    (p.kind === doc.kind || (doc.role === 'BILL' && doc.kind === 'OTHER')),
            );
            if (alike.length === 1) return { no: doc.no, result: 'MAYBE', policy: alike[0].no };
            const sameKind = doc.role === 'POLICY' && doc.kind !== 'OTHER' ? policies.filter((p) => p.kind === doc.kind) : [];
            if (sameKind.length === 1 && sameKind[0].insurer !== doc.insurer) return { no: doc.no, result: 'SWITCH', policy: sameKind[0].no };
            return { no: doc.no, result: 'NEW', policy: null };
        }
        let result: MatchResult = 'SAME';
        if (doc.role === 'BILL') result = 'BILL';
        else if (doc.endDate === '' || same.endDate === '') result = 'MAYBE';
        else if (doc.endDate > same.endDate) result = 'RENEWAL';
        return { no: doc.no, result, policy: same.no };
    });
}

/** The stored policy with everything a newer document says. What the document does not say stays. */
export function renewPolicy(stored: InsurancePolicy, read: InsurancePolicy): InsurancePolicy {
    // Amounts in another currency cannot be mixed with the stored ones.
    const old = read.currency === stored.currency ? stored : { ...stored, deductibleMinor: null, premiumMinor: null, premiumPeriod: null };
    const premiumFrom = read.premiumMinor === null ? old : read;
    return {
        id: stored.id,
        docAsn: read.docAsn,
        kind: read.kind === 'OTHER' ? stored.kind : read.kind,
        insurer: stored.insurer,
        person: stored.person ?? read.person,
        policyNumber: read.policyNumber ?? stored.policyNumber,
        coverage: renewNotes(stored.coverage, read.coverage),
        currency: read.currency,
        deductibleMinor: read.deductibleMinor ?? old.deductibleMinor,
        premiumMinor: premiumFrom.premiumMinor,
        premiumPeriod: premiumFrom.premiumPeriod ?? old.premiumPeriod,
        endDate: read.endDate ?? stored.endDate,
        // The old deadline is over once the policy runs longer.
        cancelBy: read.cancelBy ?? (read.endDate === null || read.endDate === stored.endDate ? stored.cancelBy : null),
        items: read.items.length > 0 ? read.items : stored.items,
    };
}

/** True where nothing would ever be paid, so the amounts were probably misread. */
export function checkItems(items: readonly CoverageItem[]): boolean[] {
    return items.map(({ limitMinor, deductibleMinor }) => limitMinor !== null && (limitMinor === 0n || (deductibleMinor !== null && deductibleMinor >= limitMinor)));
}
