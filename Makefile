COBC ?= cobc
COBOL_BIN = cobol/bin/iso-switch

.PHONY: build-cobol test run-switch sim-pos clean

build-cobol:
	mkdir -p cobol/bin
	$(COBC) -x -I cobol/copybooks cobol/src/iso-switch.cob cobol/src/luhn.cob -o $(COBOL_BIN)

test:
	cd bridge && npm test

run-switch:
	cd bridge && npm start

sim-pos:
	cd bridge && npm run pos

clean:
	rm -rf cobol/bin
