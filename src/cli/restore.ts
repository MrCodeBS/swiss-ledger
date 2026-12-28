import { restoreBackup } from '../backup/restore.ts';

// Brings back a nightly backup. Uses the same settings as the app:
//   node src/cli/restore.ts latest --yes
//   node src/cli/restore.ts 2026-12-28 --yes
const args = process.argv.slice(2);
const day = args.find((arg) => !arg.startsWith('--'));
const backupDir = process.env.BACKUP_DIR;

if (!backupDir || !day) {
    console.error('Usage: BACKUP_DIR=<folder> node src/cli/restore.ts <latest or a date like 2026-12-28> --yes');
    process.exit(1);
}
if (!args.includes('--yes')) {
    console.error('This replaces the current data with the backup. Stop the app, then run it again with --yes.');
    process.exit(1);
}

try {
    const result = await restoreBackup({
        backupDir,
        day,
        vaultDir: process.env.DMS_VAULT_DIR ?? 'vault',
        sqlitePath: process.env.SQLITE_PATH,
        databaseUrl: process.env.DATABASE_URL,
    });
    console.log(`Restored the backup of ${result.day} with ${result.documents} documents. The old database was kept.`);
    if (result.missingFiles.length > 0) {
        console.error(`These files are missing: ${result.missingFiles.join(', ')}`);
        process.exitCode = 2;
    }
} catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
}
