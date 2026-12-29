import { sameHealthParts } from './health-parts.ts';
import { INSURED_NOTE, type InsurancePolicy, type PolicyKind } from './policy.ts';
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

/** The person a policy is for. Older versions kept the name in the notes. */
export function insuredPerson(policy: InsurancePolicy): string | null {
    const note = policy.coverage?.split('\n').find((l) => l.startsWith(INSURED_NOTE));
    return policy.person ?? (note?.slice(INSURED_NOTE.length).trim() || null);
}

/** Insurers write "Hans Muster", "MUSTER Hans" or "Herr Hans Muster". */
function personKey(name: string): string {
    const words = name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/^(?:herrn?|frau|mrs?\.?)\s+/, '');
    return words.split(/[\s,]+/).filter(Boolean).sort().join(' ');
}

export interface PersonGroup {
    /** Null for the policies without a name. */
    person: string | null;
    policies: InsurancePolicy[];
}

export function groupByPerson(policies: readonly InsurancePolicy[]): PersonGroup[] {
    const groups = new Map<string, PersonGroup>();
    for (const policy of policies) {
        const person = insuredPerson(policy);
        const key = person ? personKey(person) : '';
        const group = groups.get(key) ?? { person, policies: [] };
        group.policies.push(policy);
        groups.set(key, group);
    }
    return [...groups.values()].sort((a, b) => (a.person === null ? 1 : b.person === null ? -1 : a.person.localeCompare(b.person, 'de')));
}

/** Everyone in a family needs their own policy. One document can hold all of them. */
function forDifferentPeople(a: InsurancePolicy, b: InsurancePolicy): boolean {
    const [personA, personB] = [insuredPerson(a), insuredPerson(b)];
    if (personA && personB) return personKey(personA) !== personKey(personB);
    return a.docAsn !== null && a.docAsn === b.docAsn;
}

/** Two policies that belong next to each other: for two people, or basic and supplementary insurance. */
export function completeEachOther(a: InsurancePolicy, b: InsurancePolicy): boolean {
    return forDifferentPeople(a, b) || (a.kind === 'HEALTH' && b.kind === 'HEALTH' && !sameHealthParts(a, b));
}

/** Other current policies that cover the same. It can be right, for example for two cars. */
export function findOverlaps(policy: InsurancePolicy, policies: readonly InsurancePolicy[], today: string): Overlap[] {
    const own = kindsOf(policy);
    own.delete('OTHER');
    return policies.flatMap((other) => {
        if (other.id === policy.id || hasEnded(other, today) || completeEachOther(policy, other)) return [];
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
            insuredTwice: current.some((a, i) => current.slice(i + 1).some((b) => !completeEachOther(a.policy, b.policy))),
        };
    });
}
