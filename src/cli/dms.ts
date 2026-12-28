import { ingestAllBankFolders } from '../connectors/camt053-folder.ts';
import {
    formatSearchTotal,
    ingestDmsWithCobol,
    matchDmsTransactionsWithCobol,
    scanInboxDocuments,
    searchDmsWithCobol,
} from '../dms/vault.ts';
import { formatMinor } from '../domain/money.ts';

async function main(): Promise<void> {
    const inboxDir = process.argv[2] ?? process.env.DMS_INBOX_DIR ?? 'fixtures/dms-inbox';
    const importsDir = process.argv[3] ?? process.env.BANK_IMPORTS_DIR ?? 'fixtures/bank-imports';
    const query = process.argv[4] ?? '*';

    const incoming = scanInboxDocuments(inboxDir);
    const ingestRes = ingestDmsWithCobol(incoming);

    console.log(`SINGH GLOBAL // PAPERLESS DMS (${ingestRes.engine})`);
    console.log(
        `Inbox: ${inboxDir} | Ingested=${ingestRes.ingestedCount} | DuplicatesSkipped=${ingestRes.duplicatesSkipped} | LastASN=${ingestRes.lastAsn.toString().padStart(6, '0')}`,
    );
    console.log('');

    const searchRes = searchDmsWithCobol(ingestRes.catalog, query);
    console.log(`Catalog Search (query="${searchRes.query}", matches=${searchRes.matches.length}, total=CHF ${formatSearchTotal(searchRes.totalMinor)})`);
    for (const doc of searchRes.matches) {
        const asnLabel = `ASN-${doc.asn.toString().padStart(6, '0')}`;
        console.log(
            `  ${asnLabel} | ${doc.date} | ${doc.docType.padEnd(8)} | ${doc.correspondent.padEnd(28)} | ${doc.currency} ${formatMinor(doc.amountMinor).padStart(8)} | ${doc.storagePath}`,
        );
    }

    const statements = await ingestAllBankFolders(importsDir);
    const matchRes = matchDmsTransactionsWithCobol(ingestRes.catalog, statements);
    console.log('');
    console.log(`Transaction Auto-Matcher (${matchRes.engine}): linked=${matchRes.links.length}, unmatched=${matchRes.unmatchedDocs.length}`);
    for (const link of matchRes.links) {
        console.log(
            `  ASN-${link.asn.toString().padStart(6, '0')} -> ${link.transaction.bankId.toUpperCase()} ${link.txRef} | ${link.strategy} (conf ${link.confidence})`,
        );
    }
}

await main();
