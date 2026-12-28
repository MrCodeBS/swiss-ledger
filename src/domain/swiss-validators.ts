export function normalizeIban(raw: string): string {
    return raw.replace(/\s+/g, '').toUpperCase();
}

/**
 * Validates any ISO 13616 IBAN (CH, DE, FR, GB, etc.) using piecewise Mod-97.
 */
export function validateIbanMod97(raw: string): boolean {
    const iban = normalizeIban(raw);
    if (iban.length < 15 || iban.length > 34 || !/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(iban)) {
        return false;
    }

    const rearranged = `${iban.slice(4)}${iban.slice(0, 4)}`;
    let mod = 0;
    for (let i = 0; i < rearranged.length; i += 1) {
        const code = rearranged.charCodeAt(i);
        if (code >= 48 && code <= 57) {
            mod = (mod * 10 + (code - 48)) % 97;
        } else if (code >= 65 && code <= 90) {
            mod = (mod * 100 + (code - 55)) % 97;
        } else {
            return false;
        }
    }

    return mod === 1;
}

export function normalizeSwissUid(raw: string): string {
    return raw.replace(/[\s.-]+/g, '').toUpperCase();
}

// Swiss BFS UID Mod-11 weights over the 8 base digits after "CHE".
const UID_WEIGHTS = [5, 4, 3, 2, 7, 6, 5, 4] as const;

export function validateSwissUidMod11(raw: string): boolean {
    const uid = normalizeSwissUid(raw);
    if (!/^CHE\d{9}$/.test(uid)) {
        return false;
    }

    let sum = 0;
    for (let i = 0; i < 8; i += 1) {
        sum += Number(uid[3 + i]) * UID_WEIGHTS[i];
    }

    const expected = (11 - (sum % 11)) % 11;
    if (expected === 10) {
        return false;
    }

    return expected === Number(uid[11]);
}
