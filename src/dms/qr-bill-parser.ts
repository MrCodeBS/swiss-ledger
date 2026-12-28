import { parseDecimalToMinor } from '../domain/money.ts';
import { validateQrrReference } from '../domain/qr-mod10.ts';
import { normalizeIban, validateIbanMod97 } from '../domain/swiss-validators.ts';
import type { Currency } from '../domain/types.ts';

export interface SwissQrBillPayload {
    iban: string;
    ibanValid: boolean;
    creditorName: string;
    creditorCity: string;
    amountMinor: bigint;
    currency: Currency;
    debtorName: string | null;
    referenceType: 'QRR' | 'SCOR' | 'NON';
    reference: string | null;
    referenceValid: boolean | null;
    unstructuredMessage: string | null;
}

/**
 * Parses an official SIX Swiss QR-Bill payload (SPC 0200, UTF-8 coding type 1).
 */
export function parseSwissQrBillPayload(rawText: string): SwissQrBillPayload {
    const lines = rawText.replaceAll('\r\n', '\n').split('\n');
    if (lines[0]?.trim() !== 'SPC' || lines[1]?.trim() !== '0200') {
        throw new Error('Not a valid SIX Swiss QR-Bill payload (expected SPC 0200 header)');
    }

    const iban = normalizeIban(lines[3] ?? '');
    const creditorName = (lines[5] ?? '').trim();
    const creditorCity = (lines[9] ?? '').trim();
    const amountStr = (lines[18] ?? '0.00').trim();
    const ccyRaw = (lines[19] ?? 'CHF').trim().toUpperCase();
    if (ccyRaw !== 'CHF' && ccyRaw !== 'EUR' && ccyRaw !== 'USD') {
        throw new Error(`Unsupported QR-Bill currency: ${ccyRaw}`);
    }

    const debtorNameRaw = (lines[21] ?? '').trim();
    const refTypeRaw = (lines[27] ?? 'NON').trim().toUpperCase();
    const referenceType: 'QRR' | 'SCOR' | 'NON' =
        refTypeRaw === 'QRR' || refTypeRaw === 'SCOR' ? refTypeRaw : 'NON';
    const refRaw = (lines[28] ?? '').trim().replace(/\s+/g, '');
    const reference = refRaw.length > 0 ? refRaw : null;
    const messageRaw = (lines[29] ?? '').trim();

    let referenceValid: boolean | null = null;
    if (reference && referenceType === 'QRR') {
        referenceValid = validateQrrReference(reference).valid;
    } else if (reference && referenceType === 'SCOR') {
        referenceValid = reference.startsWith('RF');
    }

    return {
        iban,
        ibanValid: validateIbanMod97(iban),
        creditorName,
        creditorCity,
        amountMinor: amountStr.length > 0 ? parseDecimalToMinor(amountStr) : 0n,
        currency: ccyRaw,
        debtorName: debtorNameRaw.length > 0 ? debtorNameRaw : null,
        referenceType,
        reference,
        referenceValid,
        unstructuredMessage: messageRaw.length > 0 ? messageRaw : null,
    };
}
