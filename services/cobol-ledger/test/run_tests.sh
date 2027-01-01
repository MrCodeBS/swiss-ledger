#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
BIN_DIR="$ROOT_DIR/bin"
TEST_DIR="$ROOT_DIR/test"
TMP_OUT="$(mktemp)"
TMP_TRIAGE="$(mktemp)"
TMP_CAT="$(mktemp)"
TMP_DMS="$(mktemp)"
rm -f "$TMP_CAT"
trap 'rm -f "$TMP_OUT" "$TMP_TRIAGE" "$TMP_CAT" "$TMP_DMS"' EXIT

# Name the failed check and show what the programs wrote. Sections that expect
# a non-zero exit code run under "set +e" and are not reported.
report_failure() {
    case "$-" in *e*) ;; *) return 0 ;; esac
    echo "FAILED at run_tests.sh line $1: $2" >&2
    for f in "$TMP_OUT" "$TMP_TRIAGE" "$TMP_CAT" "$TMP_DMS"; do
        if [ -s "$f" ]; then echo "--- $f" >&2; cat -A "$f" >&2; fi
    done
    for v in rollup_out tax_out housing_out letter_out util_out word_out hint_out tags_out; do
        if [ -n "${!v:-}" ]; then echo "--- $v" >&2; echo "${!v}" >&2; fi
    done
}
trap 'report_failure "$LINENO" "$BASH_COMMAND"' ERR

out_valid="$(printf '210000000003139471430009017\n' | "$BIN_DIR/qr_mod10")"
if [ "$out_valid" != "VALID" ]; then
    echo "Expected VALID for SIX test vector, got: $out_valid" >&2
    exit 1
fi

set +e
out_invalid="$(printf '210000000003139471430009018\n' | "$BIN_DIR/qr_mod10")"
rc_invalid=$?
set -e
if [ "$rc_invalid" -eq 0 ] || [ "$out_invalid" != "INVALID|7" ]; then
    echo "Expected INVALID|7 for tampered QRR, got ($rc_invalid): $out_invalid" >&2
    exit 1
fi

rollup_out="$(printf 'OPEN|4250.00\nDBIT|342.80\nDBIT|64.50\nCLOSE|3842.70\n' | "$BIN_DIR/ledger_rollup")"
echo "$rollup_out" | grep -q "STATUS=BALANCED"

"$BIN_DIR/batch_settle" "$TEST_DIR/sample_batch.dat" "$TMP_OUT"
grep -q "COMPUTED_CLOSE=3842.70" "$TMP_OUT"
grep -q "DUPLICATES_SKIPPED=0" "$TMP_OUT"
grep -q "INVALID_QRR=0" "$TMP_OUT"
grep -q "STATUS=BALANCED" "$TMP_OUT"

set +e
"$BIN_DIR/batch_settle" "$TEST_DIR/sample_batch_dup.dat" "$TMP_OUT"
rc_dup=$?
set -e
if [ "$rc_dup" -ne 4 ]; then
    echo "Expected RC=4 (RC-WARN) on duplicate batch ref, got: $rc_dup" >&2
    exit 1
fi
grep -q "COMPUTED_CLOSE=3842.70" "$TMP_OUT"
grep -q "DUPLICATES_SKIPPED=1" "$TMP_OUT"
grep -q "STATUS=BALANCED" "$TMP_OUT"

set +e
"$BIN_DIR/batch_settle" "$TEST_DIR/does_not_exist.dat" "$TMP_OUT" >/dev/null 2>&1
rc_missing=$?
set -e
if [ "$rc_missing" -ne 12 ]; then
    echo "Expected RC=12 (RC-IO-ERR) on missing batch file, got: $rc_missing" >&2
    exit 1
fi

set +e
"$BIN_DIR/invoice_triage" "$TEST_DIR/sample_invoices.dat" "$TEST_DIR/sample_blacklist.dat" "$TEST_DIR/sample_paid.dat" "$TMP_TRIAGE"
rc_triage=$?
set -e
if [ "$rc_triage" -ne 8 ]; then
    echo "Expected RC=8 (RC-MISMATCH) for mixed triage batch, got: $rc_triage" >&2
    exit 1
