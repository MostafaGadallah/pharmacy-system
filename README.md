# صيدلية

An expired-stock register and returns ledger for Egyptian pharmacies. It sits beside the pharmacy's existing POS: it owns the batches, the purchase invoices behind them, and the paper and money around expired stock, as required by EDA decree 715/2026.

Status: phase 3 (receiving, batches, the ledger, the till, stock counts and the expired-stock register). Claims and the AI extraction come in later phases.

## Stack

Node 20+, Express, EJS, vanilla JS, better-sqlite3 in WAL mode, no front-end build step. Money is an integer number of piasters. Expiry is a month (`YYYY-MM`).

## Run it

```bash
npm install
npm run demo        # builds data/demo.db with a day of a pharmacy's life in it
DB_FILE=data/demo.db npm start   # http://localhost:3000
npm test            # 108 tests, node:test, no extra runner
npm run recompute   # compare every batch total with its ledger and report drift
```

For an empty database instead of the demo: `npm run migrate && npm run seed`.

Staff codes: `1001` owner (PIN `1234`), `1002` pharmacist (`2345`), `1003` purchasing (`3456`).

`npm run demo` goes through the same services the screens use, so nothing in the demo file is a
row a real transaction would not have written. It contains: two distributors' invoices (one from
five months ago carrying stock that has since expired, one from this month); a day at the counter
with a cash sale, a credit sale paid in full, one paid partly, a delivery and a return; a hold; a
closed count that found one batch short and one long, charged to the shift; a claim sent to the
distributor with one line refused and a credit note against the rest, and a second claim still in
draft; a payment to the distributor; reorder points on three items; and a configured receipt. It
rebuilds the file from scratch every time it runs.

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

## Direction from his 25 December review

These were added after phase 1 and are carried by later phases, not this one:

- Desktop first. The counter is designed at 1280 and up, keyboard first, and a sale must be completable without a mouse. The phone is a read-only dashboard for the owner, not a second till.
- Barcode at the till: a focused input, the scanner types the code, the item resolves, and the quantity available across batches shows before the line is added.
- Order source on every sale: walk-in, phone, or delivery. Delivery carries an address and its own status.
- Margin per line and per invoice, from the batch cost of the units actually taken, frozen on the line at sale time.
- Customer discounts: a percentage on the customer record, applied at the till, visible on the invoice.
- Annual subscriptions: deferred. Two readings to settle with him first (a yearly fee that buys a discount, or a monthly chronic-medication delivery subscription). Nothing is built until he answers.

The palette in phase 1 came from another project and is not his choice. It is provisional until the till screens are designed with him.

## What phase 2 adds: the till

- A counter screen at 1280 and up, two columns, built for the keyboard: `F2` barcode, `F3` quantity, `F4` customer, `F5` source, `F7` camera, `F9` pay, `Esc` clear, `Alt`+`1..7` between screens, `F1` for the full list. Every screen in the phase works without a mouse.
- Barcode input that also accepts a camera scan. Both paths call the same lookup, and the camera path says so plainly when the browser has no BarcodeDetector or the camera is refused, instead of failing silently.
- A scan shows the item, its price and the on-hand split by batch with the earliest expiry first, before the line is added.
- Order source: walk-in or phone completes at payment; delivery needs an address, starts as pending, and moves pending → out for delivery → delivered, or is cancelled with the stock returned.
- Customer discounts from the customer record, capped by the role at the till (owner 100%, pharmacist 15%, purchasing 0), visible on the line and the invoice.
- Margin per line and per invoice, frozen from the batches the sale actually consumed, so it does not move when prices change later.
- Customer returns that go back to the batches they came from, in the order they were taken, and restock or not.
- A shift opens at login and closes at logout; sales, returns and claims carry it.

Decisions phase 2 settled: the quote endpoint is authoritative and the till renders its numbers, so the screen never disagrees with the ledger; a role cap limits a customer discount rather than blocking the sale; the camera path is best effort and never blocks the counter.

## What phase 3 adds: counting and the expired-stock register

**Counts are accountability, not just reconciliation.** A session records who counted, when, and the period it covers, which starts where the previous count closed. Each line keeps the expected quantity and the sale price at the moment of counting, and closing values the difference both ways: at cost and at sale price. The difference is posted as ledger movements with the count as their reference, so nothing is ever overwritten and the session stays readable afterwards.

**The shortage report** lists every difference with its two values, then the shifts that worked the period with their staff, sales and returns, and for each short item the shifts that sold it during the period. It records shifts, not blame: nobody is named as responsible in the data model.

**A decision on the session**: charged, logged or written off, with who decided, when and a note. Owner only, and it is the audit trail for a later dispute.

