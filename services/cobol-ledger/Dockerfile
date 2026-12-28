FROM debian:bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends gnucobol make \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/cobol-ledger

COPY copybooks ./copybooks
COPY Makefile ./
COPY src ./src
COPY test ./test

RUN make build && make test && make install

CMD ["sleep", "infinity"]
