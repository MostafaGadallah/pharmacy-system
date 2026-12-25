'use strict';

// The margin report reads the numbers the till froze on each sale line: revenue is the net the
// customer paid, cost is what those exact batches cost. It never re-prices a sale from today's
// cost, because a margin that moves when a supplier raises a price is not a record of anything.
function monthMargin(db, month) {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(l.net_piasters), 0) AS revenue,
              COALESCE(SUM(l.cost_piasters), 0) AS cost,
              COALESCE(SUM(l.margin_piasters), 0) AS margin,
              COALESCE(SUM(l.qty), 0) AS units,
              COUNT(DISTINCT s.id) AS sales
         FROM sale_lines l JOIN sales s ON s.id = l.sale_id
        WHERE s.status <> 'cancelled' AND substr(s.occurred_at, 1, 7) = ?`
    )
    .get(String(month));
  return { month, ...row };
}

function itemMargins(db, month, limit = 15) {
  return db
    .prepare(
      `SELECT i.id, i.name_ar, i.name_en, SUM(l.qty) AS units, SUM(l.net_piasters) AS revenue,
              SUM(l.cost_piasters) AS cost, SUM(l.margin_piasters) AS margin
         FROM sale_lines l JOIN sales s ON s.id = l.sale_id JOIN items i ON i.id = l.item_id
        WHERE s.status <> 'cancelled' AND substr(s.occurred_at, 1, 7) = ?
        GROUP BY i.id ORDER BY margin DESC LIMIT ?`
    )
    .all(String(month), Number(limit));
}

module.exports = { monthMargin, itemMargins };