fi
grep -q "DECISION|INV-001|PAY|OK|REREAD=N" "$TMP_TRIAGE"
grep -q "DECISION|INV-002|NOT_PAY|INVALID_IBAN|REREAD=Y" "$TMP_TRIAGE"
grep -q "DECISION|INV-003|NOT_PAY|INVALID_UID|REREAD=Y" "$TMP_TRIAGE"
grep -q "DECISION|INV-004|NOT_PAY|VAT_MATH_MISMATCH|REREAD=N" "$TMP_TRIAGE"
grep -q "DECISION|INV-005|NOT_PAY|QR_TEXT_MISMATCH|REREAD=N" "$TMP_TRIAGE"
grep -q "DECISION|INV-006|NOT_PAY|BLACKLISTED|REREAD=N" "$TMP_TRIAGE"
grep -q "PAY_COUNT=1" "$TMP_TRIAGE"
grep -q "NOT_PAY_COUNT=5" "$TMP_TRIAGE"
grep -q "REREAD_COUNT=2" "$TMP_TRIAGE"

set +e
"$BIN_DIR/invoice_triage" "$TEST_DIR/missing_inv.dat" "$TEST_DIR/sample_blacklist.dat" "$TEST_DIR/sample_paid.dat" "$TMP_TRIAGE" >/dev/null 2>&1
rc_triage_io=$?
set -e
if [ "$rc_triage_io" -ne 12 ]; then
    echo "Expected RC=12 (RC-IO-ERR) on missing invoices file, got: $rc_triage_io" >&2
    exit 1
fi

"$BIN_DIR/dms_catalog" INGEST "$TEST_DIR/sample_docs_in.dat" "$TMP_CAT" "$TMP_DMS"
grep -q "BRAND=SINGH GLOBAL" "$TMP_DMS"
grep -q "INGESTED=3" "$TMP_DMS"
grep -q "LAST_ASN=000003" "$TMP_DMS"

set +e
"$BIN_DIR/dms_catalog" INGEST "$TEST_DIR/sample_docs_in.dat" "$TMP_CAT" "$TMP_DMS"
rc_dms_dup=$?
set -e
if [ "$rc_dms_dup" -ne 4 ]; then
    echo "Expected RC=4 on repeat DMS ingest, got: $rc_dms_dup" >&2
    exit 1
fi
grep -q "DUPLICATES_SKIPPED=3" "$TMP_DMS"

"$BIN_DIR/dms_catalog" SEARCH "$TMP_CAT" "EWZ" "$TMP_DMS"
grep -q "MATCH_COUNT=1" "$TMP_DMS"
grep -q "TOTAL_AMOUNT=342.80" "$TMP_DMS"

"$BIN_DIR/dms_catalog" MATCH "$TMP_CAT" "$TEST_DIR/sample_batch.dat" "$TMP_DMS"
grep -q "LINK|ASN=000002|TX=ZKB-REF-20261104-8812|STRATEGY=EXACT_QRR|CONF=1.000" "$TMP_DMS"
grep -q "LINK|ASN=000001|TX=ZKB-REF-20261109-9941|STRATEGY=AMOUNT_DATE|CONF=0.850" "$TMP_DMS"
grep -q "LINKED_COUNT=2" "$TMP_DMS"

tax_out="$(printf 'FILENAME|scan-01.pdf\nDATE|2026-11-15\nSteueramt der Stadt Zuerich\nSteuererklaerung 2026\nFrist 31.03.2027\n' | "$BIN_DIR/doc_classify")"
echo "$tax_out" | grep -q "CATEGORY=TAX"
echo "$tax_out" | grep -q "SENDER=Steueramt"
echo "$tax_out" | grep -q "TAGS=.*action-required"
echo "$tax_out" | grep -q "ARCHIVE_DIR=2026/TAX"

housing_out="$(printf 'FILENAME|rent.pdf\nDATE|2026-11-01\nWincasa AG Nebenkostenabrechnung Mietwohnung\n' | "$BIN_DIR/doc_classify")"
echo "$housing_out" | grep -q "CATEGORY=HOUSING"
echo "$housing_out" | grep -q "SENDER=Wincasa AG"

statutes_out="$(printf 'FILENAME|scan-02.pdf\nDATE|2026-11-15\nStatuten der Muster Beispiel GmbH\nStammkapital CHF 20000\n' | "$BIN_DIR/doc_classify")"
echo "$statutes_out" | grep -q "CATEGORY=COMPANY"
echo "$statutes_out" | grep -q "ARCHIVE_DIR=2026/COMPANY"