**The expired-stock register** follows decree 715/2026: product name, manufacturer, batch number, expiry date, quantity, supply source, plus register number, date segregated, location, whether the pack was stamped and who recorded it. Entries snapshot the product, manufacturer and supplier as they were at registration, so a later edit to an item cannot rewrite the register. A scan segregates expired batches (they stop being sellable) and numbers them REG-YYYY-NNNN in order.

**The inspection export** prints the register with every field the decree names, a pharmacy name from Settings, totals, and signature lines.

**Scope, worksheet, scanner, cancel (phase 3b).** A count always covers a scope, never "everything": a cycle count of the 30 fastest movers in the last 30 days (the default), a cycle count of the 30 items holding the most stock value, a named zone or shelf, or a list of chosen items. The scope is snapshotted into `stock_count_scope_items` when the count starts, so the sheet somebody counts from does not change under them if stock moves meanwhile. The worksheet lists every batch of those items with the system quantity and whatever was already recorded; the scanner and search path still works for a shelf walk, and a barcode now matches in the same search.

A blank worksheet cell means "not counted" and posts nothing. Zero means somebody counted and found none. This is the one rule that keeps a count honest: a blank read as zero would invent a shortage for every row nobody got to, and a false shortage is worse than no count at all.

Nothing moves until approval. Recording lines writes only count lines; the ledger receives the differences when the count is closed. A count can be cancelled instead, which closes it with no movements and no trace in the ledger, and a cancelled count takes no more lines.

Every variance line carries a cause: unposted receipt, unapplied return, dispensing error, shortage, or other, with the free-text reason kept beside it. The report groups the causes and shows each line's cause next to the shift attribution, so a shortage that is really a missing purchase invoice reads as one instead of as loss.

## Claims, dues and margin (phase 4)

**Claims.** `/claims` lists the claims sent to each distributor with both decree clocks, and the 3% monthly pot per supplier with what is used and what is left. A claim is built from the expired batches of that supplier at `/claims/new`; the request deadline is derived from the batch's expiry month (end of that month plus 15 days), never typed. Sending starts the collection clock (15 days from the send). A rejection posts a `supplier_return` movement so the units are back on the shelf in the ledger's own terms, and the claim's status is decided once from its lines: nothing rejected leaves it, everything rejected makes it rejected, anything between is partly accepted. A credit note settles against the outstanding and closes the claim when nothing is left.

An over-budget month is shown as an approved overrun, not a negative balance: a `تجاوز معتمد` badge, الباقي at 0.00, the overshoot as its own figure and the reason on the row. Lateness is loud: a request is late whether or not it has been sent, so a red `متأخر N يوم` badge sits on the list row and in the claim header, and the builder warns when a batch's request clock has already passed.

**Dues per distributor with ageing.** `/dues` shows what each supplier is owed in four buckets (0-30, 31-60, 61-90, over 90 days), with payments applied **oldest invoice first**. Applying a payment to the newest invoice would flatter the ageing report and hide the debt that has been sitting longest. Dues are derived from invoices, payments and credit notes, never stored; an overpayment shows as unapplied rather than disappearing.

**The margin report.** `/margin?month=YYYY-MM` reads the numbers the till froze on each line: revenue is the net the customer paid, cost is what those exact batches cost. It never re-prices a past sale from today's cost, because a margin that moves when a supplier raises a price is not a record of anything.

## Rules the screens enforce (learned the hard way)

Each of these came out of driving the app as a pharmacist rather than trusting the tests.

- **A count variance has a direction.** The difference is printed as زيادة N or نقص N, never a bare number, and the reason has to fit: فاتورة شراء مش متسجلة / مرتجع مش متطبق / زيادة في التسليم for a surplus, بيع مش متسجل / خطأ صرف / فاقد for a shortage, خطأ في التسجيل and حاجة تانية for either. The worksheet hides reasons that do not fit and the service refuses a mismatch. A surplus filed as فاقد charges someone for stock standing on the shelf.
- **An overpayment is not a negative debt.** Money paid to a distributor beyond its invoices shows as دفعة زيادة and is applied to the next invoice; the due floors at zero. A negative figure reads as a broken counter.
- **A rejected claim line moves no stock.** The units never left the shelf; the distributor refused them. The ledger moves when boxes physically move. Posting a movement on a rejection added the same units a second time.
- **The invoice screen carries a line discount.** Distributor paper discounts lines as well as the header, and both reduce the batch cost. Without the field every hand-entered invoice overstated cost and flattered nothing.
- **Reorder points are set on the reorder screen.** The digest only lists items that already carry a minimum, so the screen has to be able to set the first one.
- **The margin report is accrual.** Revenue is the sale's net due at the moment of sale; a return takes its revenue in its own month and its cost back only when the units returned to the shelf.

## Reading a supplier's paper (phase 5)

One seam turns paper into lines: `src/services/extraction.js` exposes `extract({ provider, text, supplierId })`, which returns `{ lines, warnings, needsReview }`. A provider is registered with `register(name, fn)`; `providers()` lists what exists, and today that list is exactly `['paste']`.

