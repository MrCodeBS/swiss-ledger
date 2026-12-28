import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { rollupStatementWithCobol, verifyQrrWithCobol } from '../cobol/client.ts';
import { ingestAllBankFolders } from '../connectors/camt053-folder.ts';
import { parseBankEmailAlert } from '../connectors/imap-alert-parser.ts';
import { reconcilePendingWithBooked } from '../connectors/reconciler.ts';
import { formatMinor } from '../domain/money.ts';
import type { EmailAlertResult, NormalizedTransaction } from '../domain/types.ts';

function readEmailAlerts(emailsDir: string | undefined): EmailAlertResult[] {
    if (!emailsDir || !existsSync(emailsDir)) {
        return [];
    }

    const files = readdirSync(emailsDir)
        .filter((f) => f.toLowerCase().endsWith('.eml'))
        .sort();

    return files.map((file) => {
        const fullPath = join(emailsDir, file);
        return parseBankEmailAlert(readFileSync(fullPath, 'utf8'), fullPath);
    });
}

async function main(): Promise<void> {
    const importsDir = process.argv[2] ?? process.env.BANK_IMPORTS_DIR ?? 'fixtures/bank-imports';
    const emailsDir = process.argv[3];

    const statements = await ingestAllBankFolders(importsDir);
    const alerts = readEmailAlerts(emailsDir);

    const bookedTxs: NormalizedTransaction[] = [];
    const pendingTxs: NormalizedTransaction[] = [];
    const statementReadyBanks: Array<{ bankId: string; subject: string; receivedDate: string }> = [];

    for (const alert of alerts) {
        if (alert.kind === 'detailed_alert') {
            pendingTxs.push(alert.transaction);
        } else if (alert.kind === 'statement_ready') {
            statementReadyBanks.push({
                bankId: alert.bankId,
                subject: alert.subject,
                receivedDate: alert.receivedDate,
            });
        }
    }

    console.log(`Ingested ${statements.length} CAMT.053 statement(s) from ${importsDir}`);
    console.log('');

    for (const stmt of statements) {
        const rollup = rollupStatementWithCobol(stmt);
        const openStr = stmt.openingBalance ? formatMinor(stmt.openingBalance.signedMinor) : 'n/a';
        const closeStr = stmt.closingBalance ? formatMinor(stmt.closingBalance.signedMinor) : 'n/a';
        const status = rollup.balanced ? 'BALANCED' : `MISMATCH (diff ${formatMinor(rollup.diffMinor)})`;

        console.log(
            `[${stmt.bankId.toUpperCase()}] ${stmt.accountIban} | ${stmt.currency} | open=${openStr} close=${closeStr} | txs=${stmt.transactions.length} | ${status} (${rollup.engine})`,
        );

        for (const tx of stmt.transactions) {
            bookedTxs.push(tx);
            if (tx.qrReference && tx.qrReferenceType === 'QRR') {
                const qrrCheck = verifyQrrWithCobol(tx.qrReference);
                console.log(
                    `  - ${tx.bookingDate} ${tx.creditDebit} ${tx.currency} ${formatMinor(tx.amountMinor)} | ${tx.counterpartyName ?? '-'} | QRR ${tx.qrReference} (${qrrCheck.valid ? 'VALID' : 'INVALID'}, ${qrrCheck.engine})`,
                );
            } else {
                console.log(
                    `  - ${tx.bookingDate} ${tx.creditDebit} ${tx.currency} ${formatMinor(tx.amountMinor)} | ${tx.counterpartyName ?? '-'}`,
                );
            }
        }
    }

    if (alerts.length > 0) {
        const report = reconcilePendingWithBooked(pendingTxs, bookedTxs);
        console.log('');
        console.log(`IMAP Alerts processed: ${alerts.length}`);
        console.log(`  Reconciled PENDING -> BOOKED : ${report.matched.length}`);
        console.log(`  Remaining PENDING            : ${report.remainingPending.length}`);
        console.log(`  New unalerted BOOKED         : ${report.unalertedBooked.length}`);

        for (const pair of report.matched) {
            console.log(
                `  Matched [${pair.pending.bankId.toUpperCase()}] ${pair.pending.currency} ${formatMinor(pair.pending.amountMinor)} on ${pair.booked.bookingDate} -> ${pair.booked.acctSvcrRef}`,
            );
        }

        for (const flag of statementReadyBanks) {
            console.log(
                `  Statement ready flag [${flag.bankId.toUpperCase()}] (${flag.receivedDate}): ${flag.subject}`,
            );
        }
    }
}

await main();
