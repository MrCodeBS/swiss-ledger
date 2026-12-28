import { createHash } from 'node:crypto';
import { parseDecimalToMinor } from '../domain/money.ts';
import { validateQrrReference } from '../domain/qr-mod10.ts';
import type {
    BankBalance,
    BankId,
    CreditDebit,
    Currency,
    NormalizedTransaction,
    ParsedStatement,
} from '../domain/types.ts';

function stripXmlNoise(xml: string): string {
    return xml
        .replace(/<\?xml[^>]*\?>/gi, '')
        .replace(/<!--[\s\S]*?-->/g, '');
}

function decodeXmlEntities(text: string): string {
    return text
        .replaceAll('&amp;', '&')
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
        .replaceAll('&quot;', '"')
        .replaceAll('&apos;', "'")
        .trim();
}

// Namespace-agnostic extraction covers both camt.053.001.04 and camt.053.001.08.
function findAllBlocks(xml: string, localTagName: string): string[] {
    const re = new RegExp(
        `<(?:[A-Za-z0-9_-]+:)?${localTagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_-]+:)?${localTagName}>`,
        'g',
    );
    const out: string[] = [];
    for (const match of xml.matchAll(re)) {
        out.push(match[0]);
    }
    return out;
}

function findFirstInner(xml: string, localTagName: string): string | null {
    const re = new RegExp(
        `<(?:[A-Za-z0-9_-]+:)?${localTagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_-]+:)?${localTagName}>`,
    );
    const match = re.exec(xml);
    return match ? match[1] : null;
}

function findFirstText(xml: string, localTagName: string): string | null {
    const inner = findFirstInner(xml, localTagName);
    if (inner === null) {
        return null;
    }
    const cleaned = decodeXmlEntities(inner.replace(/<[^>]+>/g, ''));
    return cleaned.length > 0 ? cleaned : null;
}

function extractCurrencyAttr(xml: string, localTagName: string): Currency | null {
    const re = new RegExp(`<(?:[A-Za-z0-9_-]+:)?${localTagName}[^>]*Ccy=["']([A-Z]{3})["'][^>]*>`);
    const match = re.exec(xml);
    if (!match) {
        return null;
    }
    const ccy = match[1];
    if (ccy === 'CHF' || ccy === 'EUR' || ccy === 'USD') {
        return ccy;
    }
    throw new Error(`Unsupported currency in CAMT.053: ${ccy}`);
}

function normalizeCurrency(ccy: string | null, fallback: Currency = 'CHF'): Currency {
    if (!ccy) {
        return fallback;
    }
    if (ccy === 'CHF' || ccy === 'EUR' || ccy === 'USD') {
        return ccy;
    }
    throw new Error(`Unsupported currency: ${ccy}`);
}

function parseBalanceBlock(balXml: string, defaultCurrency: Currency): BankBalance | null {
    const tpBlock = findFirstInner(balXml, 'Tp');
    const kindRaw = tpBlock ? (findFirstText(tpBlock, 'Cd') ?? findFirstText(tpBlock, 'Prtry')) : null;
    if (kindRaw !== 'OPBD' && kindRaw !== 'PRCD' && kindRaw !== 'CLBD' && kindRaw !== 'ITBD') {
        return null;
    }

    const amtText = findFirstText(balXml, 'Amt');
    const ccy = extractCurrencyAttr(balXml, 'Amt') ?? defaultCurrency;
    const cdtDbt = findFirstText(balXml, 'CdtDbtInd');
    if (!amtText || (cdtDbt !== 'CRDT' && cdtDbt !== 'DBIT')) {
        return null;
    }

    const dtMatch = /<(?:[A-Za-z0-9_-]+:)?(?:DtTm|Dt)>\s*(\d{4}-\d{2}-\d{2})/.exec(balXml);
    const date = dtMatch ? dtMatch[1] : '';

    const rawMinor = parseDecimalToMinor(amtText);
    const signedMinor = cdtDbt === 'DBIT' ? -rawMinor : rawMinor;

    return {
        kind: kindRaw,
        creditDebit: cdtDbt,
        currency: ccy,
        signedMinor,
        date,
    };
}