diploma_out="$(printf 'FILENAME|scan-03.pdf\nDATE|2026-11-15\nZertifikat\nHans Muster hat den Kurs erfolgreich abgeschlossen\n' | "$BIN_DIR/doc_classify")"
echo "$diploma_out" | grep -q "CATEGORY=CERTIFICATE"

letter_out="$(printf 'FILENAME|note.txt\nDATE|2026-11-02\nGuten Tag Vielen Dank fuer Ihren Besuch.\n' | "$BIN_DIR/doc_classify")"
echo "$letter_out" | grep -q "CATEGORY=LETTER"

# Each keyword group scores once: repeated invoice words must not outvote the utility.
util_out="$(printf 'DATE|2026-11-02\nSwisscom Mobilfunk Rechnung Rechnung Rechnungsnummer 5 MWST 8.1\n' | "$BIN_DIR/doc_classify")"
echo "$util_out" | grep -q "CATEGORY=UTILITIES"

# Short names match whole words only (UBS in Substanz, ARZT in Schwarztor).
word_out="$(printf 'DATE|2026-11-02\nSubstanz am Schwarztor, Kunststoffs, privater Brief\n' | "$BIN_DIR/doc_classify")"
echo "$word_out" | grep -q "CATEGORY=LETTER"
echo "$word_out" | grep -q "^SENDER= *$"

hint_out="$(printf 'DATE|2026-11-02\nHINT|INVOICE\nGuten Tag\n' | "$BIN_DIR/doc_classify")"
echo "$hint_out" | grep -q "CATEGORY=INVOICE"

tags_out="$(printf 'DATE|2026-11-02\nQRR|210000000003139471430009017\nEinwohnerkontrolle Spende Frist Kuendigung\n' | "$BIN_DIR/doc_classify")"
echo "$tags_out" | grep -q "TAGS=2026,government,qr-bill,tax-deductible,action-required,cancellation$"

# Insurance: yearly premiums per currency, in a fixed order.
ins_out="$(printf 'PREMIUM|EUR|QUARTER|10.00\nPREMIUM|CHF|MONTH|312.05\nPREMIUM|CHF|YEAR|312.40\nPREMIUM|CHF|HALF_YEAR|50.00\n' | "$BIN_DIR/insurance_calc")"
[ "$ins_out" = "$(printf 'YEARLY|CHF|4157.00\nYEARLY|EUR|40.00')" ] || { echo "Unexpected yearly premiums: $ins_out" >&2; exit 1; }

# Insurance: the last day a cancellation may arrive.
check_notice() {
    local got
    got="$(printf 'NOTICE|%s|%s\n' "$1" "$2" | "$BIN_DIR/insurance_calc")"
    [ "$got" = "CANCEL_BY|$3" ] || { echo "Notice $1 minus $2 months: expected $3, got: $got" >&2; exit 1; }
}
check_notice 2026-12-31 3 2026-09-30
check_notice 2027-01-01 3 2026-09-30
check_notice 2027-05-31 3 2027-02-28
check_notice 2028-05-31 3 2028-02-29
check_notice 2027-06-15 3 2027-03-15
check_notice 2027-02-28 1 2027-01-31
check_notice 2027-03-30 1 2027-02-28
check_notice 2027-06-30 12 2026-06-30

# A weekend moves to the Friday before: Saturday, Sunday and a Tuesday that stays.
for row in 2030-12-31:1:2030-11-29 2029-12-31:3:2029-09-28 2027-12-31:1:2027-11-30; do
    IFS=: read -r end months expected <<< "$row"
    got="$(printf 'WORKDAY|%s|%s\n' "$end" "$months" | "$BIN_DIR/insurance_calc")"
    [ "$got" = "CANCEL_BY|$expected" ] || { echo "Workday $end minus $months months: expected $expected, got: $got" >&2; exit 1; }
done

