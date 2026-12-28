import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteVaultRepository } from '../db/sqlite-repository.ts';
import { ZefixRegister } from '../connectors/zefix.ts';
import { createSinghGlobalServer } from '../web/server.ts';

// Runs the app on sample data in a temporary folder, so trying it out never
// reads or changes a real ledger in data/ or vault/.
const root = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'singhglobal-demo-'));
let port = Number(process.env.PORT ?? 3000);
const lastPort = port + 10;
const repo = new SqliteVaultRepository(join(dir, 'demo.sqlite'));
const server = createSinghGlobalServer({
    repo,
    importsDir: join(root, 'fixtures', 'bank-imports'),
    inboxDir: join(root, 'fixtures', 'dms-inbox'),
    vaultDir: join(dir, 'vault'),
    companyRegister: process.env.ZEFIX_CHECK === 'off' ? undefined : new ZefixRegister(),
});

let stopping = false;
async function stop(): Promise<void> {
    if (stopping) return;
    stopping = true;
    server.closeAllConnections();
    server.close();
    await repo.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    process.exit(0);
}
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());

server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EADDRINUSE' || port >= lastPort) throw err;
    console.log(`Port ${port} is already in use, trying ${port + 1}.`);
    port += 1;
    server.listen(port, '127.0.0.1');
});
server.on('listening', () => {
    console.log(`Demo with sample data: http://127.0.0.1:${port} (Ctrl+C stops it and deletes the demo data)`);
});
server.listen(port, '127.0.0.1');
