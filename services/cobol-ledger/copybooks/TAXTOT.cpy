*> Totals for one account or one currency. The including program sets the
*> prefix, for example COPY "TAXTOT.cpy" REPLACING ==:T:== BY ==ACC==.
01 :T:-TOTALS.
   05 :T:-ENTRIES           PIC S9(09) COMP-3 VALUE 0.
   05 :T:-IN                PIC S9(13)V99 COMP-3 VALUE 0.
   05 :T:-OUT               PIC S9(13)V99 COMP-3 VALUE 0.
   05 :T:-MISSING           PIC S9(09) COMP-3 VALUE 0.
   05 :T:-MISSING-AMT       PIC S9(13)V99 COMP-3 VALUE 0.