# Wrong input is refused instead of giving a plausible but wrong answer.
for bad in 'NOTICE|2027-02-30|3' 'NOTICE|2027-06-30|0' 'NOTICE|2027-06-30|13' 'NOTICE|2027-06-30|-3' 'NOTICE|30.06.2027|3' \
    'PREMIUM|GBP|YEAR|10.00' 'PREMIUM|CHF|WEEK|10.00' 'PREMIUM|CHF|MONTH|9999999999999.99' 'PREMIUM|CHF|YEAR|abc' 'OTHER|1'; do
    set +e
    bad_out="$(printf '%s\n' "$bad" | "$BIN_DIR/insurance_calc")"
    rc_ins=$?
    set -e
    if [ "$rc_ins" -eq 0 ] || ! echo "$bad_out" | grep -q '^ERROR|'; then
        echo "Expected an error for $bad, got RC=$rc_ins: $bad_out" >&2
        exit 1
    fi
done

# Tax year: only booked entries of the year count. Totals per account and currency.
tax_year_in='YEAR|2026
TX|1|2026-03-01|BOOKED|DBIT|CH93|CHF|50.00|0
TX|2|2025-12-31|BOOKED|DBIT|CH93|CHF|999.00|0
TX|3|2026-04-01|PENDING|DBIT|CH93|CHF|999.00|0
TX|4|2026-01-02|BOOKED|DBIT|CH11|EUR|20.10|0
TX|5|2026-03-25|BOOKED|CRDT|CH93|CHF|7000.00|0
TX|6|2026-12-31|BOOKED|DBIT|CH93|CHF|80.05|2
TX|7|2026-01-01|BOOKED|DBIT|CH11|CHF|1.00|0'
tax_year_want='MISSING|7
ACCOUNT|CHF|CH11|1|0.00|1.00|1|1.00
MISSING|1
ACCOUNT|CHF|CH93|3|7000.00|130.05|1|50.00
CURRENCY|CHF|4|7000.00|131.05|2|51.00
MISSING|4
ACCOUNT|EUR|CH11|1|0.00|20.10|1|20.10
CURRENCY|EUR|1|0.00|20.10|1|20.10
END|5'
tax_year_out="$(printf '%s\n' "$tax_year_in" | "$BIN_DIR/tax_year")"
[ "$tax_year_out" = "$tax_year_want" ] || { echo "Unexpected tax-year totals:" >&2; echo "$tax_year_out" >&2; exit 1; }
[ "$(printf 'YEAR|2026\n' | "$BIN_DIR/tax_year")" = "END|0" ] || { echo "Expected END|0 for a year without entries" >&2; exit 1; }

for bad in 'TX|1|2026-03-01|BOOKED|DBIT|CH93|CHF|50.00|0' $'YEAR|2026\nTX|1|2026-03-01|BOOKED|OTHER|CH93|CHF|50.00|0' \
    $'YEAR|2026\nTX|1|2026-03-01|BOOKED|DBIT|CH93|CHF|x|0' $'YEAR|2026\nTX|1|2026-03-01|BOOKED|DBIT|CH93|CHF|50.00|' \
    $'YEAR|2026\nTX|1|2026-03-01|BOOKED|DBIT|CH93|CHF|9999999999999.99|0\nTX|2|2026-03-01|BOOKED|DBIT|CH93|CHF|1.00|0'; do
    set +e
    bad_out="$(printf '%s\n' "$bad" | "$BIN_DIR/tax_year")"
    rc_tax=$?
    set -e
    if [ "$rc_tax" -eq 0 ] || ! echo "$bad_out" | grep -q '^ERROR|'; then
        echo "Expected an error for $bad, got RC=$rc_tax: $bad_out" >&2
        exit 1
    fi
done

