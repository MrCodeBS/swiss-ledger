export type BankId = 'zkb' | 'ubs' | 'postfinance' | 'raiffeisen' | 'valiant' | 'revolut';

export type Currency = 'CHF' | 'EUR' | 'USD';

export type CreditDebit = 'CRDT' | 'DBIT';

export type BookingStatus = 'PENDING' | 'BOOKED';

export interface BankBalance {
    kind: 'OPBD' | 'PRCD' | 'CLBD' | 'ITBD';
    creditDebit: CreditDebit;
    currency: Currency;
    signedMinor: bigint;
    date: string;
}

export interface NormalizedTransaction {
    bankId: BankId;
    accountIban: string;
    bookingStatus: BookingStatus;
    creditDebit: CreditDebit;
    currency: Currency;
    amountMinor: bigint;
    bookingDate: string;
    valueDate: string | null;
    acctSvcrRef: string;
    ntryRef: string | null;
    counterpartyName: string | null;
    counterpartyIban: string | null;
    qrReference: string | null;
    qrReferenceType: 'QRR' | 'SCOR' | null;
    qrReferenceValid: boolean | null;
    remittanceInfo: string | null;
    sourceFile: string;
}

export interface ParsedStatement {
    bankId: BankId;
    statementId: string;
    accountIban: string;
    currency: Currency;
    openingBalance: BankBalance | null;
    closingBalance: BankBalance | null;
    transactions: NormalizedTransaction[];
    sourceFile: string;
    fileSha256: string;
    /** CAMT.053 unless stated otherwise. */
    sourceType?: 'bank_csv' | 'document_upload';
}

export interface LedgerRollupResult {
    computedCloseMinor: bigint;
    totalCreditMinor: bigint;
    totalDebitMinor: bigint;
    diffMinor: bigint;
    balanced: boolean;
    engine: 'gnucobol' | 'ts-fallback';
}

export type EmailAlertResult =
    | {
          kind: 'detailed_alert';
          messageId: string;
          bankId: BankId;
          transaction: NormalizedTransaction;
      }
    | {
          kind: 'statement_ready';
          messageId: string;
          bankId: BankId;
          subject: string;
          receivedDate: string;
      }
    | {
          kind: 'ignored';
          messageId: string;
          reason: string;
      };

export interface ReconciledPair {
    pending: NormalizedTransaction;
    booked: NormalizedTransaction;
}

export interface ReconciliationReport {
    matched: ReconciledPair[];
    remainingPending: NormalizedTransaction[];
    unalertedBooked: NormalizedTransaction[];
}

export interface BankConnector {
    readonly bankId: BankId;
    readonly connectorType: 'camt053_folder' | 'imap_alert' | 'six_blink_sandbox' | 'ebics';
    ingest(): Promise<ParsedStatement[]>;
}
