import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCamt053Xml } from './camt053-parser.ts';
import type { BankConnector, BankId, ParsedStatement } from '../domain/types.ts';

export const SUPPORTED_SWISS_BANKS: readonly BankId[] = [
    'zkb',
    'ubs',
    'postfinance',
    'raiffeisen',
    'valiant',
];

export class Camt053FolderConnector implements BankConnector {
    readonly bankId: BankId;
    readonly connectorType = 'camt053_folder' as const;
    private readonly folderPath: string;
    private readonly seenHashes: Set<string>;

    constructor(bankId: BankId, rootImportsDir: string, seenHashes: Set<string> = new Set()) {
        this.bankId = bankId;
        this.folderPath = join(rootImportsDir, bankId);
        this.seenHashes = seenHashes;
    }

    async ingest(): Promise<ParsedStatement[]> {
        if (!existsSync(this.folderPath)) {
            return [];
        }

        const files = readdirSync(this.folderPath)
            .filter((name) => name.toLowerCase().endsWith('.xml'))
            .sort();

        const statements: ParsedStatement[] = [];
        for (const filename of files) {
            const fullPath = join(this.folderPath, filename);
            const xml = readFileSync(fullPath, 'utf8');
            const parsed = parseCamt053Xml(xml, this.bankId, fullPath);

            if (this.seenHashes.has(parsed.fileSha256)) {
                continue;
            }
            this.seenHashes.add(parsed.fileSha256);
            statements.push(parsed);
        }

        return statements;
    }
}

export async function ingestAllBankFolders(
    rootImportsDir: string,
    seenHashes: Set<string> = new Set(),
): Promise<ParsedStatement[]> {
    const all: ParsedStatement[] = [];
    for (const bankId of SUPPORTED_SWISS_BANKS) {
        const connector = new Camt053FolderConnector(bankId, rootImportsDir, seenHashes);
        const batch = await connector.ingest();
        all.push(...batch);
    }
    return all;
}
