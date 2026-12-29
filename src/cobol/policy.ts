import { spawnSync } from 'node:child_process';
import type { CoverageItem } from '../insurance/policy.ts';
import { checkItems, type DocumentMatch, matchDocuments, type MatchResult, type PolicyDocument, type PolicyKey } from '../insurance/renewals.ts';
import { type CobolEngine, resolveBinary } from './client.ts';

/** Returns the answer lines, or null when the program is missing or refused the input. */
function runPolicyCheck(lines: readonly string[], expected: number): string[][] | null {
    const bin = expected > 0 ? resolveBinary('policy_check') : null;
    if (!bin) return null;
    const res = spawnSync(bin, [], { input: `${lines.join('\n')}\n`, encoding: 'utf8', timeout: 10_000, maxBuffer: 16 * 1024 * 1024 });
    if (res.error !== undefined || res.status !== 0) return null;
    const answers = res.stdout.split(/\r?\n/).filter(Boolean).map((line) => line.trim().split('|'));
    const [kind, count] = answers.pop() ?? [];
    return kind === 'END' && Number(count) === expected && answers.length === expected ? answers : null;
}

const keyFields = (k: PolicyKey) => [k.number, k.insurer, k.kind, k.endDate];

/** Which stored policy each document renews, bills or repeats. */
export function matchDocumentsWithCobol(
    policies: readonly PolicyKey[],
    docs: readonly PolicyDocument[],
): { matches: DocumentMatch[]; engine: CobolEngine } {
    const answers = runPolicyCheck(
        [
            ...policies.map((p) => ['POLICY', p.no, ...keyFields(p)].join('|')),
            ...docs.map((d) => ['DOC', d.no, d.role, ...keyFields(d)].join('|')),
        ],
        docs.length,
    );
    if (!answers) return { matches: matchDocuments(policies, docs), engine: 'ts-fallback' };
    return {
        matches: answers.map(([result, no, policy]) => ({ no: Number(no), result: result as MatchResult, policy: policy ? Number(policy) : null })),
        engine: 'gnucobol',
    };
}

/** Marks coverage lines whose amounts cannot be right. */
export function checkItemsWithCobol(items: readonly CoverageItem[]): { toCheck: boolean[]; engine: CobolEngine } {
    const answers = runPolicyCheck(
        items.map((item, i) => ['ITEM', i + 1, item.limitMinor ?? '', item.deductibleMinor ?? ''].join('|')),
        items.length,
    );
    if (!answers) return { toCheck: checkItems(items), engine: 'ts-fallback' };
    return { toCheck: answers.map(([result]) => result === 'CHECK'), engine: 'gnucobol' };
}
