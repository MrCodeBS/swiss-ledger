FROM debian:bookworm-slim AS cobol-builder

RUN apt-get update \
    && apt-get install -y --no-install-recommends gnucobol make \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/cobol-ledger

COPY services/cobol-ledger/copybooks ./copybooks
COPY services/cobol-ledger/Makefile ./
COPY services/cobol-ledger/src ./src
COPY services/cobol-ledger/test ./test

RUN make build && make test && make install

FROM node:24-bookworm-slim AS runtime

# The backup needs the pg_dump of the same version as the database in
# docker-compose.yml. Debian only has an older one.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libcob4 \
        poppler-utils tesseract-ocr tesseract-ocr-eng tesseract-ocr-deu tesseract-ocr-fra tesseract-ocr-ita \
        ca-certificates postgresql-common \
    && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
    && apt-get install -y --no-install-recommends postgresql-client-16 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=cobol-builder /usr/local/bin/qr_mod10 /usr/local/bin/qr_mod10
COPY --from=cobol-builder /usr/local/bin/ledger_rollup /usr/local/bin/ledger_rollup
COPY --from=cobol-builder /usr/local/bin/batch_settle /usr/local/bin/batch_settle
COPY --from=cobol-builder /usr/local/bin/invoice_triage /usr/local/bin/invoice_triage
COPY --from=cobol-builder /usr/local/bin/dms_catalog /usr/local/bin/dms_catalog
COPY --from=cobol-builder /usr/local/bin/doc_classify /usr/local/bin/doc_classify
COPY --from=cobol-builder /usr/local/bin/insurance_calc /usr/local/bin/insurance_calc
COPY --from=cobol-builder /usr/local/bin/tax_year /usr/local/bin/tax_year
COPY --from=cobol-builder /usr/local/bin/audit_check /usr/local/bin/audit_check
COPY --from=cobol-builder /usr/local/bin/retention_check /usr/local/bin/retention_check
COPY --from=cobol-builder /usr/local/bin/policy_check /usr/local/bin/policy_check
COPY --from=cobol-builder /usr/local/bin/spend_month /usr/local/bin/spend_month
COPY --from=cobol-builder /usr/local/bin/running_balance /usr/local/bin/running_balance
COPY --from=cobol-builder /usr/local/bin/running_costs /usr/local/bin/running_costs
COPY --from=cobol-builder /usr/local/bin/open_bills /usr/local/bin/open_bills
COPY --from=cobol-builder /usr/local/bin/payment_check /usr/local/bin/payment_check

COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY public ./public
COPY assets ./assets
COPY fixtures ./fixtures
COPY db ./db

ENV NODE_ENV=production
ENV COBOL_BIN_DIR=/usr/local/bin
ENV HOST=0.0.0.0
ENV PORT=3000

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:3000/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/web/server.ts"]
