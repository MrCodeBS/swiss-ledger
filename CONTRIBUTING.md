# Contributing

1. Install Node.js 22.18 or newer. The default setup has no other dependencies.
2. Run `npm run demo` to try the app and `npm test` to run the tests.
3. Open an issue before starting a large change.

- **Never commit real bank statements, invoices or IBANs.** Use invented data like the files in `fixtures/`.
- Keep money as `bigint` minor units in TypeScript and `COMP-3` in COBOL, never as floating point.
- After changing `src/dms/classification-rules.ts`, run `npm run gen:cobol-rules` and commit the updated copybook.
- To build and test the COBOL programs, install GnuCOBOL and run `make -C services/cobol-ledger build test`. CI does this on every pull request.
