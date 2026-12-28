// SIX Swiss Payment Standards recursive Mod-10 permutation table.
const MOD10_TABLE = [0, 9, 4, 6, 8, 2, 7, 1, 3, 5] as const;

export function normalizeQrrInput(raw: string): string {
    return raw.replace(/\s+/g, '');
}

export function computeSwissMod10CheckDigit(digits26: string): number {
    if (!/^\d{26}$/.test(digits26)) {
        throw new Error(`Expected 26 numeric digits for Mod-10 computation, got "${digits26}"`);
    }

    let carry = 0;
    for (let i = 0; i < 26; i += 1) {
        const digit = Number(digits26[i]);
        carry = MOD10_TABLE[(carry + digit) % 10];
    }

    return (10 - carry) % 10;
}

export function validateQrrReference(raw: string): { valid: boolean; normalized: string; expectedCheckDigit: number | null } {
    const normalized = normalizeQrrInput(raw);
    if (!/^\d{27}$/.test(normalized)) {
        return { valid: false, normalized, expectedCheckDigit: null };
    }

    const expected = computeSwissMod10CheckDigit(normalized.slice(0, 26));
    const actual = Number(normalized[26]);

    return {
        valid: expected === actual,
        normalized,
        expectedCheckDigit: expected,
    };
}

export function formatQrrReference(raw: string): string {
    const normalized = normalizeQrrInput(raw);
    if (!/^\d{27}$/.test(normalized)) {
        return raw.trim();
    }
    return `${normalized.slice(0, 2)} ${normalized.slice(2, 7)} ${normalized.slice(7, 12)} ${normalized.slice(12, 17)} ${normalized.slice(17, 22)} ${normalized.slice(22, 27)}`;
}