# Audit log: numbers without gaps, checksums that match, and an optional checkpoint.
hash_a="$(printf 'a%.0s' {1..64})"
hash_b="$(printf 'b%.0s' {1..64})"
check_audit() {
    local got rc=0
    got="$(printf '%s\n' "$1" | "$BIN_DIR/audit_check")" || rc=$?
    [ "$got" = "$2" ] && [ "$rc" -eq "$3" ] || { echo "Audit check: expected RC=$3 and $2, got RC=$rc and $got" >&2; exit 1; }
}
check_audit "ENTRY|1|$hash_a|$hash_a
ENTRY|2|$hash_b|$hash_b" 'END|2|0' 0
check_audit "CHECKPOINT|2|$hash_b
ENTRY|1|$hash_a|$hash_a
ENTRY|2|$hash_b|$hash_b" 'END|2|0' 0
check_audit "ENTRY|1|$hash_a|$hash_b
ENTRY|4|$hash_a|$hash_b
ENTRY|5|$hash_a|$hash_a" 'PROBLEM|1|CHANGED
PROBLEM|4|GAP
END|3|2' 4
check_audit "CHECKPOINT|2|$hash_b
ENTRY|1|$hash_a|$hash_a
ENTRY|2|$hash_a|$hash_a" 'PROBLEM|2|CHECKPOINT
END|2|1' 4
check_audit "CHECKPOINT|9|$hash_b" 'PROBLEM|9|CHECKPOINT
END|0|1' 4
check_audit '' 'END|0|0' 0
check_audit "ENTRY|x|$hash_a|$hash_a" 'ERROR|NUMBER' 8
check_audit "ENTRY|1|$hash_a|" 'ERROR|CHECKSUM' 8
check_audit "OTHER|1" 'ERROR|UNKNOWN_LINE' 8

check_retention() {
    local got rc=0
    got="$(printf '%s\n' "$1" | "$BIN_DIR/retention_check")" || rc=$?
    [ "$got" = "$2" ] && [ "$rc" -eq "$3" ] || { echo "Retention check: expected RC=$3 and $2, got RC=$rc and $got" >&2; exit 1; }
}
check_retention 'TODAY|2026-12-31
DOC|1|2016-01-01|INVOICE|10810
DOC|2|2015-12-31|INVOICE|10810
DOC|3|2024-02-29|LETTER|0
DOC|4|2024-02-29|LETTER|5' 'KEEP|1|2026-12-31
FREE|2
FREE|3
KEEP|4|2034-12-31
END|4' 0
check_retention 'TODAY|2026-12-31
DOC|1|1998-07-01|CERTIFICATE|0
DOC|2|2001-03-15|COMPANY|0' 'ALWAYS|1
ALWAYS|2
END|2' 0
check_retention 'TODAY|2026-12-31' 'END|0' 0
check_retention 'TODAY|2026-02-29' 'ERROR|DATE' 8
check_retention 'DOC|1|2016-01-01|INVOICE|1' 'ERROR|NO_TODAY' 8
check_retention 'TODAY|2026-12-31
DOC|1|2016-1-01|INVOICE|1' 'ERROR|DATE' 8
check_retention 'TODAY|2026-12-31
DOC|1|2016-01-01|INVOICE|' 'ERROR|AMOUNT' 8

# Open bills: days left and totals per currency.
check_bills() {
    local got rc=0
    got="$(printf '%s\n' "$1" | "$BIN_DIR/open_bills")" || rc=$?
    [ "$got" = "$2" ] && [ "$rc" -eq "$3" ] || { echo "Open bills: expected RC=$3 and $2, got RC=$rc and $got" >&2; exit 1; }
}
check_bills 'TODAY|2026-12-29
BILL|1|CHF|59.00|2026-12-28
BILL|2|CHF|100.05|2026-12-29
BILL|3|EUR|1.00|
BILL|4|CHF|0.01|2027-03-01' 'DUE|1|-1
DUE|2|0
NODATE|3
DUE|4|62
TOTAL|CHF|3|159.06|1|59.00
TOTAL|EUR|1|1.00|0|0.00
END|4' 0
check_bills 'TODAY|2026-12-29' 'END|0' 0
check_bills 'BILL|1|CHF|59.00|2026-12-28' 'ERROR|NO_TODAY' 8
check_bills 'TODAY|2026-12-29
BILL|1|CHF|59.00|2026-02-29' 'ERROR|DATE' 8
check_bills 'TODAY|2026-12-29
BILL|1|GBP|59.00|' 'ERROR|CURRENCY' 8
check_bills 'TODAY|2026-12-29
BILL|1|CHF|x|' 'ERROR|AMOUNT' 8

