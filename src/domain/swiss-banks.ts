import { normalizeIban } from './swiss-validators.ts';
import type { BankId } from './types.ts';

/** Characters 5 to 9 of a Swiss IBAN say which bank holds the account. */
export function bankFromIban(iban: string): BankId | null {
    const clearing = /^CH\d{2}(\d{5})/.exec(normalizeIban(iban))?.[1];
    if (!clearing) return null;
    if (clearing === '00700') return 'zkb';
    if (clearing.startsWith('002')) return 'ubs';
    if (clearing === '09000') return 'postfinance';
    if (clearing.startsWith('80') || clearing.startsWith('81')) return 'raiffeisen';
    if (clearing === '06300') return 'valiant';
    return null;
}
