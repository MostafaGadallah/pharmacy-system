'use strict';

const { open } = require('../db');

// The ledger is the truth. This reports where a batch total drifted from its
// movements and never repairs it silently: a drift is a bug or a manual edit,
// and both need a human.
function findDrift(db) {
  return db
    .prepare(
      `SELECT b.id AS batch_id, b.item_id, b.batch_no, b.expiry_month, b.qty_on_hand,
              COALESCE(SUM(m.qty_delta), 0) AS ledger_qty
         FROM batches b
         LEFT JOIN stock_movements m ON m.batch_id = b.id
        GROUP BY b.id
       HAVING b.qty_on_hand <> COALESCE(SUM(m.qty_delta), 0)
        ORDER BY b.id`
    )
    .all();
}

function report(db) {
  const checked = db.prepare('SELECT COUNT(*) AS n FROM batches').get().n;
  const drift = findDrift(db);
  return { checked, driftCount: drift.length, drift };
}

if (require.main === module) {
  const db = open();
  const result = report(db);
  console.log(JSON.stringify(result, null, 2));
  db.close();
  if (result.driftCount > 0) process.exitCode = 1;
}

module.exports = { findDrift, report };
