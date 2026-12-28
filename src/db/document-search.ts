import type { DmsDocument, GuessedField } from '../dms/vault.ts';
import { formatMinor } from '../domain/money.ts';
import type { DocumentSearchOptions, DocumentSearchResult } from './repository.ts';

const MAX_TEXT_CHARS = 500_000;
const MAX_TERMS = 20;
const SNIPPET_CHARS = 160;

/** The guessed column holds a list such as "sender,date". */
export function parseGuessed(value: string | null | undefined): GuessedField[] | null {
    return value == null ? null : (value.split(',').filter(Boolean) as GuessedField[]);
}

/** PostgreSQL cannot store NUL characters, which damaged PDFs can contain. */
export function toStoredText(text: string): string {
    return text.replaceAll('\0', '').slice(0, MAX_TEXT_CHARS).trim();
}

/**
 * Makes "Zürich", "Zuerich" and "ZURICH" equal, and "1'234.50" equal to
 * "1234.50". Words split at the end of a line are joined.
 */
export function foldForSearch(text: string): string {
    return text
        .replace(/(\p{L})-[^\S\n]*\r?\n\s*(?=\p{Ll})/gu, '$1')
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[\u0300-\u036f'’]/g, '')
        .replaceAll('ß', 'ss')
        .replace(/([aou])e/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Every word must be found, in any order. Words in "quotes" must follow each other. */
export function parseSearchTerms(query: string): string[] {
    if (query.trim() === '*') return [];
    const terms = Array.from(query.matchAll(/"([^"]+)"|[^\s"]+/g), (m) => foldForSearch(m[1] ?? m[0]));
    return Array.from(new Set(terms.filter(Boolean))).slice(0, MAX_TERMS);
}

/** Filters and sorts. textHits holds, for each term, the documents whose text contains it. */
export function filterDocuments(
    all: readonly DmsDocument[],
    terms: readonly string[],
    textHits: ReadonlyMap<string, ReadonlySet<number>>,
    options: DocumentSearchOptions,
): Omit<DocumentSearchResult, 'snippets'> {
    const category = (options.category ?? '').trim().toUpperCase();
    const documents = all.filter((doc) => {
        if (category && category !== 'ALL' && doc.docType !== category) return false;
        if (options.onlyGuessed && !doc.guessed?.length) return false;
        if (terms.length === 0) return true;
        const details = foldForSearch(
            [
                doc.correspondent, doc.docType, doc.tags.join(' '), doc.qrrReference, doc.iban, doc.date,
                doc.date.replaceAll('-', ''), formatMinor(doc.amountMinor), doc.excerpt,
            ].join(' '),
        );
        return terms.every((term) => details.includes(term) || textHits.get(term)?.has(doc.asn));
    });

    const sort = options.sort ?? 'newest';
    documents.sort((a, b) => {
        if (sort === 'sender') return a.correspondent.localeCompare(b.correspondent);
        if (sort === 'category') return a.docType.localeCompare(b.docType) || b.date.localeCompare(a.date);
        if (sort === 'amount') return b.amountMinor > a.amountMinor ? 1 : b.amountMinor < a.amountMinor ? -1 : 0;
        return b.date.localeCompare(a.date) || b.asn - a.asn;
    });

    let totalMinor = 0n;
    for (const doc of documents) totalMinor += doc.amountMinor;
    return { documents, totalMinor };
}

/** The first line that contains one of the terms, shortened around it. */
export function findSnippet(text: string, terms: readonly string[]): string | null {
    for (const raw of text.split('\n')) {
        const line = raw.replace(/\s+/g, ' ').trim();
        const folded = foldForSearch(line);
        const at = terms.map((t) => folded.indexOf(t)).find((i) => i >= 0);
        if (at === undefined) continue;
        if (line.length <= SNIPPET_CHARS) return line;
        // Folding shortens the text a little, so this position is approximate.
        const middle = Math.round((at / folded.length) * line.length);
        const start = Math.max(0, Math.min(middle - SNIPPET_CHARS / 2, line.length - SNIPPET_CHARS));
        const end = start + SNIPPET_CHARS;
        return `${start > 0 ? '…' : ''}${line.slice(start, end).trim()}${end < line.length ? '…' : ''}`;
    }
    return null;
}
