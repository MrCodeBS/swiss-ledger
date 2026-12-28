import { spawn } from 'node:child_process';

/** Connection settings as environment variables, so the password is not in the process list. */
function connectionEnv(databaseUrl: string, database?: string): NodeJS.ProcessEnv {
    const url = new URL(databaseUrl);
    const sslMode = url.searchParams.get('sslmode');
    return {
        ...process.env,
        PGHOST: url.hostname,
        PGPORT: url.port || '5432',
        PGUSER: decodeURIComponent(url.username),
        PGPASSWORD: decodeURIComponent(url.password),
        PGDATABASE: database ?? databaseName(databaseUrl),
        ...(sslMode ? { PGSSLMODE: sslMode } : {}),
    };
}

export function databaseName(databaseUrl: string): string {
    return decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
        let errors = '';
        child.stderr.on('data', (chunk) => {
            if (errors.length < 2000) errors += String(chunk);
        });
        child.on('error', () => reject(new Error(`${command} is not installed`)));
        child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${command} failed: ${errors.trim()}`))));
    });
}

export async function dumpPostgres(databaseUrl: string, path: string): Promise<void> {
    const env = connectionEnv(databaseUrl);
    await run('pg_dump', ['--format=custom', '--no-owner', `--file=${path}`], env);
    await run('pg_restore', ['--list', path], env);
}

/** Loads a backup into an empty database. Either all of it arrives or nothing. */
export async function loadPostgresDump(databaseUrl: string, database: string, path: string): Promise<void> {
    const args = ['--no-owner', '--single-transaction', '--exit-on-error', `--dbname=${database}`, path];
    await run('pg_restore', args, connectionEnv(databaseUrl, database));
}
