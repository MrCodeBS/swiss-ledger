# Singh Global

A self-hosted ledger and document archive for Swiss bank accounts. It imports official bank statements, sorts your invoices and receipts, links each one to its payment, and packs a whole year into a ZIP for your tax return.

It needs no paid banking API and never asks for your e-banking password.

![Dashboard with three sample accounts and matched documents](./docs/images/dashboard.png)

## Try it

You need Node.js 22.18 or newer. There is nothing to install or build.

```bash
npm run demo
```

Open the address it prints, usually http://127.0.0.1:3000. The demo uses invented data in a temporary folder and deletes it when you stop it with Ctrl+C.

## What it does

- **Imports bank statements** in the ISO 20022 `CAMT.053` format (versions 04 and 08) and checks that opening balance, entries and closing balance add up.
- **Imports Revolut statements** from the Excel or CSV file of the Revolut app, in English or German. Pending and reverted payments are left out, and a gap in the balances is reported.
- **Reads UBS account statements from the PDF**, for everyone without a CAMT.053 file. The account and its payments are only added if every printed balance adds up. A CAMT.053 file for the same days replaces them.
- **Takes whole folders.** Drop files or folders anywhere on the page, or take a photo with your phone. Bank statements and documents can be mixed.
- **Sorts documents.** It detects the category, sender, date, amount and tags of each one. You can correct any result. If the sender or date isn't in the document, it is marked "Please check" until you save it.
- **Searches the full text** of every document. "Zurich" also finds Zürich, words can be in any order, and "quotes" find an exact phrase. Each result shows the matching line.
- **Reads scans** and says so when it finds no text, so you can have the file read again. This includes pages scanned sideways and PDFs that mix text with scanned pages.
- **Reads Swiss QR-bills** from photos and PDFs, so the IBAN, amount and reference come from the QR code. A printed total that differs puts the invoice on hold.
- **Imports scans by itself.** Let your scanner save to a folder, and new PDFs, JPEGs and PNGs are filed within seconds.
- **Matches documents to payments** by QR reference, or by amount and date.
- **Checks every uploaded invoice**: IBAN, Swiss company number (UID), QR reference, VAT total, dates and duplicates. Problems, and amounts above 5'000, put the invoice on hold until you approve it. If something could not be read, the invoice is shown as "Partly checked" with a list of what is missing.
- **Looks up the company in Zefix**, the Swiss commercial register. If the number belongs to a company the invoice doesn't name, the invoice goes on hold.
- **Shows what you spend**: per month and by type, such as groceries or insurance, compared with the months before. Transfers between your own accounts are left out.
- **Shows which bills are open**, how much is due and what is overdue. A bill is marked as paid when the payment appears in a bank or credit card statement, and you can set it to open, paid or not needed yourself.
- **Makes a payment file from open bills** (ISO 20022 pain.001) to upload in your e-banking. A COBOL program checks every account number and reference, leaves out bills that appear twice and adds up the control totals. You approve the payments at your bank, the app cannot move money.
- **Lists subscriptions and other running costs** per month and year. It finds them in your bank and credit card statements, bills, policies and contracts.
- **Lists all your banks**: those with uploaded statements, and those that only appear in your documents.
- **Lists your insurance policies**: what each one covers, up to which amount, what is excluded, the deductible, the premium, the yearly total and the last day to cancel. An uploaded policy is suggested, even if it was filed under another category, and nothing counts until you check and save it. If one document holds the policies of a whole family, each person gets their own. You can show the policies and the cost of one person, and see which type of supplementary health insurance (VVG) you have, such as hospital, dental or a daily allowance.
- **Keeps policies up to date**: renewals and bills are matched to the policy you have. The app asks when you seem to have changed the insurer, and warns when two policies cover the same. Basic and supplementary health insurance from two insurers are not a double cover.
- **Exports a tax year** as a ZIP with transactions, totals per account and currency, balances, original files, SHA-256 checksums, and a list of payments that still have no receipt.
- **Has a trash.** Deleted documents can be restored. Before one is deleted forever, a COBOL program checks the ten years for which Swiss businesses must keep records. Certificates and company papers are marked to keep permanently.
- **Backs up every night** and shows when a backup fails. One command brings everything back.
- **Keeps a history** of every upload, change, deletion, invoice decision, export and sign-in, and shows if someone altered it afterwards.

