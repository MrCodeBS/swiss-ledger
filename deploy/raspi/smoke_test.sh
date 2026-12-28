#!/usr/bin/env bash
# Uploads an invoice to a fresh, empty setup, replaces the app container, and
# checks that the invoice is still there. For CI; it adds a test document.
set -euo pipefail

BASE="${BASE:-http://127.0.0.1:3000}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

cat > "$WORK/invoice.txt" <<'TXT'
Muster Handwerk GmbH
Rechnungsnummer: PI-1
Rechnungsdatum: 01.12.2026
Zahlbar innert 30 Tagen
Rechnungsbetrag CHF 108.10
IBAN CH93 0076 2011 6238 5295 7
TXT

echo "Uploading a test invoice..."
printf '{"filename":"invoice.txt","contentBase64":"%s"}' "$(base64 -w0 "$WORK/invoice.txt")" > "$WORK/body.json"
curl -fsS -H 'Content-Type: application/json' --data-binary "@$WORK/body.json" "$BASE/api/upload/document" > "$WORK/upload.json"
cat "$WORK/upload.json"; echo
grep -q '"asn":1,' "$WORK/upload.json" || { echo "FAIL: expected the first document in an empty archive" >&2; exit 1; }
grep -q '"decision":"PAY"' "$WORK/upload.json" || { echo "FAIL: the invoice check did not approve the invoice" >&2; exit 1; }

echo "Replacing the app container..."
docker compose up -d --force-recreate --no-deps --wait --wait-timeout 120 app
curl -fsS "$BASE/api/documents/1/file" > "$WORK/after.txt"
cmp "$WORK/invoice.txt" "$WORK/after.txt" || { echo "FAIL: the document changed or was lost" >&2; exit 1; }

echo "OK: the document survived"
docker stats --no-stream --format '{{.Name}} {{.MemUsage}}'
