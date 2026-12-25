# صيدلية

An expired-stock register and returns ledger for Egyptian pharmacies. It sits beside the pharmacy's existing POS: it owns the batches, the purchase invoices behind them, and the paper and money around expired stock, as required by EDA decree 715/2026.

Status: phase 1 of the plan (receiving, batches, the stock ledger). Selling, the register, claims and the AI extraction come in later phases.

## Stack

Node 20+, Express, EJS, vanilla JS, better-sqlite3 in WAL mode, no front-end build step. Money is an integer number of piasters. Expiry is a month (`YYYY-MM`).

## Run it

```bash
npm install
npm run migrate     # creates data/pharmacy.db
npm run seed        # staff codes and two demo suppliers
npm start           # http://localhost:3000
npm test            # 20 tests, node:test, no extra runner
npm run recompute   # compare every batch total with its ledger and report drift
```

Staff codes after seeding: `1001` owner (PIN `1234`), `1002` pharmacist (`2345`), `1003` purchasing (`3456`).

## What phase 1 does

- Purchase invoice entry (screen and service), with supplier item codes mapped once and reused.
- Batches created per invoice line, carrying expiry month, quantity, bonus units and cost per unit.
- An append-only stock ledger. Every stock change is a movement; the batch total is maintained in the same transaction and can never go below zero.
- Invoice ingestion idempotent twice over: by the caller's key and by `(supplier_id, invoice_no)`.
- The monthly 3% compensation budget per supplier, recomputed as invoices land.
- Staff codes with PIN login, and an audit row for every ingested invoice.
- A drift report: it compares each batch total with the sum of its movements and reports, never repairs.

## Decisions the plan left open

- **Cost remainder.** Cost per unit must be an integer number of piasters, and line net divided by (quantity + bonus) rarely divides exactly. The line keeps `cost_remainder_piasters`, so batch value is `unit_cost x units + remainder` and the sum of line costs equals the invoice total to the piaster. Nothing is rounded away silently.
- **A duplicate invoice is not an error.** The second post returns the first answer with `duplicate: true` and creates nothing.
- **Form rows are validated, not silently dropped.** A row with any content but no quantity, batch or `YYYY-MM` expiry names its line number in the error.
- **Sessions live in memory.** One laptop on one counter; a restart logs everyone out. A session table arrives with the selling phase.
- **The UI is Arabic and RTL.** The product is for Egyptian pharmacists; the code and the tests are English.
- **The budget is maintained at ingestion.** `monthly_budgets` is upserted per supplier and month, so the 3% figure is current without a batch job.

## Not in phase 1

Selling on the counter, customer returns, stock counts, the expiry register, claims, credit notes, the AI extraction, EPTTS integration, offline mode, multi-branch.
