/**
 * Stripe's fee on each online payment, so the treasurer report can show what
 * the club actually received.
 *
 * A Checkout session doesn't carry the fee; it is on the balance transaction
 * behind the session's charge. The webhook looks it up right after a payment,
 * and the nightly run catches up any it missed: payments made before fees were
 * tracked, and the occasional one Stripe had not settled yet.
 */

// Lookups per nightly run. The free Workers plan allows 50 outside requests
// per run, and the backup shares that run.
export const FEE_LOOKUPS_PER_RUN = 25;

const TABLES = { memberships: 'memberships', donations: 'donations' };

/**
 * The fee Stripe kept on a Checkout session, in dollars. 0 for a session with
 * no charge behind it (nothing was paid) or that this Stripe account doesn't
 * have. null when Stripe hasn't worked the fee out yet; ask again later.
 * Throws when Stripe can't be reached or turns the request down.
 */
export async function lookUpStripeFee(env, sessionId) {
  const url = `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}` +
    '?expand[]=payment_intent.latest_charge.balance_transaction';
  const res = await fetch(url, { headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } });

  if (res.status === 404) return 0;
  if (!res.ok) throw new Error(`Stripe session lookup failed: ${res.status}`);

  const session = await res.json();
  if (session.payment_status === 'no_payment_required') return 0;
  const balance = session.payment_intent?.latest_charge?.balance_transaction;
  if (!balance || typeof balance !== 'object') return null;
  return (balance.fee || 0) / 100;
}

/**
 * Looks up and saves the fee for one payment, found by its session ID, or by
 * row id when given. Never throws: a payment left without its fee is picked
 * up again by the nightly run.
 */
export async function recordStripeFee(env, table, sessionId, id = null) {
  if (!TABLES[table] || !sessionId) return null;
  try {
    const fee = await lookUpStripeFee(env, sessionId);
    if (fee === null) return null;
    const stmt = id
      ? env.DB.prepare(`UPDATE ${TABLES[table]} SET stripe_fee = ? WHERE id = ?`).bind(fee, id)
      : env.DB.prepare(`UPDATE ${TABLES[table]} SET stripe_fee = ? WHERE stripe_session_id = ? AND payment_method = 'stripe'`).bind(fee, sessionId);
    await stmt.run();
    return fee;
  } catch (err) {
    console.error(`recordStripeFee ${table} ${sessionId} failed:`, err);
    return null;
  }
}

/**
 * Fills in the fee for online payments that don't have one yet, oldest first,
 * up to `limit` lookups. Payments recorded before session IDs had their own
 * column keep the ID in check_number. Returns { looked_up, filled, left }.
 */
export async function fillStripeFees(env, limit = FEE_LOOKUPS_PER_RUN) {
  const missing = (table, date) => env.DB.prepare(`
    SELECT * FROM (
      SELECT '${table}' AS tbl, id, ${date} AS paid,
             coalesce(stripe_session_id, CASE WHEN substr(check_number, 1, 3) = 'cs_' THEN check_number END) AS session_id
      FROM ${table}
      WHERE payment_method = 'stripe' AND stripe_fee IS NULL
    ) WHERE session_id IS NOT NULL
  `);
  const [ms, dn] = await env.DB.batch([missing('memberships', 'paid_date'), missing('donations', 'donation_date')]);
  const all = [...ms.results, ...dn.results].sort((a, b) => (a.paid || '').localeCompare(b.paid || ''));

  let looked = 0, filled = 0;
  for (const row of all.slice(0, limit)) {
    looked++;
    if (await recordStripeFee(env, row.tbl, row.session_id, row.id) !== null) filled++;
  }
  return { looked_up: looked, filled, left: all.length - filled };
}
