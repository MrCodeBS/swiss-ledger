# Run it on a Raspberry Pi

You need a Raspberry Pi 4 or 5 with at least 2 GB of memory and the **64-bit** Raspberry Pi OS. Check with `uname -m`, which must print `aarch64`.

CI starts this Docker setup on a 64-bit ARM server for every change. It has not been measured on a real Raspberry Pi yet, so expect the first build and text recognition to take a while.

> **Keep it off the internet.** The app needs a password, but the connection is not encrypted. Do not forward port 3000 on your router. To reach it from outside, use a private VPN such as WireGuard or Tailscale.

## Install with Docker

1. Install [Docker for Debian](https://docs.docker.com/engine/install/debian/), including the Compose plugin.
2. Get the code and create the two import folders:

   ```bash
   git clone https://github.com/MrCodeBS/swiss-ledger.git
   cd swiss-ledger
   mkdir -p bank-imports/{zkb,ubs,postfinance,raiffeisen,valiant} inbox
   ```

3. Create a random password. Save it in your password manager:

   ```bash
   (umask 077; echo "APP_PASSWORD=$(openssl rand -base64 18)" >> .env)
   cat .env
   ```

4. Optionally copy `CAMT.053` files into the matching bank folder. The folders are read once, on the first start. After that, upload files in the browser.
5. Start it:

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.raspi.yml up -d --build
   ```

6. On another device in your network, open `http://<name-of-your-pi>.local:3000` and sign in.

It starts again by itself after a reboot.

## Update

```bash
git pull
docker compose -f docker-compose.yml -f docker-compose.raspi.yml up -d --build
```

Your data is kept in two Docker volumes: `pgdata` for the database and `vault` for the original documents. **`docker compose down -v` deletes both.** Leave out `-v`.

## Back up

Memory cards fail, so keep a copy on another device. Run this in the project folder:

```bash
docker compose exec -T postgres pg_dump -U singhglobal singhglobal > backup-database.sql
docker compose cp app:/app/vault ./backup-documents
```

Then copy both to another device. They contain your financial data, so store them somewhere safe.

## Install without Docker

This uses less memory and stores everything in `/opt/singhglobal`. Install Node.js 24 for ARM64 first.

```bash
sudo git clone https://github.com/MrCodeBS/swiss-ledger.git /opt/singhglobal
sudo chown -R "$USER": /opt/singhglobal
bash /opt/singhglobal/deploy/raspi/install.sh
```

The script installs GnuCOBOL and the text recognition tools, compiles the COBOL programs and runs all tests. If your user is not called `pi`, change `User` and `Group` in `deploy/raspi/singhglobal.service`. Then set a password and start it as a service:

```bash
echo "APP_PASSWORD=$(openssl rand -base64 18)" | sudo install -m 600 /dev/stdin /etc/singhglobal.env
sudo cat /etc/singhglobal.env
sudo cp /opt/singhglobal/deploy/raspi/singhglobal.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now singhglobal
```

Back up the `data` and `vault` folders while the service is stopped.
