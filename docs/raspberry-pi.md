# Raspberry Pi Deployment Guide

Run Singh Global 24/7 at home on a **Raspberry Pi 4 or Pi 5** (Raspberry Pi OS 64-bit / `linux/arm64`) with native ARM64 GnuCOBOL binaries and low memory usage.

---

## 1. Hardware Baseline

- **Board:** Raspberry Pi 4 (2 GB+ RAM) or Raspberry Pi 5.
- **OS:** Raspberry Pi OS Lite 64-bit (`aarch64` / `arm64`). Avoid 32-bit `armv7l` so PostgreSQL 16 and `node:24-bookworm-slim` images work without compatibility issues.
- **Storage:** Boot from a USB 3 SSD or NVMe HAT if running continuously. If running on a microSD card, use `docker-compose.raspi.yml` log rotation and keep daily database backups on a separate drive.
- **Memory Budget:**
  - Bare-metal (`node` + native `cobc` binaries): ~70–120 MB RAM.
  - Docker Compose (`app` + `postgres:16-alpine` with `docker-compose.raspi.yml`): ~220–320 MB RAM combined (capped at 512 MB).

---

## 2. Option A — Docker Compose on Raspberry Pi (Recommended)

```bash
git clone <repo-url> singhglobal
cd singhglobal
docker compose -f docker-compose.yml -f docker-compose.raspi.yml up -d --build
```

Verify health and open the dashboard from your laptop on the same LAN (`http://<pi-hostname>.local:3000`):

```bash
curl http://127.0.0.1:3000/health
```

What `docker-compose.raspi.yml` changes:
- Caps `postgres` and `app` at `256m` RAM each.
- Tunes PostgreSQL (`shared_buffers=64MB`, `work_mem=4MB`, `max_connections=30`).
- Rotates container logs (`max-size: 5m`, `max-file: 3`) to protect flash storage.

---

## 3. Option B — Bare-Metal `systemd` (Smallest Footprint)

No Docker required. Install Node 24 LTS (`arm64`), then run:

```bash
bash deploy/raspi/install.sh
```

The script installs `gnucobol`, `make`, `poppler-utils`, and `tesseract-ocr` (German, French, Italian, English), compiles `qr_mod10`, `ledger_rollup`, `batch_settle`, `invoice_triage`, `dms_catalog`, and `doc_classify` natively for `aarch64`, runs `run_tests.sh`, and runs `npm test` with `COBOL_BIN_DIR` active.

Enable on boot:

```bash
sudo cp deploy/raspi/singhglobal.service /etc/systemd/system/singhglobal.service
sudo systemctl daemon-reload
sudo systemctl enable --now singhglobal
```

---

## 4. Safe Remote Access (Outside Home)

Do **not** port-forward port `3000` or `5432` directly on your home router. Access your Raspberry Pi from outside your LAN over an encrypted private overlay such as **Tailscale** or **WireGuard** (`http://<pi-tailscale-ip>:3000`).
