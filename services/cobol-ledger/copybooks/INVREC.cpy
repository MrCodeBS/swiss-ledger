*> Fixed 220-byte invoice record layout for deterministic AP triage (pay / not_pay).
01 INVOICE-RECORD.
   05 INV-ID                PIC X(16).
   05 INV-NUMBER            PIC X(20).
   05 INV-VENDOR-UID        PIC X(12).
   05 INV-IBAN              PIC X(34).
   05 INV-CURRENCY          PIC X(03).
   05 INV-SUBTOTAL          PIC 9(13)V99.
   05 INV-VAT               PIC 9(13)V99.
   05 INV-TOTAL             PIC 9(13)V99.
   05 INV-ISSUE-DATE        PIC X(08).
   05 INV-DUE-DATE          PIC X(08).
   05 INV-HAS-QR            PIC X(01).
      88 INV-QR-PRESENT     VALUE "Y".
      88 INV-QR-ABSENT      VALUE "N".
   05 INV-QR-IBAN           PIC X(21).
   05 INV-QR-TOTAL          PIC 9(13)V99.
   05 INV-QRR               PIC X(27).
   05 FILLER                PIC X(10).
