const DECIMAL_RE = /^([+-])?(\d+)(?:\.(\d{1,2}))?$/;

/**
 * Converts a decimal currency string (e.g. "1234.50", "-42.5") into signed
 * minor units (Rappen/cents) without passing through IEEE-754 floats.
 */
export function parseDecimalToMinor(input: string): bigint {
    const trimmed = input.trim().replaceAll("'", '').replaceAll(',', '.');
    const match = DECIMAL_RE.exec(trimmed);
    if (!match) {
        throw new Error(`Invalid decimal money value: "${input}"`);
    }

    const sign = match[1] === '-' ? -1n : 1n;
    const whole = BigInt(match[2]);
    const fracPadded = (match[3] ?? '').padEnd(2, '0');
    const minor = BigInt(fracPadded);

    return sign * (whole * 100n + minor);
}

export function formatMinor(minor: bigint): string {
    const sign = minor < 0n ? '-' : '';
    const abs = minor < 0n ? -minor : minor;
    const whole = abs / 100n;
    const cents = (abs % 100n).toString().padStart(2, '0');
    return `${sign}${whole.toString()}.${cents}`;
}

export function formatSwissMinor(minor: bigint): string {
    const sign = minor < 0n ? '-' : '';
    const abs = minor < 0n ? -minor : minor;
    const whole = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, "'");
    const cents = (abs % 100n).toString().padStart(2, '0');
    return `${sign}${whole}.${cents}`;
}

export function absMinor(minor: bigint): bigint {
    return minor < 0n ? -minor : minor;
}

export function sumMinor(values: readonly bigint[]): bigint {
    let total = 0n;
    for (const value of values) {
        total += value;
    }
    return total;
}
