#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
COBOL_DIR="$REPO_DIR/services/cobol-ledger"

echo "Checking architecture and Node.js runtime..."
uname -m
if ! command -v node >/dev/null 2>&1; then
    echo "Node.js >= 22.18 is required. Install Node 24 LTS (arm64) first." >&2
    exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 22 ]; then
    echo "Node.js >= 22.18 required; found $(node -v)" >&2
    exit 1
fi

if ! command -v cobc >/dev/null 2>&1 || ! command -v make >/dev/null 2>&1; then
    echo "Installing GnuCOBOL and make..."
    sudo apt-get update
    sudo apt-get install -y --no-install-recommends gnucobol make
fi

if ! command -v pdftotext >/dev/null 2>&1 || ! command -v tesseract >/dev/null 2>&1; then
    echo "Installing PDF text and OCR tools..."
    sudo apt-get update
    sudo apt-get install -y --no-install-recommends \
        poppler-utils tesseract-ocr tesseract-ocr-eng tesseract-ocr-deu tesseract-ocr-fra tesseract-ocr-ita
fi

echo "Installing the QR code reader and database driver..."
npm --prefix "$REPO_DIR" ci --ignore-scripts --no-audit --no-fund

echo "Building native ARM64 COBOL binaries..."
make -C "$COBOL_DIR" clean build test

echo "Running Node test suite against compiled COBOL binaries..."
COBOL_BIN_DIR="$COBOL_DIR/bin" npm --prefix "$REPO_DIR" test

echo ""
echo "Build complete. To run as a systemd service:"
echo "  1. Edit paths/user in deploy/raspi/singhglobal.service if not using user 'pi' and /opt/singhglobal"
echo "  2. Create /etc/singhglobal.env with APP_PASSWORD=..., see docs/raspberry-pi.md"
echo "  3. sudo cp deploy/raspi/singhglobal.service /etc/systemd/system/singhglobal.service"
echo "  4. sudo systemctl daemon-reload && sudo systemctl enable --now singhglobal"
