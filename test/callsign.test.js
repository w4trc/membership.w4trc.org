import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../src/index.js';
import { isUsCallsign } from '../src/lib/normalize.js';
import { resetDb } from './helpers.js';

describe('US callsign format', () => {
  it.each(['W4TRC', 'KT4ABC', 'K4X', 'N4AB', 'WA4XYZ', 'AB1CD', 'AL7Q', 'KH6XY', 'KP4AA', 'kt4abc', ' W4TRC '])(
    'accepts %s', (cs) => expect(isUsCallsign(cs)).toBe(true));

  it.each(['KT44ABC', 'K4T4', 'W44TRC', '4TRC', 'W4', 'W4ABCD', 'AM4AB', 'VE3ABC', 'G4ABC', 'KTT4AB', 'W4TRC/P', 'W-4TRC', '', null])(
    'rejects %s', (cs) => expect(isUsCallsign(cs)).toBe(false));
});

describe('self-registration', () => {
  beforeEach(resetDb);

  async function register(callsign) {
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request('https://members.w4trc.org/api/portal/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.7' },
      body: JSON.stringify({ callsign, firstName: 'Pat', lastName: 'Test', email: 'pat@example.com', password: 'correct horse battery' }),
    }), env, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  }

  it('turns away a callsign with two numbers and creates nothing', async () => {
    const res = await register('KT44ABC');
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/US callsign/);
    expect((await env.DB.prepare('SELECT COUNT(*) n FROM members').first()).n).toBe(0);
    expect((await env.DB.prepare('SELECT COUNT(*) n FROM users').first()).n).toBe(0);
  });

  it('still lets someone register without a callsign', async () => {
    const res = await register(null);
    expect(res.status).toBeLessThan(300);
  });
});
