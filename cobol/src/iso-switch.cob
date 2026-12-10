       IDENTIFICATION DIVISION.
       PROGRAM-ID. ISO-SWITCH.

       ENVIRONMENT DIVISION.
       INPUT-OUTPUT SECTION.
       FILE-CONTROL.
           SELECT REQ-FILE ASSIGN TO WS-IN-PATH
               ORGANIZATION IS LINE SEQUENTIAL
               FILE STATUS IS WS-IN-STATUS.
           SELECT OUT-FILE ASSIGN TO WS-OUT-PATH
               ORGANIZATION IS LINE SEQUENTIAL
               FILE STATUS IS WS-OUT-STATUS.

       DATA DIVISION.
       FILE SECTION.
       FD  REQ-FILE.
       COPY "ISO8583-MSG.cpy".

       FD  OUT-FILE.
       COPY "SETTLEMENT-REC.cpy".

       WORKING-STORAGE SECTION.
       COPY "FEE-SCHEDULE.cpy".

       01  WS-IN-PATH                  PIC X(256) VALUE "requests.dat".
       01  WS-OUT-PATH                 PIC X(256) VALUE "settled.dat".
       01  WS-IN-STATUS                PIC XX VALUE "00".
       01  WS-OUT-STATUS               PIC XX VALUE "00".
       01  WS-EOF                      PIC 9(1) VALUE 0.
       01  WS-LUHN-OK                  PIC 9(1) VALUE 0.
       01  WS-PAN-LEN                  PIC 9(2) VALUE 0.
       01  WS-IDX                      PIC 9(2) VALUE 0.
       01  WS-TOTAL-FEES               PIC 9(12) COMP-3 VALUE 0.
       01  WS-NET-WORK                 PIC S9(12) COMP-3 VALUE 0.
       01  WS-NANOTON-WORK             PIC 9(18) COMP-3 VALUE 0.
       01  WS-MASKED-WORK              PIC X(19) VALUE SPACES.
       01  WS-LAST4-START              PIC 9(2) VALUE 0.

       PROCEDURE DIVISION.
           ACCEPT WS-IN-PATH FROM ARGUMENT-VALUE
           IF WS-IN-PATH = SPACES
               MOVE "requests.dat" TO WS-IN-PATH
           END-IF
           ACCEPT WS-OUT-PATH FROM ARGUMENT-VALUE
           IF WS-OUT-PATH = SPACES
               MOVE "settled.dat" TO WS-OUT-PATH
           END-IF

           OPEN INPUT REQ-FILE
           IF WS-IN-STATUS NOT = "00"
               DISPLAY "ERR: cannot open input " WS-IN-PATH
               STOP RUN RETURNING 1
           END-IF

           OPEN OUTPUT OUT-FILE
           IF WS-OUT-STATUS NOT = "00"
               DISPLAY "ERR: cannot open output " WS-OUT-PATH
               CLOSE REQ-FILE
               STOP RUN RETURNING 1
           END-IF

           PERFORM UNTIL WS-EOF = 1
               READ REQ-FILE
                   AT END
                       MOVE 1 TO WS-EOF
                   NOT AT END
                       PERFORM PROCESS-TX
               END-READ
           END-PERFORM

           CLOSE REQ-FILE
           CLOSE OUT-FILE
           STOP RUN RETURNING 0.

       PROCESS-TX.
           INITIALIZE SETTLEMENT-OUT-REC
           MOVE REQ-STAN        TO OUT-STAN
           MOVE REQ-RRN         TO OUT-RRN
           MOVE REQ-MERCHANT-ID TO OUT-MERCHANT-ID
           MOVE REQ-AMOUNT-CENTS TO OUT-GROSS-CENTS
           MOVE REQ-CURRENCY    TO OUT-CURRENCY
           MOVE REQ-TON-ADDRESS TO OUT-TON-ADDRESS

           IF REQ-MTI = "0100"
               MOVE "0110" TO OUT-MTI
           ELSE
               MOVE "0210" TO OUT-MTI
           END-IF

           PERFORM MASK-PAN
           MOVE WS-MASKED-WORK TO OUT-MASKED-PAN

           CALL "LUHN-CHECK" USING REQ-PAN WS-LUHN-OK
           IF WS-LUHN-OK = 0
               MOVE "14" TO OUT-RESP-CODE
               WRITE SETTLEMENT-OUT-REC
               EXIT PARAGRAPH
           END-IF

      *    Block high-risk gambling/unlicensed quasi-cash MCCs.
           IF REQ-MCC = 7995 OR REQ-MCC = 6211
               MOVE "57" TO OUT-RESP-CODE
               WRITE SETTLEMENT-OUT-REC
               EXIT PARAGRAPH
           END-IF

           IF REQ-AMOUNT-CENTS = 0
               MOVE "13" TO OUT-RESP-CODE
               WRITE SETTLEMENT-OUT-REC
               EXIT PARAGRAPH
           END-IF

           IF REQ-AMOUNT-CENTS > MAX-SINGLE-TX-CENTS
               MOVE "51" TO OUT-RESP-CODE
               WRITE SETTLEMENT-OUT-REC
               EXIT PARAGRAPH
           END-IF

           PERFORM COMPUTE-FEES-AND-TON
           IF WS-NET-WORK <= 0
               MOVE "05" TO OUT-RESP-CODE
               WRITE SETTLEMENT-OUT-REC
               EXIT PARAGRAPH
           END-IF

           MOVE "00" TO OUT-RESP-CODE
           MOVE WS-NET-WORK TO OUT-NET-CENTS
           MOVE WS-NANOTON-WORK TO OUT-NET-NANOTON
           WRITE SETTLEMENT-OUT-REC.

       MASK-PAN.
           MOVE SPACES TO WS-MASKED-WORK
           MOVE 0 TO WS-PAN-LEN
           PERFORM VARYING WS-IDX FROM 1 BY 1
               UNTIL WS-IDX > 19
               IF REQ-PAN(WS-IDX:1) = SPACE
                   EXIT PERFORM
               END-IF
               ADD 1 TO WS-PAN-LEN
           END-PERFORM

           IF WS-PAN-LEN >= 10
               MOVE REQ-PAN(1:6) TO WS-MASKED-WORK(1:6)
               COMPUTE WS-LAST4-START = WS-PAN-LEN - 3
               PERFORM VARYING WS-IDX FROM 7 BY 1
                   UNTIL WS-IDX >= WS-LAST4-START
                   MOVE "*" TO WS-MASKED-WORK(WS-IDX:1)
               END-PERFORM
               MOVE REQ-PAN(WS-LAST4-START:4)
                   TO WS-MASKED-WORK(WS-LAST4-START:4)
           ELSE
               MOVE "INVALID-PAN" TO WS-MASKED-WORK
           END-IF.

       COMPUTE-FEES-AND-TON.
           COMPUTE OUT-INTERCHANGE-CENTS ROUNDED =
               (REQ-AMOUNT-CENTS * INTERCHANGE-BPS) / 10000
           COMPUTE OUT-SCHEME-CENTS ROUNDED =
               (REQ-AMOUNT-CENTS * SCHEME-FEE-BPS) / 10000
           COMPUTE OUT-ACQUIRER-CENTS ROUNDED =
               ((REQ-AMOUNT-CENTS * ACQUIRER-FEE-BPS) / 10000)
               + FIXED-FEE-CENTS

           COMPUTE WS-TOTAL-FEES =
               OUT-INTERCHANGE-CENTS
               + OUT-SCHEME-CENTS
               + OUT-ACQUIRER-CENTS
           COMPUTE WS-NET-WORK = REQ-AMOUNT-CENTS - WS-TOTAL-FEES

      *    1 GRAM (TON native coin) = 1,000,000,000 nanoton.
           IF WS-NET-WORK > 0
               COMPUTE WS-NANOTON-WORK =
                   (WS-NET-WORK * 1000000000) / TON-USD-RATE-CENTS
           ELSE
               MOVE 0 TO WS-NANOTON-WORK
           END-IF.
