       IDENTIFICATION DIVISION.
       PROGRAM-ID. LUHN-CHECK.

       DATA DIVISION.
       WORKING-STORAGE SECTION.
       01  WS-LEN                      PIC 9(2) VALUE 0.
       01  WS-IDX                      PIC 9(2) VALUE 0.
       01  WS-DIGIT                    PIC 9(2) VALUE 0.
       01  WS-SUM                      PIC 9(4) VALUE 0.
       01  WS-REM                      PIC 9(2) VALUE 0.
       01  WS-DOUBLE                   PIC 9(1) VALUE 0.
       01  WS-CHAR                     PIC X(1).

       LINKAGE SECTION.
       01  LK-PAN                      PIC X(19).
       01  LK-VALID                    PIC 9(1).

       PROCEDURE DIVISION USING LK-PAN LK-VALID.
           MOVE 0 TO LK-VALID
           MOVE 0 TO WS-LEN
           MOVE 0 TO WS-SUM
           MOVE 0 TO WS-DOUBLE

           PERFORM VARYING WS-IDX FROM 1 BY 1
               UNTIL WS-IDX > 19
               MOVE LK-PAN(WS-IDX:1) TO WS-CHAR
               IF WS-CHAR = SPACE
                   EXIT PERFORM
               END-IF
               IF WS-CHAR < "0" OR WS-CHAR > "9"
                   GOBACK
               END-IF
               ADD 1 TO WS-LEN
           END-PERFORM

           IF WS-LEN < 13 OR WS-LEN > 19
               GOBACK
           END-IF

           PERFORM VARYING WS-IDX FROM WS-LEN BY -1
               UNTIL WS-IDX < 1
               COMPUTE WS-DIGIT =
                   FUNCTION NUMVAL(LK-PAN(WS-IDX:1))
               IF WS-DOUBLE = 1
                   MULTIPLY WS-DIGIT BY 2 GIVING WS-DIGIT
                   IF WS-DIGIT > 9
                       SUBTRACT 9 FROM WS-DIGIT
                   END-IF
                   MOVE 0 TO WS-DOUBLE
               ELSE
                   MOVE 1 TO WS-DOUBLE
               END-IF
               ADD WS-DIGIT TO WS-SUM
           END-PERFORM

           COMPUTE WS-REM = FUNCTION MOD(WS-SUM, 10)
           IF WS-REM = 0
               MOVE 1 TO LK-VALID
           END-IF
           GOBACK.
