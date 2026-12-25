'use strict';

// The margin report reads the numbers the till froze on each sale line: revenue is the sale's net
// due at the moment of sale, cost is what those exact batches cost.
//
// Two rules hold the numbers together:
// - Revenue is accrual, not cash. A credit sale earns its margin on the day it happens, whatever
//   the customer has paid so far. Reading cash collected instead would book the cost of a dispensed
//   batch with no revenue beside it, and the report would be wrong by exactly the debt outstanding.
//   What was collected is a separate question, answered by the customer balance and the ledger.
// - A return takes revenue back in the month the customer got the money, and takes the cost back
//   only when the units went back on the shelf. Units that came back damaged stay a cost: the
//   pharmacy paid for them and cannot sell them.
//
// Nothing here re-prices a past sale from today's cost, because a margin that moves when a supplier
// raises a price is not a record of anything.

const RESTOCKED_COST = `CASE WHEN rl.restock = 1 THEN rl.qty * COALESCE((
    SELECT MAX(a.unit_cost_piasters) FROM batch_allocations a
     WHERE a.sale_line_id = rl.sale_line_id AND a.batch_id = rl.batch_id), 0) ELSE 0 END`;
const LOST_COST = `CASE WHEN rl.restock = 0 THEN rl.qty * COALESCE((
    SELECT MAX(a.unit_cost_piasters) FROM batch_allocations a
     WHERE a.sale_line_id = rl.sale_line_id AND a.batch_id = rl.batch_id), 0) ELSE 0 END`;

function monthMargin(db, month) {
  const m = String(month);
  const sold = db
    .prepare(
      `SELECT COALESCE(SUM(l.net_piasters), 0) AS gross_revenue,
              COALESCE(SUM(l.cost_piasters), 0) AS gross_cost,
              COALESCE(SUM(l.qty), 0) AS gross_units,
              COUNT(DISTINCT s.id) AS sales
         FROM sale_lines l JOIN sales s ON s.id = l.sale_id
        WHERE s.status <> 'cancelled' AND substr(s.occurred_at, 1, 7) = ?`
    )
    .get(m);
  const back = db
    .prepare(
      `SELECT COALESCE(SUM(rl.refund_piasters), 0) AS refunds,
              COALESCE(SUM(rl.qty), 0) AS units,
              COALESCE(SUM(${RESTOCKED_COST}), 0) AS restocked_cost,
              COALESCE(SUM(${LOST_COST}), 0) AS lost_cost,
              COUNT(DISTINCT r.id) AS returns
         FROM customer_return_lines rl JOIN customer_returns r ON r.id = rl.return_id
        WHERE substr(r.occurred_at, 1, 7) = ?`
    )
    .get(m);

  const revenue = sold.gross_revenue - back.refunds;
  const cost = sold.gross_cost - back.restocked_cost;
  return {
    month: m,
    sales: sold.sales,
    units: sold.gross_units - back.units,
    gross_revenue: sold.gross_revenue,
    refunds: back.refunds,
    revenue,
    gross_cost: sold.gross_cost,
    restocked_cost: back.restocked_cost,
    lost_cost: back.lost_cost,
    cost,
    margin: revenue - cost,
    returns: back.returns,
    returned_units: back.units,
  };
}

function itemMargins(db, month, limit = 15) {
  return db
    .prepare(
      `WITH sold AS (
         SELECT l.item_id, SUM(l.qty) AS units, SUM(l.net_piasters) AS revenue, SUM(l.cost_piasters) AS cost
           FROM sale_lines l JOIN sales s ON s.id = l.sale_id
          WHERE s.status <> 'cancelled' AND substr(s.occurred_at, 1, 7) = ?
          GROUP BY l.item_id),
       back AS (
         SELECT rl.item_id, SUM(rl.qty) AS units, SUM(rl.refund_piasters) AS refunds,
                SUM(${RESTOCKED_COST}) AS restocked_cost
           FROM customer_return_lines rl JOIN customer_returns r ON r.id = rl.return_id
          WHERE substr(r.occurred_at, 1, 7) = ?
          GROUP BY rl.item_id),
       ids AS (SELECT item_id FROM sold UNION SELECT item_id FROM back)
       SELECT i.id, i.name_ar, i.name_en,
              COALESCE(sold.units, 0) - COALESCE(back.units, 0) AS units,
              COALESCE(sold.revenue, 0) - COALESCE(back.refunds, 0) AS revenue,
              COALESCE(sold.cost, 0) - COALESCE(back.restocked_cost, 0) AS cost,
              (COALESCE(sold.revenue, 0) - COALESCE(back.refunds, 0))
                - (COALESCE(sold.cost, 0) - COALESCE(back.restocked_cost, 0)) AS margin
         FROM ids
         JOIN items i ON i.id = ids.item_id
         LEFT JOIN sold ON sold.item_id = ids.item_id
         LEFT JOIN back ON back.item_id = ids.item_id
        ORDER BY margin DESC LIMIT ?`
    )
    .all(String(month), String(month), Number(limit));
}

module.exports = { monthMargin, itemMargins };
