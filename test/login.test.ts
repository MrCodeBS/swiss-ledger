import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAuth } from '../src/web/auth.ts';
import { createSinghGlobalServer } from '../src/web/server.ts';

const PASSWORD = 'test-only: 100% Grüezi & more';

function listen(server: ReturnType<typeof createServer>): Promise<string> {
    return new Promise((resolve) =>
        server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)),
    );
}

async function withApp(password: string | undefined, run: (base: string) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'login-'));
    const server = createSinghGlobalServer({ sqlitePath: join(dir, 'x.sqlite'), vaultDir: join(dir, 'vault'), password });
    try {
        await run(await listen(server));
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}

function login(base: string, password: string, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers, body: new URLSearchParams({ password }) });
}

const cookieOf = (res: Response) => (res.headers.get('set-cookie') ?? '').split(';')[0];

/** fetch() does not allow setting Host. */
function statusWithHost(base: string, host: string): Promise<number | undefined> {
    return new Promise((resolve, reject) => {
        request(`${base}/api/overview`, { headers: { host } }, (res) => {
            res.resume();
            resolve(res.statusCode);
        }).on('error', reject).end();
    });
}

test('with a password, nothing but the login page is reachable before signing in', async () => {
    await withApp(PASSWORD, async (base) => {
        const blocked: Array<[string, string]> = [
            ['GET', '/api/overview'], ['GET', '/api/dms/search'], ['GET', '/api/documents/1/file'], ['GET', '/api/documents/1/text'], ['PATCH', '/api/documents/1'],
            ['GET', '/api/export/tax-year/2026'], ['POST', '/api/upload/document'], ['POST', '/api/upload/statement'],
            ['POST', '/api/triage/INV-001'], ['GET', '/api/insurance'], ['POST', '/api/insurance'],
        ];
        for (const [method, path] of blocked) {
            assert.equal((await fetch(base + path, { method })).status, 401, `${method} ${path}`);
        }
        for (const path of ['/', '/index.html', '//api/overview', '/anything']) {
            const res = await fetch(base + path, { redirect: 'manual' });
            assert.deepEqual([res.status, res.headers.get('location')], [303, '/login'], path);
        }
        for (const path of ['/health', '/styles.css', '/login']) assert.equal((await fetch(base + path)).status, 200);

        const wrong = await login(base, 'not the password');
        assert.equal(wrong.status, 401);
        assert.equal(wrong.headers.get('set-cookie'), null);
        assert.match(await wrong.text(), /Wrong password/);
    });
});

test('signing in opens a protected session and signing out ends it', async () => {
    await withApp(PASSWORD, async (base) => {
        const res = await login(base, PASSWORD, { origin: base });
        assert.deepEqual([res.status, res.headers.get('location')], [303, '/']);
        assert.match(res.headers.get('set-cookie') ?? '', /HttpOnly; SameSite=Strict; Max-Age=43200$/);
        const proxied = await login(base, PASSWORD, { 'x-forwarded-proto': 'https' });
        assert.match(proxied.headers.get('set-cookie') ?? '', /; Secure$/);

        const cookie = cookieOf(res);
        const overview = await fetch(`${base}/api/overview`, { headers: { cookie } });
        assert.equal(overview.status, 200);
        assert.equal(overview.headers.get('x-frame-options'), 'DENY');
        assert.equal(((await overview.json()) as { signedIn: boolean }).signedIn, true);
        const file = await fetch(`${base}/api/documents/1/file`, { headers: { cookie } });
        assert.deepEqual([file.status, file.headers.get('cache-control')], [200, 'no-store']);
        assert.equal((await fetch(`${base}/api/overview`, { headers: { cookie: `ledger_session=${'A'.repeat(43)}` } })).status, 401);

        const attack = await fetch(`${base}/api/triage/INV-001`, {
            method: 'POST', headers: { cookie, origin: 'http://evil.example' }, body: '{"decision":"PAY"}',
        });
        assert.equal(attack.status, 403);

        const out = await fetch(`${base}/logout`, { method: 'POST', redirect: 'manual', headers: { cookie } });
        assert.equal(out.headers.get('location'), '/login');
        assert.equal((await fetch(`${base}/api/overview`, { headers: { cookie } })).status, 401);
    });
});

test('signing in works behind an HTTPS proxy that keeps the public address', async () => {
    await withApp(PASSWORD, async (base) => {
        const send = (origin: string) =>
            new Promise<IncomingMessage>((resolve, reject) => {
                const req = request(`${base}/login`, {
                    method: 'POST',
                    headers: { host: 'pi.example.ts.net', origin, 'x-forwarded-proto': 'https' },
                });
                req.on('response', (res) => resolve(res.resume())).on('error', reject);
                req.end(new URLSearchParams({ password: PASSWORD }).toString());
            });

        const res = await send('https://pi.example.ts.net');
        assert.deepEqual([res.statusCode, res.headers.location], [303, '/']);
        assert.match(res.headers['set-cookie']?.[0] ?? '', /; Secure$/);
        assert.equal((await send('https://evil.example.ts.net')).statusCode, 403);
    });
});

test('login pauses after ten wrong passwords and sessions expire', async () => {
    let now = 1_000_000;
    const auth = createAuth({ password: PASSWORD, loginPagePath: 'public/login.html', now: () => now });
    const server = createServer(async (req, res) => {
        if (await auth.allow(req, res, new URL(req.url ?? '/', 'http://x').pathname)) res.end('inside');
    });
    const base = await listen(server);
    try {
        const cookie = cookieOf(await login(base, PASSWORD));
        const visit = async () => (await fetch(`${base}/api/x`, { headers: { cookie } })).status;

        for (let i = 0; i < 10; i += 1) assert.equal((await login(base, `wrong ${i}`)).status, 401);
        const paused = await login(base, PASSWORD);
        assert.deepEqual([paused.status, paused.headers.get('retry-after')], [429, '60']);
        assert.equal(await visit(), 200, 'an open session keeps working');
        now += 60_000;
        assert.equal((await login(base, PASSWORD)).status, 303);

        now += 12 * 60 * 60 * 1000;
        assert.equal(await visit(), 401);
        assert.equal((await login(base, 'x'.repeat(5000))).status, 413);
    } finally {
        server.closeAllConnections();
        server.close();
    }
});

test('without a password, only this computer can use the app', async () => {
    await withApp(undefined, async (base) => {
        const port = new URL(base).port;
        assert.equal(await statusWithHost(base, `localhost:${port}`), 200);
        assert.equal(await statusWithHost(base, `[::1]:${port}`), 200);
        assert.equal(await statusWithHost(base, `evil.example:${port}`), 403);
        assert.equal(await statusWithHost(base, `127.0.0.1.evil.example:${port}`), 403);
        const attack = await fetch(`${base}/api/triage/INV-001`, { method: 'POST', headers: { origin: 'null' }, body: '{"decision":"PAY"}' });
        assert.equal(attack.status, 403);
    });

    assert.throws(() => createAuth({ password: 'short', loginPagePath: '' }), /at least 12/);
    const open = spawnSync(process.execPath, ['src/web/server.ts'], {
        env: { ...process.env, HOST: '0.0.0.0', PORT: '0', APP_PASSWORD: '' }, encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(open.status, 1);
    assert.match(open.stderr, /set APP_PASSWORD/);
});