function extractCounterparty(ntryXml: string, creditDebit: CreditDebit): { name: string | null; iban: string | null } {
    const rltdPties = findFirstInner(ntryXml, 'RltdPties');
    if (!rltdPties) {
        return { name: null, iban: null };
    }

    // For incoming funds (CRDT), the counterparty is the debtor; for outgoing (DBIT), the creditor.
    const primaryPartyTag = creditDebit === 'CRDT' ? 'Dbtr' : 'Cdtr';
    const primaryAcctTag = creditDebit === 'CRDT' ? 'DbtrAcct' : 'CdtrAcct';

    const partyBlock = findFirstInner(rltdPties, primaryPartyTag);
    const acctBlock = findFirstInner(rltdPties, primaryAcctTag);

    const name = partyBlock ? findFirstText(partyBlock, 'Nm') : null;
    const iban = acctBlock ? findFirstText(acctBlock, 'IBAN') : null;

    return { name, iban };
}

function extractRemittanceAndQr(ntryXml: string): {
    qrReference: string | null;
    qrReferenceType: 'QRR' | 'SCOR' | null;
    qrReferenceValid: boolean | null;
    remittanceInfo: string | null;
} {
    const rmtInf = findFirstInner(ntryXml, 'RmtInf');
    if (!rmtInf) {
        return {
            qrReference: null,
            qrReferenceType: null,
            qrReferenceValid: null,
            remittanceInfo: null,
        };
    }

    const ustrdParts = findAllBlocks(rmtInf, 'Ustrd')
        .map((block) => decodeXmlEntities(block.replace(/<[^>]+>/g, '')))
        .filter((v) => v.length > 0);
    const remittanceInfo = ustrdParts.length > 0 ? ustrdParts.join(' | ') : null;

    const strd = findFirstInner(rmtInf, 'Strd');
    const cdtrRefInf = strd ? findFirstInner(strd, 'CdtrRefInf') : null;
    const rawRef = cdtrRefInf ? findFirstText(cdtrRefInf, 'Ref') : null;
    const refTp = cdtrRefInf ? (findFirstText(cdtrRefInf, 'Cd') ?? findFirstText(cdtrRefInf, 'Prtry')) : null;

    if (!rawRef) {
        return {
            qrReference: null,
            qrReferenceType: null,
            qrReferenceValid: null,
            remittanceInfo,
        };
    }

    const compactRef = rawRef.replace(/\s+/g, '');
    if (refTp === 'QRR' || /^\d{27}$/.test(compactRef)) {
        const check = validateQrrReference(compactRef);
        return {
            qrReference: check.normalized,
            qrReferenceType: 'QRR',
            qrReferenceValid: check.valid,
            remittanceInfo,
        };
    }

    return {
        qrReference: compactRef,
        qrReferenceType: 'SCOR',
        qrReferenceValid: compactRef.startsWith('RF') ? true : null,
        remittanceInfo,
    };
}

function buildFallbackRef(
    iban: string,
    bookingDate: string,
    creditDebit: CreditDebit,
    amountMinor: bigint,
    counterparty: string | null,
    index: number,
): string {
    const hash = createHash('sha256')
        .update(`${iban}|${bookingDate}|${creditDebit}|${amountMinor.toString()}|${counterparty ?? ''}|${index}`)
        .digest('hex')
        .slice(0, 20);
    return `SYNTH-${hash}`;
}

/** The account a statement belongs to, or an empty string. */
export function readStatementIban(xmlContent: string): string {
    const stmt = findFirstInner(stripXmlNoise(xmlContent), 'Stmt') ?? '';
    return findFirstInner(findFirstInner(stmt, 'Acct') ?? '', 'IBAN')?.trim() ?? '';
}

