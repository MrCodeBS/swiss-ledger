# Run the ready-made image

You need [Docker](https://docs.docker.com/get-started/get-docker/) with the Compose plugin, on a normal PC, a Mac or a 64-bit Raspberry Pi. You do not need the source code. Everything runs in one container and starts without sample data.

1. Create a folder with two subfolders, `scans` and `bank-imports`.
2. Download [docker-compose.yml](https://raw.githubusercontent.com/MrCodeBS/swiss-ledger/main/deploy/docker/docker-compose.yml) into it, and [.env.example](https://raw.githubusercontent.com/MrCodeBS/swiss-ledger/main/deploy/docker/.env.example) as `.env`.
3. Open `.env` and set `APP_PASSWORD`. The other settings are optional.
4. Start it in that folder:

   ```bash
   docker compose up -d
   ```

5. Open http://127.0.0.1:3000 and sign in.

Only the same computer can connect. The [Raspberry Pi guide](./raspberry-pi.md#connect-your-devices) shows how to reach the app from your phone over HTTPS.

## Update

```bash
docker compose pull
docker compose up -d
```

Your data stays in the Docker volume `data`. **`docker compose down -v` deletes it.** Leave out `-v`.

## Back up

The app saves everything to the `backups` folder every night and keeps the last 30 nights. Set `BACKUP_FOLDER` in `.env` to another disk, such as a USB stick, because a copy on the same disk is lost with it. The app shows when the last backup was made and whether it worked. Backups are not encrypted, so store them somewhere safe.

To restore the latest one, or use a date such as `2026-12-28` instead of `latest`:

```bash
docker compose stop app
docker compose run --rm app node src/cli/restore.ts latest --yes
docker compose up -d
```

The database from before is kept next to the restored one.

## Move from the other Docker setup

The setup in the main folder stores its data in PostgreSQL and this one uses SQLite. There is no tool to move the data yet, so pick one before you start.
