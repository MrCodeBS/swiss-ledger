# Run it on a Raspberry Pi

You need a Raspberry Pi 4 or 5 with at least 2 GB of memory and the **64-bit** Raspberry Pi OS. Check with `uname -m`, which must print `aarch64`.

CI starts this Docker setup on a 64-bit ARM server for every change. It has not been measured on a real Raspberry Pi yet, so expect the first build and text recognition to take a while.

> **The app is closed to your network.** It only answers on the Pi itself. Your own devices connect through Tailscale, over HTTPS. Other people on the same Wi-Fi cannot open it. Do not forward any port on your router.

## Install with Docker

1. Install [Docker for Debian](https://docs.docker.com/engine/install/debian/), including the Compose plugin.
2. Get the code and create the import folders:

   ```bash
   git clone https://github.com/MrCodeBS/swiss-ledger.git
   cd swiss-ledger
   mkdir -p bank-imports/{zkb,ubs,postfinance,raiffeisen,valiant} inbox scans/{done,failed}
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

6. [Connect your devices](#connect-your-devices).

It starts again by itself after a reboot.

## Connect your devices

[Tailscale](https://tailscale.com) builds an encrypted connection between your own devices, on any Wi-Fi or mobile network. The free plan is for private use only.

1. Create an account. Turn on two-step login for the Google, Microsoft or other account you sign in with, because whoever controls it can add devices.
2. In the [admin console](https://login.tailscale.com/admin/dns), turn on MagicDNS and HTTPS certificates. The name of your Pi then appears in a public list of certificates, so do not put your own name or company in it. `--hostname` in the next step sets it.
3. Install Tailscale on the Pi and make the app available to your devices:

   ```bash
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up --hostname=pi
   sudo tailscale serve --bg 3000
   tailscale serve status
   ```

   The last command prints your address, for example `https://pi.example.ts.net`. This setting survives a reboot. Do not use `tailscale funnel`, which opens the app to the whole internet.

   Offices and guest networks often stop devices from seeing each other, so SSH to the Pi times out. Then connect a screen and keyboard to the Pi for this step. Add `--qr` to `tailscale up` to sign in with your phone. Afterwards SSH works through Tailscale.

4. Install Tailscale on your phone and computer, sign in with the same account and open that address.
5. In the [list of machines](https://login.tailscale.com/admin/machines), remove devices you do not know and turn off key expiry for the Pi. Otherwise it disconnects after some months.

With version 1.106 or newer on both devices, the key exchange is also protected against future quantum computers. After opening the app from another device, this should show `hybrid-pq` next to it:

```bash
tailscale status --verbose
```

To check that the app is closed, turn Tailscale off on your phone, join the same Wi-Fi and open `http://<address-of-your-pi>:3000`. It must not load.

### What this does not protect

- **The memory card.** The data on it is not encrypted, so keep the Pi somewhere safe.
- **An unlocked phone or computer** that is signed in to the app. Use a screen lock.
- **The rest of the Pi.** Set a strong password, or allow SSH only with a key, and install updates.

## Scan straight into the app

> **Only on a network that is yours alone.** This opens a shared folder to the Wi-Fi, and an office printer may keep copies of your scans. On a shared network, skip this part and upload scans in the app.

Your printer needs a "Scan to folder" option, also called "Scan to network" or "SMB". The app checks the `scans` folder every 5 seconds and imports new PDFs, JPEGs and PNGs. These steps share that folder in your home network. Run them in the project folder, as the user who created it.

1. Install Samba and create a user only for the scanner. Choose a new password when asked, not the one for the app, because the printer stores it:

   ```bash
   mkdir -p scans/{done,failed}
   sudo apt install samba
   sudo useradd --no-create-home --shell /usr/sbin/nologin scanupload
   sudo smbpasswd -a scanupload
   ```

2. Add the share:

   ```bash
   sudo tee -a /etc/samba/smb.conf <<EOF

   [scans]
   path = $PWD/scans
   valid users = scanupload
   force user = $USER
   read only = no
   veto files = /done/failed/
   EOF
   testparm -s
   sudo systemctl restart smbd
   ```

   `veto files` hides scans that were already processed, so the scanner password does not open your old invoices.

3. In the printer's settings, add a network folder:

   - Folder: `\\<name-or-address-of-your-pi>\scans`
   - User: `scanupload`, with the password from step 1
   - File type: PDF or JPEG, 300 dpi, one file per document

4. Scan an invoice and reload the app. The file moves to `scans/done`.

If a scan cannot be read, it moves to `scans/failed` and the app shows a note above the document list. The reason is in the log:

```bash
docker compose logs app | grep Scan
```

If the printer cannot connect, it may only support the old SMB1 protocol. Do not turn SMB1 on, it is insecure. Use the printer's scan software on a computer instead and let it save to the same share.

The app keeps its own copy of every imported scan, so you can empty `scans/done` whenever you like.

## Update

If your Pi was set up before the app was closed to the network, `http://<name-of-your-pi>.local:3000` stops working after the update. Connect through Tailscale instead. Without Docker, also copy `singhglobal.service` again and restart the service.

```bash
git pull
docker compose -f docker-compose.yml -f docker-compose.raspi.yml up -d --build
```

Your data is kept in two Docker volumes: `pgdata` for the database and `vault` for the original documents. **`docker compose down -v` deletes both.** Leave out `-v`.

## Back up

The app saves everything to the `backups` folder every night and keeps the last 30 nights. Memory cards fail, so put that folder on a USB stick:

1. Plug in the stick and find its name, for example `sda1`, and its UUID:

   ```bash
   lsblk -o NAME,SIZE,FSTYPE,UUID
   ```

2. Connect it at every start. Replace `YOUR-UUID`, and `exfat` if the list shows another type:

   ```bash
   sudo mkdir -p /mnt/backup
   echo 'UUID=YOUR-UUID /mnt/backup exfat defaults,nofail,umask=077 0 0' | sudo tee -a /etc/fstab
   sudo systemctl daemon-reload
   sudo mount /mnt/backup
   ```

   For a stick with `ext4`, leave out `,umask=077`.

3. Tell the app and restart it:

   ```bash
   echo 'BACKUP_FOLDER=/mnt/backup' >> .env
   docker compose -f docker-compose.yml -f docker-compose.raspi.yml up -d
   ```

4. Open the app and choose **Back Up Now** under Documents. If it says the backup is on the same disk, the stick is not connected.

The stick is not encrypted and holds all your documents, so keep it somewhere safe. A fire or theft can take both, so copy it to another place from time to time.

### Restore

Use `latest`, or a date such as `2026-12-28`:

```bash
docker compose -f docker-compose.yml -f docker-compose.raspi.yml stop app
docker compose -f docker-compose.yml -f docker-compose.raspi.yml run --rm app node src/cli/restore.ts latest --yes
docker compose -f docker-compose.yml -f docker-compose.raspi.yml up -d
```

The database from before is kept under another name. On a new Pi, first install the app as described above and start it once.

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

Then [connect your devices](#connect-your-devices).

For a nightly backup, add `BACKUP_DIR=/mnt/backup` to `/etc/singhglobal.env` and give the service's user write access to that folder.