# Payments: accounts, references, repeated payments, days and control totals.
check_payments() {
    local got rc=0
    got="$(printf '%s\n' "$1" | "$BIN_DIR/payment_check")" || rc=$?
    [ "$got" = "$2" ] && [ "$rc" -eq "$3" ] || { echo "Payments: expected RC=$3 and $2, got RC=$rc and $got" >&2; exit 1; }
}
check_payments 'TODAY|2026-12-29
PAY|1|CHF|59.00|CH4431999123000889012|QRR|210000000003139471430009017|2027-01-09
PAY|2|CHF|59.00|CH4431999123000889012|QRR|210000000003139471430009017|
PAY|3|CHF|0.05|CH9300762011623852957|SCOR|RF18539007547034|2027-01-10
PAY|4|EUR|1.01|LI21088100002324013AA|NON||2026-12-01
PAY|5|CHF|1.00|CH9300762011623852958|NON||
PAY|6|CHF|1.00|CH4431999123000889012|NON||
PAY|7|CHF|1.00|CH9300762011623852957|QRR|210000000003139471430009017|
PAY|8|CHF|1.00|CH9300762011623852957|SCOR|RF19539007547034|
PAY|9|USD|1.00|CH9300762011623852957|NON||
PAY|10|CHF|0.00|CH9300762011623852957|NON||
PAY|11|CHF|9999999999.99|CH9300762011623852957|NON||2027-01-07
PAY|12|CHF|10000000000.00|CH9300762011623852957|NON||' 'OK|1|2027-01-08
BAD|2|DUPLICATE
OK|3|2027-01-08
OK|4|2026-12-29
BAD|5|IBAN
BAD|6|NEEDS_QRR
BAD|7|NEEDS_QR_IBAN
BAD|8|REFERENCE
BAD|9|CURRENCY
BAD|10|AMOUNT
OK|11|2027-01-07
BAD|12|AMOUNT
TOTAL|CHF|3|10000000059.04
TOTAL|EUR|1|1.01
END|4|10000000060.05' 0
check_payments 'TODAY|2026-12-29' 'END|0|0.00' 0
check_payments 'PAY|1|CHF|1.00|CH9300762011623852957|NON||' 'ERROR|NO_TODAY' 8
check_payments 'TODAY|2026-12-29
PAY|1|CHF|x|CH9300762011623852957|NON||' 'ERROR|AMOUNT' 8
check_payments 'TODAY|2026-12-29
PAY|1|CHF|1.00|CH9300762011623852957|NON||2027-02-29' 'ERROR|DATE' 8

# Policies: renewals, bills and amounts that cannot be right.
check_policy() {
    local got rc=0
    got="$(printf '%s\n' "$1" | "$BIN_DIR/policy_check")" || rc=$?
    [ "$got" = "$2" ] && [ "$rc" -eq "$3" ] || { echo "Policy check: expected RC=$3 and $2, got RC=$rc and $got" >&2; exit 1; }
}
check_policy 'POLICY|1|12345678|MUSTER AG|HOUSEHOLD|2027-12-31
POLICY|2||ANDERE AG|LEGAL|
DOC|1|POLICY|12345678|MUSTER AG|HOUSEHOLD|2028-12-31
DOC|2|POLICY|12345678|MUSTER AG|HOUSEHOLD|2027-12-31
DOC|3|BILL|12345678|MUSTER AG|OTHER|
DOC|4|POLICY||ANDERE AG|LEGAL|2028-12-31
DOC|5|POLICY|99999999|MUSTER AG|HOUSEHOLD|2028-12-31' 'RENEWAL|1|1
SAME|2|1
BILL|3|1
MAYBE|4|2
NEW|5
END|5' 0
check_policy 'POLICY|1|12345678|MUSTER AG|HOUSEHOLD|2027-12-31
POLICY|2|11111111|MUSTER AG|VEHICLE|
POLICY|3|22222222|MUSTER AG|VEHICLE|
DOC|1|POLICY|99999999|FREMD AG|HOUSEHOLD|2028-12-31
DOC|2|POLICY|99999999|FREMD AG|VEHICLE|
DOC|3|BILL|99999999|FREMD AG|HOUSEHOLD|' 'SWITCH|1|1
NEW|2
NEW|3
END|3' 0
check_policy 'ITEM|1|200000|20000
ITEM|2|20000|200000
ITEM|3||20000' 'OK|1
CHECK|2
OK|3
END|3' 0
check_policy 'ITEM|1|abc|' 'ERROR|AMOUNT' 8
check_policy 'DOC|1|LETTER|1|A|B|' 'ERROR|ROLE' 8
check_policy 'POLICY|1|1|A|B|2027-02-30' 'ERROR|DATE' 8
check_policy 'HELLO' 'ERROR|UNKNOWN_LINE' 8

