/**
 * KARC Membership System - Main Worker
 * Kingsport Amateur Radio Club (W4TRC)
 * members.w4trc.org
 */

import * as Sentry from '@sentry/cloudflare';
import logoData              from './logo.png';
import { handleAuth }        from './routes/auth.js';
import { handleMembers }     from './routes/members.js';
import { handleMemberships } from './routes/memberships.js';
import { handleDonations }   from './routes/donations.js';
import { handleReminders }   from './routes/reminders.js';
import { handleNotes }       from './routes/notes.js';
import { handleAdmin, handleWeeklyRoundup, sendWeeklyRoundupEmail } from './routes/admin.js';
import { handleLookup }      from './routes/lookup.js';
import { handleSetup }       from './routes/setup.js';
import { handleProspects }   from './routes/prospects.js';
import { handlePrint, handlePrintTreasurer, handlePrintCredential } from './routes/print.js';
import { handlePrintAgenda } from './routes/printAgenda.js';
import { handlePortal, handleRegisterPage, handleDirectoryPage } from './routes/portal.js';
import { handleStripe }      from './routes/stripe.js';
import { handleDonatePage }  from './routes/donate.js';
import { handleDemoCheckout } from './routes/demo.js';
import { handlePrintLabels, handleItemLink } from './routes/labels.js';
import { handleMeetings }    from './routes/meetings.js';
import { handleAgendas }     from './routes/agendas.js';
import { handleOfficers }    from './routes/officers.js';
import { handleInventory }   from './routes/inventory.js';
import { handleRepeaters }   from './routes/repeaters.js';
import { handleMcp }         from './routes/mcp.js';
import { serveUI }           from './ui.js';
import { corsHeaders, jsonError } from './lib/response.js';
import { requireAuth, mayCallApi, cleanExpiredSessions } from './lib/auth.js';
import { rateLimit }         from './lib/rateLimit.js';
import { activateRenewedMembers } from './lib/duesYear.js';
import { backupDatabase, backupStatus } from './lib/backup.js';
import { syncGoogleGroups } from './lib/googleGroups.js';
import { checkFccLicensees } from './lib/fccLicensees.js';
import { fillStripeFees }    from './lib/stripeFees.js';

const FCC_CHECK_HOUR_UTC = 14;

// ── Health check ────────────────────────────────────────────────────────
// Public, unauthenticated endpoint for uptime monitors. Verifies the worker
// is running, that D1 is reachable, and that the daily backup is current;
// does not leak any sensitive data.
async function handleHealth(env) {
  const checks = { db: 'ok', backup: 'ok' };
  let healthy = true;
  let lastBackup = null;

  try {
    await env.DB.prepare('SELECT 1').first();
  } catch (err) {
    checks.db = 'error';
    healthy = false;
  }

  try {
    const backup = await backupStatus(env);
    checks.backup = backup.status;
    lastBackup = backup.last_backup;
  } catch (err) {
    checks.backup = 'error';
  }
  if (checks.backup !== 'ok') healthy = false;

  return new Response(
    JSON.stringify({
      status: healthy ? 'ok' : 'error',
      time: new Date().toISOString(),
      checks,
      last_backup: lastBackup,
    }),
    {
      status: healthy ? 200 : 503,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    }
  );
}