**The provider contract.** A provider receives `{ text, supplierId }` and returns:

```js
{
  lines: [{
    code, name,            // the supplier's own code and wording, as printed
    qty, bonus,            // integers, bonus may be 0
    pricePiasters,         // integer piasters, never a float
    discountPiasters,      // the line discount, 0 when the paper has none
    batch, expiry,         // expiry is YYYY-MM
    confidence,            // 0..1 for THIS LINE's reading
    missing,               // field names it could not find
    raw,                   // the source line, shown to the reviewer
  }],
  warnings: [string],
}
```

A provider that cannot read something returns the line with low confidence and the reason in `missing`. It never guesses and never fills a field it did not read.

**Adding a real provider** (a photo reader, a model) means writing one function that returns that shape and registering it. No provider is registered or called today: reading a photo needs a provider the owner chooses and pays for, and a stub that pretends to read one would be worse than an honest gap. The `paste` provider reads text a person pasted, in three column shapes (8 with a line discount, 7 without, 6 where the price stands in for both); anything else is read loosely at 30% and flagged.

**The rules the screen enforces.** Confidence orders the work and flags doubtful lines; it never stands in for a person. The commit accepts only lines the reviewer ticked, so an unreviewed line cannot become a batch cost. Matching suggests by supplier code, then barcode, then exact name, and says which; it never creates an item, and a new item needs a name the reviewer wrote, because the distributor's wording is not the item's name.

## Customer credit and the ledger

A customer can owe money: bought for 1,000, paid 800, owes 200. The sale carries `paid_piasters` and `due_piasters`, and the balance of a customer is derived from them, never stored, so it cannot drift. Every payment, including the money handed over at the counter with a credit sale, is a row in `customer_payments`; that is what makes a statement add up.

The customer's screen is a ledger of its own at `/customers/:id/ledger`: the balance, the sales still owing with what was paid and what is left, a payment against any one of them, and the payments taken. `/customers/:id/statement` prints a statement with a running balance, by the browser's dialog like the receipt, so a customer can be handed a copy without a printer.

Money on account never touches stock or the ledger: a payment is not a movement, and only the sale moves units.

A return on a sale that still owes money reduces the debt first, because handing cash back for money never received would be a refund of a loan the pharmacy did not make.

**The counter does not change.** The default sale screen is exactly what it was: scan, quantity, pay, print. The credit option stays disabled until a customer is attached, and the "paid now" field is hidden unless credit is the chosen method, so nothing new enters the keyboard path of a plain cash sale. Checked by driving the till by keyboard on both builds: the same five keystrokes, and the same number of reachable controls (18) before and after.

## The receipt

A sale ends with one action: `F10`, or the print button beside the confirmation, opens `/sales/:id/receipt?print=1` and the browser's own print dialog. That dialog prints to paper or to PDF, so the layout can be checked with no printer attached, and a real printer later needs no code change and no extra step. Silent printing, if he ever wants it, is Chrome's `--kiosk-printing` flag; nothing in the app changes.

The page is laid out in millimetres for thermal paper at **80mm or 58mm**, whichever Settings says. Chrome does not accept `auto` as a page length, so the page starts at the roll width and a full roll length, and a small script measures the rendered receipt and rewrites `@page size` to the exact height before printing. That gives a correctly sized PDF today and an exact cut on a roll later, instead of a fixed page that wastes half the roll or splits a long sale onto a second page. No page margins, no fixed pixel widths, and long item names wrap instead of pushing the layout wider.

Everything on the receipt is a Settings value, never code: pharmacy name, address, phone, tax registration number, footer line, logo, and paper width. The template is `views/receipt.ejs`; its print stylesheet is inline at the top of that file. The logo is an upload from Settings: the browser reads the image and posts it as a data URL, so there is no file on disk and no multipart parser, and only an image under 300 KB is accepted.

Decisions phase 3 settled: a count's period is derived, never typed; variance is valued at cost and at sale price using the price snapshot at count time; the register numbers by expiry year; timestamps are stored in UTC and displayed in Africa/Cairo.

**Holds at the till.** A customer asks for the last units, so the pharmacist holds them: `F6`, or the hold button beside the scanned item. A hold is not a stock movement. It takes units out of what can be sold (sellable = on hand minus held), it is allocated to specific batches in expiry order exactly like a sale would be, and it expires after the hold duration in Settings (24 hours by default). An expired hold releases itself, an expired batch releases any hold on it, and the owner can release one early. The till shows on hand, held and available separately, and a sale can never reach into held units.

Reorder points are not built yet: they belong to phase 4 with the claims, and they need a per-item minimum, a suggested quantity, and a digest email, which means deciding on an outbound mail path first.