# Spending: totals per currency, month (newest first) and category.
check_spending() {
    local got rc=0
    got="$(printf '%s\n' "$1" | "$BIN_DIR/spend_month")" || rc=$?
    [ "$got" = "$2" ] && [ "$rc" -eq "$3" ] || { echo "Spending: expected RC=$3 and $2, got RC=$rc and $got" >&2; exit 1; }
}
check_spending 'TX|2026-10|DBIT|CHF|GROCERIES|50.00
TX|2026-11|DBIT|CHF|HOUSING|2150.00
TX|2026-11|DBIT|CHF|GROCERIES|64.50
TX|2026-11|CRDT|CHF|OTHER|6850.00
TX|2026-11|DBIT|CHF|GROCERIES|10.05
TX|2026-11|DBIT|EUR|TRANSPORT|20.00' 'CATEGORY|CHF|2026-11|GROCERIES|2|74.55
CATEGORY|CHF|2026-11|HOUSING|1|2150.00
MONTH|CHF|2026-11|6850.00|2224.55
CATEGORY|CHF|2026-10|GROCERIES|1|50.00
MONTH|CHF|2026-10|0.00|50.00
CATEGORY|EUR|2026-11|TRANSPORT|1|20.00
MONTH|EUR|2026-11|0.00|20.00
END|6' 0
check_spending 'TX|2026-13|DBIT|CHF|OTHER|1.00' 'ERROR|MONTH' 8
check_spending 'TX|2026-11|OUT|CHF|OTHER|1.00' 'ERROR|DIRECTION' 8
check_spending 'TX|2026-11|DBIT|CHF|OTHER|x' 'ERROR|AMOUNT' 8

# Running balance: every balance must follow from the row before.
check_balance() {
    local got rc=0
    got="$(printf '%s\n' "$1" | "$BIN_DIR/running_balance")" || rc=$?
    [ "$got" = "$2" ] && [ "$rc" -eq "$3" ] || { echo "Balance: expected RC=$3 and $2, got RC=$rc and $got" >&2; exit 1; }
}
check_balance 'ROW|200.00|250.00
ROW|-12.50|237.50
ROW|-300.00|-62.50' 'OPENING|50.00
CLOSING|-62.50
END|3' 0
check_balance 'ROW|1.00|1.00
ROW|-0.01|0.98
ROW|1.00|9.00' 'OPENING|0.00
CLOSING|9.00
BREAK|2
END|3' 0
check_balance 'ROW|x|1.00' 'ERROR|AMOUNT' 8
check_balance 'ROW|1.00' 'ERROR|BALANCE' 8

# Running costs: regular payments, and what they add up to.
check_costs() {
    local got rc=0
    got="$(printf '%s\n' "$1" | "$BIN_DIR/running_costs")" || rc=$?
    [ "$got" = "$2" ] && [ "$rc" -eq "$3" ] || { echo "Running costs: expected RC=$3 and $2, got RC=$rc and $got" >&2; exit 1; }
}
check_costs 'ASOF|2026-12-29
PAY|1|2026-10-01|18.90
PAY|1|2026-11-02|18.90
PAY|1|2026-12-01|20.90
PAY|2|2026-11-01|50.00
PAY|2|2026-12-01|50.00
PAY|3|2025-03-03|185.00
PAY|3|2026-03-02|185.00' 'COST|1|MONTH|Y|20.90|250.80
COST|3|YEAR|N|185.00|185.00
END|8' 0
check_costs 'FIXED|CHF|MONTH|18.90
FIXED|EUR|YEAR|10.00
FIXED|CHF|YEAR|185.00' 'TOTAL|CHF|34.32|411.80
TOTAL|EUR|0.83|10.00
END|3' 0
check_costs 'PAY|1|2026-10-01|18.90' 'ERROR|ASOF' 8
check_costs 'ASOF|2026-02-30' 'ERROR|DATE' 8
check_costs 'ASOF|2026-12-29
PAY|1|2026-10-02|1.00
PAY|1|2026-10-01|1.00' 'ERROR|ORDER' 8
check_costs 'FIXED|CHF|WEEK|1.00' 'ERROR|INTERVAL' 8

echo "cobol-ledger tests passed"