export default Sentry.withSentry(
  (env) => ({
    dsn: 'https://63f0e4b4c18a33b74a050a76b04b9678@o4509799469547520.ingest.us.sentry.io/4511391391809536',
    tracesSampleRate: 0.1,
    enableLogs: true,
    // Errors are reported without visitors' IP addresses, cookies or headers
    sendDefaultPii: false,
  }),
  {
  async fetch(request, env, ctx) {
    const url    = new URL(request.url);
    const path   = url.pathname;
    const method = request.method;

    // CORS preflight
    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(request, env),
      });
    }

    // ── Logo asset ─────────────────────────────────────────────────────
    if (path === '/logo.png') {
      return new Response(logoData, {
        headers: {
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=86400',
        },
      });
    }

    // ── Health check (public, for uptime monitoring) ────────────────────
    if (path === '/health') {
      return handleHealth(env);
    }

    // ── Print directory (auth required) ────────────────────────────────
    if (path === '/print') {
      return handlePrint(request, env);
    }
    if (path === '/print/treasurer') {
      return handlePrintTreasurer(request, env);
    }
    if (path === '/print/agenda') {
      return handlePrintAgenda(request, env);
    }
    if (path === '/print/labels') {
      return handlePrintLabels(request, env);
    }
    if (path === '/print/certificate' || path === '/print/card') {
      return handlePrintCredential(request, env, path === '/print/card' ? 'card' : 'certificate');
    }

    // ── Public portal pages ─────────────────────────────────────────────
    if (path === '/register') {
      return handleRegisterPage();
    }
    if (path === '/directory') {
      return handleDirectoryPage(request, env);
    }
    if (path === '/donate') {
      return handleDonatePage(env);
    }

    // ── Equipment label QR codes: the item for officers, contact info for anyone else
    if (path.startsWith('/i/')) {
      return handleItemLink(request, env, () => serveUI(request, env));
    }

    // ── MCP server for AI agents (bearer token, see src/routes/mcp.js) ──
    if (path === '/mcp') {
      return handleMcp(request, env);
    }

    // ── Static UI (everything non-API) ──────────────────────────────────
    if (!path.startsWith('/api/')) {
      return serveUI(request, env);
    }

    // ── API routes ───────────────────────────────────────────────────────
    try {
      // ── One-time setup endpoint (disabled after first use) ────────────
      if (path === '/api/setup' && method === 'POST') {
        return handleSetup(request, env);
      }

      // Auth routes (login/logout) — rate-limited, no auth required
      if (path.startsWith('/api/auth/')) {
        const rl = await rateLimit(request, env);
        if (rl) return rl;
        return handleAuth(request, env, path);
      }

      // Portal routes — mix of public and authenticated (portal.js handles internally)
      if (path.startsWith('/api/portal/')) {
        const rl = await rateLimit(request, env);
        if (rl) return rl;
        return handlePortal(request, env, path);
      }

      // Stripe webhook — public (signature-verified inside stripe.js)
      if (path === '/api/stripe/webhook' && method === 'POST') {
        return handleStripe(request, env, path);
      }

      // Public donation checkout (the /donate page) — no login, strictly rate-limited
      if (path === '/api/stripe/create-public-donation-checkout' && method === 'POST') {
        const rl = await rateLimit(request, env, 'donate');
        if (rl) return rl;
        return handleStripe(request, env, path);
      }

      // Renewal demo checkout (/demo) — no login, Stripe test mode only, nothing stored
      if (path === '/api/demo/checkout' && method === 'POST') {
        const rl = await rateLimit(request, env, 'demo');
        if (rl) return rl;
        return handleDemoCheckout(request, env);
      }

      // Weekly roundup — cron-triggered, secured by CRON_SECRET (no session required)
      if (path === '/api/admin/weekly-roundup' && method === 'POST') {
        return handleWeeklyRoundup(request, env);
      }

      // All other API routes require authentication
      const authResult = await requireAuth(request, env);
      if (!authResult.ok) {
        return jsonError(authResult.error, 401);
      }
      const user = authResult.user;

      // Members get only the few areas listed in mayCallApi(); the rest is for
      // officers. Each route still makes its own finer checks (admin-only, etc.).
      if (!mayCallApi(user, path)) {
        return jsonError('Forbidden', 403);
      }

      // Stripe authenticated routes (e.g. create-checkout)
      if (path.startsWith('/api/stripe/')) {
        return handleStripe(request, env, path, user);
      }

      // Callsign lookup proxy
      if (path.startsWith('/api/lookup/')) {
        return handleLookup(request, env, path, user);
      }

      // Memberships — must be checked before /api/members (prefix overlap)
      if (path.startsWith('/api/memberships')) {
        return handleMemberships(request, env, path, user);
      }

      // Renewal reminder emails (sent by an officer, never on a schedule)
      if (path.startsWith('/api/reminders')) {
        return handleReminders(request, env, path, user);
      }

      // Donations
      if (path.startsWith('/api/donations')) {
        return handleDonations(request, env, path, user);
      }

      // Meeting attendance
      if (path.startsWith('/api/meetings')) {
        return handleMeetings(request, env, path, user);
      }

      // Meeting agendas
      if (path.startsWith('/api/agendas')) {
        return handleAgendas(request, env, path, user);
      }

      // Officer history
      if (path.startsWith('/api/officers')) {
        return handleOfficers(request, env, path, user);
      }

      // Equipment inventory
      if (path.startsWith('/api/inventory')) {
        return handleInventory(request, env, path, user);
      }

      // Club repeaters
      if (path.startsWith('/api/repeaters')) {
        return handleRepeaters(request, env, path, user);
      }

      // Members CRUD
      if (path.startsWith('/api/members')) {
        return handleMembers(request, env, path, user);
      }

      // Notes
      if (path.startsWith('/api/notes')) {
        return handleNotes(request, env, path, user);
      }

      // Local hams / prospects
      if (path.startsWith('/api/prospects')) {
        return handleProspects(request, env, path, user);
      }

      // Admin-only routes
      if (path.startsWith('/api/admin/')) {
        return handleAdmin(request, env, path, user);
      }

      return jsonError('Not found', 404);

    } catch (err) {
      console.error('Unhandled error:', err);
      return jsonError('Internal server error', 500);
    }
  },

  // ── Scheduled cleanup and backup (Cron Trigger, see wrangler.toml) ─────
  async scheduled(controller, env, ctx) {
    // Hourly trigger: Google Groups sync only
    if (controller.cron === '15 * * * *') {
      ctx.waitUntil(
        syncGoogleGroups(env)
          .then(r => { if (r.error) console.error('syncGoogleGroups failed:', r.error); })
          .catch(err => console.error('syncGoogleGroups failed:', err))
      );
      // Once a day (14:15 UTC, mid-morning Eastern, after the FCC posts its
      // daily files): add new area licensees to the prospects list. Kept off
      // the 08:00 run so it doesn't share CPU time with the backup.
      if (new Date(controller.scheduledTime).getUTCHours() === FCC_CHECK_HOUR_UTC) {
        ctx.waitUntil(
          checkFccLicensees(env, new Date(controller.scheduledTime))
            .then(r => console.log('FCC licensee check:', JSON.stringify(r)))
            .catch(err => console.error('checkFccLicensees failed:', err))
        );
      }
      return;
    }

    // Sunday evening: weekly roundup email to the board
    if (controller.cron === '0 23 * * SUN') {
      ctx.waitUntil(
        sendWeeklyRoundupEmail(env, new Date(controller.scheduledTime))
          .then(r => console.log('Weekly roundup:', JSON.stringify(r)))
          .catch(err => console.error('sendWeeklyRoundupEmail failed:', err))
      );
      return;
    }

    ctx.waitUntil(cleanExpiredSessions(env).catch(err => console.error('cleanExpiredSessions failed:', err)));
    ctx.waitUntil(activateRenewedMembers(env).catch(err => console.error('activateRenewedMembers failed:', err)));
    ctx.waitUntil(
      fillStripeFees(env)
        .then(r => { if (r.looked_up) console.log('Stripe fees:', JSON.stringify(r)); })
        .catch(err => console.error('fillStripeFees failed:', err))
    );
    ctx.waitUntil(
      backupDatabase(env)
        .then(b => console.log(`Backup ${b.key}: ${b.rows} rows, ${b.size} bytes`))
        .catch(err => console.error('backupDatabase failed:', err))
    );
  },
});

