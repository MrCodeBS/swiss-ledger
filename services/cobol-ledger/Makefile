COBC ?= cobc
COBOL_FLAGS = -x -free -O2 -Wall -I copybooks
BIN_DIR = bin

.PHONY: all build install test clean

all: build

build:
	mkdir -p $(BIN_DIR)
	$(COBC) $(COBOL_FLAGS) -o $(BIN_DIR)/qr_mod10 src/qr_mod10.cbl
	$(COBC) $(COBOL_FLAGS) -o $(BIN_DIR)/ledger_rollup src/ledger_rollup.cbl
	$(COBC) $(COBOL_FLAGS) -o $(BIN_DIR)/batch_settle src/batch_settle.cbl
	$(COBC) $(COBOL_FLAGS) -o $(BIN_DIR)/invoice_triage src/invoice_triage.cbl
	$(COBC) $(COBOL_FLAGS) -o $(BIN_DIR)/dms_catalog src/dms_catalog.cbl
	$(COBC) $(COBOL_FLAGS) -o $(BIN_DIR)/doc_classify src/doc_classify.cbl
	$(COBC) $(COBOL_FLAGS) -o $(BIN_DIR)/insurance_calc src/insurance_calc.cbl
	$(COBC) $(COBOL_FLAGS) -o $(BIN_DIR)/tax_year src/tax_year.cbl
	$(COBC) $(COBOL_FLAGS) -o $(BIN_DIR)/audit_check src/audit_check.cbl
	$(COBC) $(COBOL_FLAGS) -o $(BIN_DIR)/retention_check src/retention_check.cbl
	$(COBC) $(COBOL_FLAGS) -o $(BIN_DIR)/policy_check src/policy_check.cbl
	$(COBC) $(COBOL_FLAGS) -o $(BIN_DIR)/spend_month src/spend_month.cbl
	$(COBC) $(COBOL_FLAGS) -o $(BIN_DIR)/running_balance src/running_balance.cbl
	$(COBC) $(COBOL_FLAGS) -o $(BIN_DIR)/running_costs src/running_costs.cbl
	$(COBC) $(COBOL_FLAGS) -o $(BIN_DIR)/open_bills src/open_bills.cbl
	$(COBC) $(COBOL_FLAGS) -o $(BIN_DIR)/payment_check src/payment_check.cbl

install: build
	install -m 0755 $(BIN_DIR)/qr_mod10 /usr/local/bin/qr_mod10
	install -m 0755 $(BIN_DIR)/ledger_rollup /usr/local/bin/ledger_rollup
	install -m 0755 $(BIN_DIR)/batch_settle /usr/local/bin/batch_settle
	install -m 0755 $(BIN_DIR)/invoice_triage /usr/local/bin/invoice_triage
	install -m 0755 $(BIN_DIR)/dms_catalog /usr/local/bin/dms_catalog
	install -m 0755 $(BIN_DIR)/doc_classify /usr/local/bin/doc_classify
	install -m 0755 $(BIN_DIR)/insurance_calc /usr/local/bin/insurance_calc
	install -m 0755 $(BIN_DIR)/tax_year /usr/local/bin/tax_year
	install -m 0755 $(BIN_DIR)/audit_check /usr/local/bin/audit_check
	install -m 0755 $(BIN_DIR)/retention_check /usr/local/bin/retention_check
	install -m 0755 $(BIN_DIR)/policy_check /usr/local/bin/policy_check
	install -m 0755 $(BIN_DIR)/spend_month /usr/local/bin/spend_month
	install -m 0755 $(BIN_DIR)/running_balance /usr/local/bin/running_balance
	install -m 0755 $(BIN_DIR)/running_costs /usr/local/bin/running_costs
	install -m 0755 $(BIN_DIR)/open_bills /usr/local/bin/open_bills
	install -m 0755 $(BIN_DIR)/payment_check /usr/local/bin/payment_check

test: build
	bash test/run_tests.sh

clean:
	rm -rf $(BIN_DIR)
