// @ts-check
/**
 * Write clean orders to PostgreSQL. Idempotent: re-importing the same export
 * updates rows instead of duplicating them (orders keyed by "<source>:<order id>").
 */

const CHUNK = 500;

/**
 * @param {import('./db/index.js').Db} db
 * @param {import('./importers/normalize.js').CleanOrder[]} orders
 * @param {{ source?: string }} [opts]
 */
export async function ingestOrders(db, orders, { source = 'csv' } = {}) {
  if (!orders.length) return { customers: 0, inserted: 0, updated: 0 };

  // One customer row per id; keep the earliest order date and the latest non-empty contact data.
  /** @type {Map<string, { id: string, email: string | null, name: string | null, country: string | null, firstSeen: Date }>} */
  const customers = new Map();
  for (const o of [...orders].sort((a, b) => a.orderedAt.getTime() - b.orderedAt.getTime())) {
    const c = customers.get(o.customerId);
    if (!c) customers.set(o.customerId, { id: o.customerId, email: o.email, name: o.name, country: o.country, firstSeen: o.orderedAt });
    else {
      c.email = o.email ?? c.email;
      c.name = o.name ?? c.name;
      c.country = o.country ?? c.country;
    }
  }

  return db.transaction(async (tx) => {
    const custList = [...customers.values()];
    for (let i = 0; i < custList.length; i += CHUNK) {
      const chunk = custList.slice(i, i + CHUNK);
      await tx.query(
        `INSERT INTO customers (id, email, name, country, source, first_seen)
         SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::timestamptz[])
         ON CONFLICT (id) DO UPDATE SET
           email = COALESCE(EXCLUDED.email, customers.email),
           name = COALESCE(EXCLUDED.name, customers.name),
           country = COALESCE(EXCLUDED.country, customers.country),
           first_seen = LEAST(customers.first_seen, EXCLUDED.first_seen),
           updated_at = now()`,
        [
          chunk.map((c) => c.id), chunk.map((c) => c.email), chunk.map((c) => c.name),
          chunk.map((c) => c.country), chunk.map(() => source), chunk.map((c) => c.firstSeen.toISOString()),
        ],
      );
    }

    let inserted = 0;
    let updated = 0;
    for (let i = 0; i < orders.length; i += CHUNK) {
      const chunk = orders.slice(i, i + CHUNK);
      const rows = await tx.query(
        `INSERT INTO orders (id, customer_id, ordered_at, amount, refunded_amount, original_amount, original_currency, status, channel, source)
         SELECT * FROM unnest($1::text[], $2::text[], $3::timestamptz[], $4::numeric[], $5::numeric[], $6::numeric[], $7::text[], $8::text[], $9::text[], $10::text[])
         ON CONFLICT (id) DO UPDATE SET
           customer_id = EXCLUDED.customer_id, ordered_at = EXCLUDED.ordered_at, amount = EXCLUDED.amount,
           refunded_amount = EXCLUDED.refunded_amount, original_amount = EXCLUDED.original_amount,
           original_currency = EXCLUDED.original_currency, status = EXCLUDED.status,
           channel = COALESCE(EXCLUDED.channel, orders.channel), imported_at = now()
         RETURNING (xmax = 0) AS inserted`,
        [
          chunk.map((o) => o.orderId), chunk.map((o) => o.customerId), chunk.map((o) => o.orderedAt.toISOString()),
          chunk.map((o) => o.amount), chunk.map((o) => o.refundedAmount), chunk.map((o) => o.originalAmount),
          chunk.map((o) => o.originalCurrency), chunk.map((o) => o.status), chunk.map((o) => o.channel), chunk.map(() => source),
        ],
      );
      for (const r of rows) r.inserted ? inserted++ : updated++;
    }
    return { customers: customers.size, inserted, updated };
  });
}
