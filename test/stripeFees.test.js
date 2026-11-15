import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { fillStripeFees } from '../src/lib/stripeFees.js';
import { resetDb, addMember, addMembership, getMembership } from './helpers.js';

// Stands in for Stripe: the fee in cents for each session ID; null means not
// settled yet, and a session not listed is one Stripe doesn't have.
function stubStripe(fees) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const id = decodeURIComponent(new URL(url).pathname.split('/').pop());
    if (!(id in fees)) return Response.json({ error: { code: 'resource_missing' } }, { status: 404 });
    const balance = fees[id] === null ? 'txn_pending' : { fee: fees[id] };
    return Response.json({ payment_status: 'paid', payment_intent: { latest_charge: { balance_transaction: balance } } });
  });
}

beforeEach(resetDb);
afterEach(() => vi.restoreAllMocks());

describe('fillStripeFees', () => {
  it('fills in the fees online payments are missing', async () => {
    stubStripe({ cs_new: 91, cs_old: 120, cs_wait: null, cs_gift: 175 });
    const a = await addMember(), b = await addMember(), c = await addMember(), d = await addMember();
    await addMembership(a, 2026, { status: 'active', amount_paid: 21, paid_date: '2026-03-01', payment_method: 'stripe', stripe_session_id: 'cs_new' });
    // Recorded before session IDs had their own column
    await addMembership(b, 2025, { status: 'active', amount_paid: 31, paid_date: '2025-02-01', payment_method: 'stripe', check_number: 'cs_old' });
    await addMembership(c, 2026, { status: 'active', amount_paid: 21, paid_date: '2026-03-02', payment_method: 'stripe', stripe_session_id: 'cs_wait' });
    await addMembership(d, 2026, { status: 'active', amount_paid: 21, paid_date: '2026-03-03', payment_method: 'stripe', stripe_session_id: 'cs_gone' });
    await env.DB.prepare(
      `INSERT INTO donations (donor_type, donation_kind, amount, donation_date, payment_method, stripe_session_id)
       VALUES ('anonymous', 'monetary', 50, '2026-04-01', 'stripe', 'cs_gift')`
    ).run();

    const r = await fillStripeFees(env);

    expect(r).toEqual({ looked_up: 5, filled: 4, left: 1 });
    expect((await getMembership(a, 2026)).stripe_fee).toBe(0.91);
    expect((await getMembership(b, 2025)).stripe_fee).toBe(1.2);
    expect((await getMembership(c, 2026)).stripe_fee).toBeNull();
    // Stripe has no such session, so no money went through it
    expect((await getMembership(d, 2026)).stripe_fee).toBe(0);
    expect((await env.DB.prepare(`SELECT stripe_fee FROM donations`).first()).stripe_fee).toBe(1.75);
  });

  it('leaves payments that are not online, or already have their fee, alone', async () => {
    const lookup = stubStripe({});
    await addMembership(await addMember(), 2026, { status: 'active', amount_paid: 20, payment_method: 'check', check_number: '1042' });
    await addMembership(await addMember(), 2026, { status: 'active', amount_paid: 21, payment_method: 'stripe', stripe_session_id: 'cs_done', stripe_fee: 0.91 });

    expect(await fillStripeFees(env)).toEqual({ looked_up: 0, filled: 0, left: 0 });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('looks up no more than the limit, oldest first', async () => {
    const lookup = stubStripe({ cs_1: 50, cs_2: 50, cs_3: 50 });
    for (const [i, date] of [[3, '2026-03-01'], [1, '2026-01-01'], [2, '2026-02-01']]) {
      await addMembership(await addMember(), 2026, { status: 'active', amount_paid: 21, paid_date: date, payment_method: 'stripe', stripe_session_id: `cs_${i}` });
    }

    expect(await fillStripeFees(env, 2)).toEqual({ looked_up: 2, filled: 2, left: 1 });
    expect(lookup.mock.calls.map(([url]) => new URL(url).pathname.split('/').pop())).toEqual(['cs_1', 'cs_2']);
  });

  it('keeps going when Stripe fails on one payment', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => new Response('down', { status: 500 }))
      .mockImplementationOnce(async () => Response.json({ payment_status: 'paid', payment_intent: { latest_charge: { balance_transaction: { fee: 91 } } } }));
    const a = await addMember(), b = await addMember();
    await addMembership(a, 2026, { status: 'active', amount_paid: 21, paid_date: '2026-01-01', payment_method: 'stripe', stripe_session_id: 'cs_a' });
    await addMembership(b, 2026, { status: 'active', amount_paid: 21, paid_date: '2026-01-02', payment_method: 'stripe', stripe_session_id: 'cs_b' });

    expect(await fillStripeFees(env)).toEqual({ looked_up: 2, filled: 1, left: 1 });
    expect((await getMembership(b, 2026)).stripe_fee).toBe(0.91);
  });
});