## How it works

```mermaid
flowchart LR
    Bank["CAMT.053 statements"] --> App["TypeScript app"]
    Docs["PDFs, scans, QR-bills"] --> App
    App <--> Cobol["GnuCOBOL programs"]
    App -- "company number" --> Zefix["Zefix open data"]
    App --> DB["SQLite or PostgreSQL"]
    App --> Vault["Original files"]
    DB --> Export["Tax-year ZIP"]
    Vault --> Export
```

The TypeScript app runs directly on Node.js without a framework. Sixteen small COBOL programs handle ledger totals, open and overdue bills, the checks and control totals of payment files, settlement, invoice checks, the document catalog, classification, insurance dates and premiums, matching policies with their renewals and bills, the tax-year totals, spending per month, running costs, running balances, how long to keep a document, and the check of the history. The Docker image includes them. Without a COBOL compiler, the app uses its TypeScript versions instead.

### Design decisions

- **No floating point for money.** Amounts are `bigint` in TypeScript, `BIGINT` in PostgreSQL and packed decimal (`COMP-3`) in COBOL.
- **One source for classification rules.** The COBOL rule table is generated from TypeScript. CI checks that both return the same category and tags for every keyword.
- **Safe to import twice.** Statements and documents are identified by SHA-256, and entries by bank reference, with a computed fallback for banks that leave it out.
- **Only one thing leaves your computer.** The Zefix check sends the company number, and nothing else from the invoice, to the federal open data service at `lindas.admin.ch`. Set `ZEFIX_CHECK=off` to stop it. If the service is down, the other checks still run.
- **No password, no network access.** The app refuses to start on a network address without a password. Sessions last 12 hours, login pauses for a minute after 10 wrong passwords, and requests from other websites are rejected.
- **A history that shows tampering.** Each entry's SHA-256 checksum includes the one before it, and a COBOL program looks for gaps and wrong checksums. Someone who controls the database could still remove the newest entries or recalculate everything, so the app also shows a checkpoint to keep somewhere else. Everyone shares one password, so the history can't tell people apart.
- **Uploaded text is not trusted.** PDF decompression is capped, and text that a spreadsheet would run as a formula is neutralised in exports.

## Run it with your own data

