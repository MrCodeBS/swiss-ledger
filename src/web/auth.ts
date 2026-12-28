import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const MIN_PASSWORD_LENGTH = 12;

const COOKIE = 'ledger_session';
const SESSION_MS = 12 * 60 * 60 * 1000;
const MAX_FAILURES = 10;
const PAUSE_MS = 60 * 1000;
const MAX_LOGIN_BYTES = 4096;
/** The login page needs these before anyone is signed in. */
const PUBLIC_PATHS = new Set(['/health', '/styles.css', '/assets/singh-global-logo.png']);

export interface AuthOptions {
    /** Without a password the app answers only requests made to this computer. */
    password?: string;
    loginPagePath: string;
    onEvent?: (action: 'login' | 'login_failed' | 'logout') => Promise<void>;
    now?: () => number;
}

export interface Auth {
    /** Returns true when the request may continue; otherwise it has been answered. */
    allow(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean>;
}

export function isLoopbackHost(host: string): boolean {
    const name = host.replace(/^\[|\]$/g, '').toLowerCase();
    return name === 'localhost' || name === '::1' || /^127(?:\.\d{1,3}){3}$/.test(name);
}

function hostnameOf(hostHeader: string | undefined): string {
    try {
        return new URL(`http://${hostHeader ?? ''}`).hostname;
    } catch {
        return '';
    }
}

/** Browsers send Origin on every cross-site write; command line tools send none. */
function isCrossSite(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (origin === undefined) return false;
    try {
        return new URL(origin).host !== new URL(`http://${req.headers.host ?? ''}`).host;
    } catch {
        return true;
    }
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams | null> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
        total += chunk.length;
        if (total > MAX_LOGIN_BYTES) return null;
        chunks.push(chunk);
    }
    return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

function reject(res: ServerResponse, status: number, error: string): false {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error }));
    return false;
}

function redirect(res: ServerResponse, location: string, cookie?: string): false {
    res.writeHead(303, { Location: location, 'Cache-Control': 'no-store', ...(cookie ? { 'Set-Cookie': cookie } : {}) });
    res.end();
    return false;
}

export function createAuth(options: AuthOptions): Auth {
    const { password } = options;
    const now = options.now ?? Date.now;
    if (password !== undefined && password.length < MIN_PASSWORD_LENGTH) {
        throw new Error(`APP_PASSWORD must have at least ${MIN_PASSWORD_LENGTH} characters`);
    }

    // Comparing keyed hashes takes the same time wherever the first difference is.
    const key = randomBytes(32);
    const digest = (value: string) => createHmac('sha256', key).update(value).digest();
    const expected = password === undefined ? null : digest(password);

    /** SHA-256 of the session token -> expiry. Kept in memory, so a restart signs everyone out. */
    const sessions = new Map<string, number>();
    const sessionId = (token: string) => createHash('sha256').update(token).digest('hex');
    const currentSession = (req: IncomingMessage): string | null => {
        const token = /(?:^|;\s*)ledger_session=([\w-]{43})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
        if (!token) return null;
        const id = sessionId(token);
        const expires = sessions.get(id);
        if (expires === undefined) return null;
        if (expires <= now()) {
            sessions.delete(id);
            return null;
        }
        return id;
    };

    // One counter for everyone: behind Docker all visitors share an address, and
    // elsewhere an attacker could switch addresses. Open sessions keep working.
    let failures = 0;
    let pausedUntil = 0;

    const cookie = (req: IncomingMessage, value: string, maxAge: number) =>
        `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}` +
        (req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '');

    function showLogin(res: ServerResponse, status: number, message = ''): false {
        const html = readFileSync(options.loginPagePath, 'utf8').replace('<!--MESSAGE-->', message);
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
        return false;
    }

    async function login(req: IncomingMessage, res: ServerResponse): Promise<false> {
        const form = await readForm(req);
        if (!form) {
            res.setHeader('Connection', 'close');
            return reject(res, 413, 'Login request is too large');
        }
        if (now() < pausedUntil) {
            res.setHeader('Retry-After', String(Math.ceil((pausedUntil - now()) / 1000)));
            return showLogin(res, 429, 'Too many wrong passwords. Try again in a minute.');
        }
        if (!timingSafeEqual(digest(form.get('password') ?? ''), expected as Buffer)) {
            failures += 1;
            if (failures >= MAX_FAILURES) {
                failures = 0;
                pausedUntil = now() + PAUSE_MS;
            }
            await options.onEvent?.('login_failed');
            return showLogin(res, 401, 'Wrong password.');
        }

        failures = 0;
        for (const [id, expires] of sessions) {
            if (expires <= now()) sessions.delete(id);
        }
        const token = randomBytes(32).toString('base64url');
        sessions.set(sessionId(token), now() + SESSION_MS);
        await options.onEvent?.('login');
        return redirect(res, '/', cookie(req, token, SESSION_MS / 1000));
    }

    return {
        async allow(req, res, pathname) {
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('X-Frame-Options', 'DENY');
            res.setHeader('Referrer-Policy', 'same-origin');

            const reads = req.method === 'GET' || req.method === 'HEAD';
            if (reads && PUBLIC_PATHS.has(pathname)) return true;
            if (!reads && isCrossSite(req)) return reject(res, 403, 'Request from another website');

            if (!expected) {
                // Stops a website from reaching the app by pointing its own name at 127.0.0.1.
                if (!isLoopbackHost(hostnameOf(req.headers.host))) {
                    return reject(res, 403, 'Set APP_PASSWORD to use the app from other devices');
                }
                return pathname === '/login' || pathname === '/logout' ? redirect(res, '/') : true;
            }

            const session = currentSession(req);
            if (pathname === '/login') {
                if (req.method === 'POST') return login(req, res);
                return session ? redirect(res, '/') : showLogin(res, 200);
            }
            if (!session) {
                return pathname.startsWith('/api/') ? reject(res, 401, 'Please sign in') : redirect(res, '/login');
            }
            if (pathname === '/logout' && req.method === 'POST') {
                sessions.delete(session);
                await options.onEvent?.('logout');
                return redirect(res, '/login', cookie(req, '', 0));
            }
            return true;
        },
    };
}
