#!/usr/bin/env bash
# Uploads an invoice to a fresh, empty setup, replaces the app container, checks
# that the invoice is still there, deletes it and restores it from the backup. For CI; it adds a test document.
set -euo pipefail
: "${APP_PASSWORD:?}"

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

login() {
    curl -fsS -o /dev/null -c "$WORK/cookies" --data-urlencode "password=$APP_PASSWORD" "$BASE/login"
}

echo "Checking that the app is closed to the network..."
LAN_ADDRESS="$(hostname -I | awk '{print $1}')"
[ -n "$LAN_ADDRESS" ] || { echo "FAIL: no network address to test" >&2; exit 1; }
if curl -s -o /dev/null --connect-timeout 5 "http://$LAN_ADDRESS:3000/health"; then
    echo "FAIL: the app answers on $LAN_ADDRESS" >&2
    exit 1
fi
if (exec 3<>/dev/tcp/127.0.0.1/5432) 2>/dev/null; then
    echo "FAIL: other programs on this computer can reach the database" >&2
    exit 1
fi

echo "Checking that the data needs a password..."
CODE="$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/overview")"
[ "$CODE" = 401 ] || { echo "FAIL: expected 401 without a password, got $CODE" >&2; exit 1; }
login

echo "Uploading a test invoice..."
printf '{"filename":"invoice.txt","contentBase64":"%s"}' "$(base64 -w0 "$WORK/invoice.txt")" > "$WORK/body.json"
curl -fsS -b "$WORK/cookies" -H 'Content-Type: application/json' --data-binary "@$WORK/body.json" "$BASE/api/upload/document" > "$WORK/upload.json"
cat "$WORK/upload.json"; echo
grep -q '"asn":1,' "$WORK/upload.json" || { echo "FAIL: expected the first document in an empty archive" >&2; exit 1; }
grep -q '"decision":"PAY"' "$WORK/upload.json" || { echo "FAIL: the invoice check did not approve the invoice" >&2; exit 1; }

echo "Uploading a PDF with a QR code..."
printf '{"filename":"qr-invoice.pdf","contentBase64":"%s"}' "$(base64 -w0 test/files/qr-invoice.pdf)" > "$WORK/body.json"
curl -fsS -b "$WORK/cookies" -H 'Content-Type: application/json' --data-binary "@$WORK/body.json" "$BASE/api/upload/document" > "$WORK/qr.json"
cat "$WORK/qr.json"; echo
# Fields that could not be read are listed under "unchecked".
grep -q '"unchecked":\[' "$WORK/qr.json" && ! grep -q '"unchecked":\[[^]]*"QR"' "$WORK/qr.json" || { echo "FAIL: the QR code in the PDF was not read" >&2; exit 1; }

echo "Putting a photo into the scan folder..."
cp test/files/qr-invoice.jpg scans/smoke-test.jpg
for _ in $(seq 30); do
    [ -f scans/done/smoke-test.jpg ] && break
    sleep 2
done
[ -f scans/done/smoke-test.jpg ] || { echo "FAIL: the scan was not imported" >&2; exit 1; }
curl -fsS -b "$WORK/cookies" "$BASE/api/documents/3/file" | cmp - test/files/qr-invoice.jpg || { echo "FAIL: the scan is not in the archive" >&2; exit 1; }

curl -fsS -b "$WORK/cookies" "$BASE/api/documents/3/text" | grep -q 'Rechnungsnummer' || { echo "FAIL: the text in the photo was not recognised" >&2; exit 1; }

echo "Uploading a large scan with four pages..."
docker compose cp test/files/qr-invoice.pdf app:/tmp/page.pdf
docker compose cp deploy/raspi/make_scan.mjs app:/tmp/make_scan.mjs
docker compose exec -T app node /tmp/make_scan.mjs /tmp/page.pdf /tmp/scan.pdf
docker compose cp app:/tmp/scan.pdf "$WORK/scan.pdf"
ls -l "$WORK/scan.pdf"
curl -fsS -b "$WORK/cookies" -H 'Content-Type: application/octet-stream' -H 'X-Document: %7B%22filename%22%3A%22scan.pdf%22%7D' \
    --data-binary "@$WORK/scan.pdf" -w '\nread in %{time_total} seconds\n' "$BASE/api/upload/document"
curl -fsS -b "$WORK/cookies" "$BASE/api/documents/4/text" > "$WORK/scan.json"
# The first page of the sample is a work report. grep fails when nothing is found.
FOUND="$({ grep -o 'Arbeitsrapport' "$WORK/scan.json" || true; } | wc -l)"
[ "$FOUND" = 4 ] || { echo "FAIL: text was recognised on $FOUND of 4 pages" >&2; docker compose logs --tail 20 app >&2; exit 1; }

echo "Replacing the app container..."
docker compose up -d --force-recreate --no-deps --wait --wait-timeout 120 app
login
curl -fsS -b "$WORK/cookies" "$BASE/api/documents/1/file" > "$WORK/after.txt"
cmp "$WORK/invoice.txt" "$WORK/after.txt" || { echo "FAIL: the document changed or was lost" >&2; exit 1; }

echo "Deleting the invoice and restoring it from the backup..."
curl -fsS -b "$WORK/cookies" -X POST "$BASE/api/backup"; echo
curl -fsS -b "$WORK/cookies" -X DELETE "$BASE/api/documents/1"; echo
curl -fsS -b "$WORK/cookies" -X DELETE "$BASE/api/trash/1?early=yes"; echo
CODE="$(curl -s -o /dev/null -w '%{http_code}' -b "$WORK/cookies" "$BASE/api/documents/1/file")"
[ "$CODE" = 404 ] || { echo "FAIL: the deleted invoice is still there" >&2; exit 1; }
docker compose stop app
docker compose run --rm -T app node src/cli/restore.ts latest --yes
docker compose up -d --no-deps --wait --wait-timeout 120 app
login
curl -fsS -b "$WORK/cookies" "$BASE/api/documents/1/file" > "$WORK/restored.txt"
cmp "$WORK/invoice.txt" "$WORK/restored.txt" || { echo "FAIL: the backup did not bring the invoice back" >&2; exit 1; }
curl -fsS -b "$WORK/cookies" "$BASE/api/audit" | grep -q '"problems":\[\]' || { echo "FAIL: the restored history has errors" >&2; exit 1; }

echo "OK: the document survived"
docker stats --no-stream --format '{{.Name}} {{.MemUsage}}'