> **Keep it off the internet.** On your own computer the app needs no password and answers only to that computer. From other devices it needs one. The app itself does not encrypt the connection, so do not open it to your Wi-Fi. The [Raspberry Pi guide](./docs/raspberry-pi.md#connect-your-devices) shows how to reach it over HTTPS through Tailscale.

On your computer, with SQLite:

```bash
BANK_IMPORTS_DIR=./bank-imports DMS_INBOX_DIR=./inbox npm run web
```

The folders can be empty or missing. If you leave these settings out, the first start loads the sample data. You can then upload statements and documents in the browser. Run `npm install` once to read QR codes in photos. PDFs and scans also need `poppler-utils`, and scans need `tesseract-ocr`.

To import scans by themselves, add `SCAN_DIR=./scans` in front of the command and let your scanner save there. Imported files move to `scans/done`. Files that could not be read move to `scans/failed`, with the reason in the log. Each document needs its own file.

Add `BACKUP_DIR=/path/to/a/usb-stick` for a nightly backup. The folder must exist. To restore, stop the app and run `node src/cli/restore.ts latest --yes` with the same settings.

The easiest way with Docker is the [ready-made image](./docs/docker.md). You set a password and start it, and it includes the COBOL programs and text recognition.

To build it yourself, with PostgreSQL, first create a file named `.env` with a password of at least 12 characters:

```
APP_PASSWORD='choose-a-long-password'
```

Then start it:

```bash
docker compose up -d --build
```

Open http://127.0.0.1:3000 on the same computer. Other devices cannot connect. This starts with the sample data. For your own data on a 64-bit Raspberry Pi, follow the [Raspberry Pi guide](./docs/raspberry-pi.md).

## Tests

```bash
npm install
npm test
```

CI also compiles and tests the COBOL programs, runs the storage tests against PostgreSQL, starts the ready-made Docker setup, and starts the Raspberry Pi setup on an ARM64 machine to check that documents survive an update and come back from a backup.

## Known limits

- There is one password for everyone, without separate users or roles.
- Files can have up to 100 MB, and bank statements up to 25 MB.
- Backups are not encrypted. A document that you delete forever stays in the backup folder. The history keeps its sender and date.
- QR codes are read from PNG and JPEG photos and the first 10 pages of a PDF. If a document has several QR-bills, for example for instalments, only the first is used.
- A stack of invoices scanned into one PDF is stored as one document. Set the scanner to save one file per document.
- Zefix lists registered companies only. A small business can be genuine without appearing there, and so can a public office, so a missing entry is shown as a note and does not block the invoice.
- A passed check means the data is consistent. It does not prove that an invoice is genuine.
- Text recognition has not been tested on real scans yet. It reads up to 10 scanned pages of a document and stops after 90 seconds.
- Correcting the amount or date of a document updates its payment match, but does not repeat the invoice check.
- Classification uses keywords, so unusual letters may land in the wrong category.
- Currencies are not converted. The dashboard shows francs as the total and other currencies next to it.
- Revolut files have not been tested with a real export yet. They contain no account number, so there can be one Revolut account per currency. Pockets and currencies other than CHF, EUR and USD are not imported.
- UBS statements in PDF form were checked with one real English statement. The German one follows the same rules but is untested, and scanned statements are not read. PDFs from other banks are only archived.
- A bill counts as paid if the full amount went to a company with a matching name. Instalments, and bills paid in cash or through someone else, have to be marked by hand. Bills more than half a year overdue are listed separately, because most of them were paid before the app was used.
- Payment files follow the Swiss Payment Standards 2025 (guideline 2.2) and have not been checked against the official schema or uploaded to a bank yet, so start with one small bill. They cover CHF and EUR payments to Swiss and Liechtenstein accounts. Payments due on a weekend are moved to the Friday before, but public holidays are not known. The app cannot tell whether a bill is also paid by direct debit or eBill.
- Without a QR code, a bill can only be paid if exactly one account number is printed on it. Compare it before you approve the payment.
- A transfer between Revolut and another bank is recognised by the amount and the name. If your name is written differently at the two banks, it counts as money in and money out.
- Bank alert emails can be read from `.eml` files, but there is no live mailbox connection.
- The policies of a family are told apart by lines that begin with "Policen-Nr.". The name of each person is read from the address line below it.
- Policy details are read by keyword from German and English documents and have not been tested on real policies. When it is unclear which column an amount belongs to, it stays empty. A kind marked "Not found" can still be insured, for example accidents through an employer.
- Spending is sorted by the name of who was paid. What the app does not know is listed as "Other". A credit card bill is counted by its charges once it is uploaded, otherwise as one payment. Refunds to your bank account count as money in.
- Credit card statements are uploaded as documents. The reader was checked with a real Swisscard bill, other card companies may print theirs differently. Refunds are not read, and the payment of a bill is only recognised if it has the full amount.
- Running costs are found by amount and date. A monthly payment needs three months of statements or bills, a yearly one two years. A price that only stands in the text of a contract is listed but not added to the total.
- A change of insurer or double insurance is only a question to you. The app does not cancel anything.
- The cancel-by date is worked out from the end date and notice period, so check it against your contract. For health insurance it is filled in: basic insurance (KVG) by the last working day of November, supplementary insurance (VVG) with the usual three months. Only the conditions of your insurer say what applies to the VVG part. The app does not send reminders.
- The tax export records your own data. It is not tax advice.

## Next steps

- Portfolio view next to the bank accounts
- Second login step with a code from an authenticator app
- Separate users
- Live mailbox import
- Review queue for uncertain matches

## Contributing and licence

See [CONTRIBUTING.md](./CONTRIBUTING.md). Released under the [MIT Licence](./LICENSE).