export function parseCamt053Xml(xmlContent: string, bankId: BankId, sourceFile: string): ParsedStatement {
    const fileSha256 = createHash('sha256').update(xmlContent).digest('hex');
    const clean = stripXmlNoise(xmlContent);

    const stmtXml = findFirstInner(clean, 'Stmt');
    if (!stmtXml) {
        throw new Error(`No <Stmt> element found in CAMT.053 file: ${sourceFile}`);
    }

    const statementId = findFirstText(stmtXml, 'Id') ?? fileSha256.slice(0, 16);
    const acctBlock = findFirstInner(stmtXml, 'Acct');
    const accountIban = acctBlock ? findFirstText(acctBlock, 'IBAN') : null;
    if (!accountIban) {
        throw new Error(`Missing account IBAN in CAMT.053 file: ${sourceFile}`);
    }

    const accountCurrency = normalizeCurrency(acctBlock ? findFirstText(acctBlock, 'Ccy') : null, 'CHF');

    const balances: BankBalance[] = [];
    for (const balBlock of findAllBlocks(stmtXml, 'Bal')) {
        const parsed = parseBalanceBlock(balBlock, accountCurrency);
        if (parsed) {
            balances.push(parsed);
        }
    }

    const openingBalance =
        balances.find((b) => b.kind === 'OPBD') ?? balances.find((b) => b.kind === 'PRCD') ?? null;
    const closingBalance =
        balances.find((b) => b.kind === 'CLBD') ?? balances.find((b) => b.kind === 'ITBD') ?? null;

    const ntryBlocks = findAllBlocks(stmtXml, 'Ntry');
    const transactions: NormalizedTransaction[] = [];

    for (let i = 0; i < ntryBlocks.length; i += 1) {
        const ntry = ntryBlocks[i];
        const amtText = findFirstText(ntry, 'Amt');
        const ccy = extractCurrencyAttr(ntry, 'Amt') ?? accountCurrency;
        const cdtDbtRaw = findFirstText(ntry, 'CdtDbtInd');
        if (!amtText || (cdtDbtRaw !== 'CRDT' && cdtDbtRaw !== 'DBIT')) {
            continue;
        }
        const creditDebit: CreditDebit = cdtDbtRaw;
        const amountMinor = parseDecimalToMinor(amtText);

        const bookgDtBlock = findFirstInner(ntry, 'BookgDt');
        const valDtBlock = findFirstInner(ntry, 'ValDt');
        const bookingDate =
            (bookgDtBlock ? (findFirstText(bookgDtBlock, 'Dt') ?? findFirstText(bookgDtBlock, 'DtTm')) : null)?.slice(
                0,
                10,
            ) ?? '';
        const valueDate =
            (valDtBlock ? (findFirstText(valDtBlock, 'Dt') ?? findFirstText(valDtBlock, 'DtTm')) : null)?.slice(
                0,
                10,
            ) ?? null;

        const ntryRef = findFirstText(ntry, 'NtryRef');
        const acctSvcrRefRaw = findFirstText(ntry, 'AcctSvcrRef');
        const counterparty = extractCounterparty(ntry, creditDebit);
        const rmt = extractRemittanceAndQr(ntry);

        // Some Swiss exports omit AcctSvcrRef on sub-entries; synthesize a deterministic key so re-imports stay idempotent.
        const acctSvcrRef =
            acctSvcrRefRaw ??
            ntryRef ??
            buildFallbackRef(accountIban, bookingDate, creditDebit, amountMinor, counterparty.name, i);

        transactions.push({
            bankId,
            accountIban: accountIban.replace(/\s+/g, ''),
            bookingStatus: 'BOOKED',
            creditDebit,
            currency: ccy,
            amountMinor,
            bookingDate,
            valueDate,
            acctSvcrRef,
            ntryRef,
            counterpartyName: counterparty.name,
            counterpartyIban: counterparty.iban ? counterparty.iban.replace(/\s+/g, '') : null,
            qrReference: rmt.qrReference,
            qrReferenceType: rmt.qrReferenceType,
            qrReferenceValid: rmt.qrReferenceValid,
            remittanceInfo: rmt.remittanceInfo,
            sourceFile,
        });
    }

    return {
        bankId,
        statementId,
        accountIban: accountIban.replace(/\s+/g, ''),
        currency: accountCurrency,
        openingBalance,
        closingBalance,
        transactions,
        sourceFile,
        fileSha256,
    };
}
