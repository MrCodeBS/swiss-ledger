import { INSURED } from './notes.ts';
import type { InsurancePolicy, PolicyKind } from './policy.ts';
import { kindIn } from './policy-reader.ts';

const COMMON_KINDS = ['HEALTH', 'ACCIDENT', 'LIABILITY', 'HOUSEHOLD', 'VEHICLE', 'LEGAL', 'TRAVEL'] as const satisfies readonly PolicyKind[];

export interface OverviewEntry {
    kind: PolicyKind;
    /** NOT_FOUND only says that no saved policy shows it. */
    status: 'FOUND' | 'ENDED' | 'NOT_FOUND';
    insurers: string[];
    /** Several current policies show it, so it may be paid for twice. */
    insuredTwice: boolean;
}

export interface Overlap {
    policyId: string;
    kinds: PolicyKind[];
    /** Both policies are of the same kind. Otherwise only a part of them overlaps. */
    sameKind: boolean;
}

function kindsOf(policy: InsurancePolicy): Set<PolicyKind> {
    const kinds = new Set<PolicyKind>([policy.kind]);
    // The liability or legal cover of a car policy only applies to the car.
    if (policy.kind === 'VEHICLE') return kinds;
    for (const item of policy.items) {
        const kind = item.covered ? kindIn(item.name) : null;
        if (kind) kinds.add(kind);
    }
    return kinds;
}

const hasEnded = (policy: InsurancePolicy, today: string) => policy.endDate !== null && policy.endDate < today;

/** The person a policy is for, if its notes say so. */
export function insuredPerson(policy: InsurancePolicy): string | null {
    const note = policy.coverage?.split('\n').find((l) => l.startsWith(INSURED));
    return note?.slice(INSURED.length).trim() || null;
}

/** Everyone in a family needs their own policy. One document can hold all of them. */
function forDifferentPeople(a: InsurancePolicy, b: InsurancePolicy): boolean {
    const [personA, personB] = [insuredPerson(a), insuredPerson(b)];
    if (personA && personB) return personA.toLowerCase() !== personB.toLowerCase();
    return a.docAsn !== null && a.docAsn === b.docAsn;
}

/** Other current policies that cover the same. It can be right, for example for two cars. */
export function findOverlaps(policy: InsurancePolicy, policies: readonly InsurancePolicy[], today: string): Overlap[] {
    const own = kindsOf(policy);
    own.delete('OTHER');
    return policies.flatMap((other) => {
        if (other.id === policy.id || hasEnded(other, today) || forDifferentPeople(policy, other)) return [];
        const kinds = Array.from(kindsOf(other)).filter((kind) => own.has(kind));
        return kinds.length > 0 ? [{ policyId: other.id, kinds, sameKind: other.kind === policy.kind }] : [];
    });
}

/** Which common kinds of insurance the saved policies show. */
export function insuranceOverview(policies: readonly InsurancePolicy[], today: string): OverviewEntry[] {
    const known = policies.map((policy) => ({ policy, kinds: kindsOf(policy), ended: hasEnded(policy, today) }));
    return COMMON_KINDS.map((kind) => {
        const matching = known.filter((k) => k.kinds.has(kind));
        const current = matching.filter((k) => !k.ended);
        const shown = current.length > 0 ? current : matching;
        return {
            kind,
            status: current.length > 0 ? 'FOUND' : matching.length > 0 ? 'ENDED' : 'NOT_FOUND',
            insurers: Array.from(new Set(shown.map((k) => k.policy.insurer))),
            insuredTwice: current.some((a, i) => current.slice(i + 1).some((b) => !forDifferentPeople(a.policy, b.policy))),
        };
    });
}
