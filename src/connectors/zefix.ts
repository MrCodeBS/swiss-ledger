import { toCorpus, toCorpusWords } from '../dms/classification-rules.ts';
import { normalizeSwissUid, validateSwissUidMod11 } from '../domain/swiss-validators.ts';

/** Finds a company by UID. Returns null when it is not registered; throws when the register cannot be reached. */
export interface CompanyRegister {
    findNames(uid: string): Promise<string[] | null>;
}

const ENDPOINT = 'https://lindas.admin.ch/query';
const TIMEOUT_MS = 5_000;

interface SparqlResult {
    results?: { bindings?: Array<Record<string, { value?: unknown } | undefined>> };
}

/**
 * Swiss commercial register (Zefix), read from the federal open data service.
 * It needs no account, unlike the Zefix REST API. Only the UID is sent.
 */
export class ZefixRegister implements CompanyRegister {
    private readonly fetchFn: typeof fetch;

    constructor(fetchFn: typeof fetch = fetch) {
        this.fetchFn = fetchFn;
    }

    async findNames(rawUid: string): Promise<string[] | null> {
        const uid = normalizeSwissUid(rawUid);
        // Also keeps text from an invoice out of the query.
        if (!validateSwissUidMod11(uid)) {
            throw new Error('Invalid UID');
        }
        const query = `PREFIX schema: <http://schema.org/>
SELECT DISTINCT ?name WHERE { GRAPH <https://lindas.admin.ch/foj/zefix> {
  ?id schema:value "${uid}" . ?company schema:identifier ?id .
  { ?company schema:legalName ?name } UNION { ?company schema:name ?name }
} } LIMIT 50`;

        const res = await this.fetchFn(ENDPOINT, {
            method: 'POST',
            headers: {
                Accept: 'application/sparql-results+json',
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({ query }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) {
            throw new Error(`Zefix data service answered ${res.status}`);
        }
        const bindings = ((await res.json()) as SparqlResult).results?.bindings;
        if (!Array.isArray(bindings)) {
            throw new Error('Unexpected answer from the Zefix data service');
        }
        const names = bindings.map((b) => b.name?.value).filter((v): v is string => typeof v === 'string' && v !== '');
        return names.length > 0 ? names : null;
    }
}

const LEGAL_FORMS = new Set(['AG', 'SA', 'GMBH', 'SARL', 'SAGL', 'LTD', 'LLC', 'KLG', 'KMG']);

/** True when one of the registered names appears in the text, ignoring case, umlauts and legal form. */
export function mentionsCompany(text: string, names: readonly string[]): boolean {
    const corpus = toCorpus(toCorpusWords(text));
    return names.some((name) => {
        const words = toCorpusWords(name).filter((w) => !LEGAL_FORMS.has(w));
        return words.length > 0 && corpus.includes(toCorpus(words));
    });
}
