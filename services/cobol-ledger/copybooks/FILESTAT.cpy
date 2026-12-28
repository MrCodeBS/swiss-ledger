01 WS-FILE-STATUSES.
   05 WS-IN-STATUS          PIC X(02) VALUE "00".
      88 IN-OK              VALUE "00".
      88 IN-EOF             VALUE "10".
      88 IN-NOT-FOUND       VALUE "35".
   05 WS-OUT-STATUS         PIC X(02) VALUE "00".
      88 OUT-OK             VALUE "00".

01 WS-RC-CODES.
   05 RC-OK                 PIC S9(4) COMP VALUE 0.
   05 RC-WARN               PIC S9(4) COMP VALUE 4.
   05 RC-MISMATCH           PIC S9(4) COMP VALUE 8.
   05 RC-IO-ERR             PIC S9(4) COMP VALUE 12.
