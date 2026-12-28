*> Fixed 100-byte batch record layout shared across TypeScript formatter and COBOL batch settle.
01 BATCH-RECORD.
   05 BR-REC-TYPE           PIC X(01).
      88 BR-IS-OPEN         VALUE "O".
      88 BR-IS-TX           VALUE "T".
      88 BR-IS-CLOSE        VALUE "C".
   05 BR-PAYLOAD            PIC X(99).

01 BATCH-BAL-REC REDEFINES BATCH-RECORD.
   05 FILLER                PIC X(01).
   05 BBR-IBAN              PIC X(21).
   05 BBR-CURRENCY          PIC X(03).
   05 BBR-SIGN              PIC X(01).
      88 BBR-CRDT           VALUE "+".
      88 BBR-DBIT           VALUE "-".
   05 BBR-AMT               PIC 9(13)V99.
   05 BBR-DATE              PIC X(08).
   05 FILLER                PIC X(51).

01 BATCH-TX-REC REDEFINES BATCH-RECORD.
   05 FILLER                PIC X(01).
   05 BTR-REF               PIC X(24).
   05 BTR-DIR               PIC X(04).
      88 BTR-IS-CRDT        VALUE "CRDT".
      88 BTR-IS-DBIT        VALUE "DBIT".
   05 BTR-CURRENCY          PIC X(03).
   05 BTR-AMT               PIC 9(13)V99.
   05 BTR-DATE              PIC X(08).
   05 BTR-STATUS            PIC X(01).
      88 BTR-BOOKED         VALUE "B".
      88 BTR-PENDING        VALUE "P".
   05 BTR-QRR               PIC X(27).
   05 FILLER                PIC X(17).
