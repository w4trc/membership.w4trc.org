/**
 * Members routes
 * GET    /api/members              - list/search
 * POST   /api/members              - create (board+)
 * GET    /api/members/:id          - single member detail
 * PUT    /api/members/:id          - update (board+)
 * DELETE /api/members/:id          - admin only
 * GET    /api/members/:id/history  - membership year history
 * GET    /api/members/:id/merge?into=ID - what merging this record into another would do (admin)
 * POST   /api/members/:id/merge    - merge this record into { into: ID } and delete it (admin)
 */

import { duesYear } from '../lib/duesYear.js';
import { clubToday, clubYear } from '../lib/clubDate.js';
import { goodStandingYears } from '../lib/standing.js';
import { isAdmin, isBoardOrAbove } from '../lib/auth.js';
import { jsonResponse, jsonError }  from '../lib/response.js';
import { audit }                    from '../lib/audit.js';
import { normalizeName }            from '../lib/normalize.js';
import { mergePlan, mergeMembers, mergeLabel } from '../lib/mergeMembers.js';

// Route dispatcher
export async function handleMembers(request, env, path, user) {
  const method  = request.method;
  const url     = new URL(request.url);

  // Parse path segments
  // /api/members           → ['', 'api', 'members']
  // /api/members/42        → ['', 'api', 'members', '42']
  // /api/members/42/history → ['', 'api', 'members', '42', 'history']
  const segments = path.split('/');
  const seg3     = segments[3] || null;

  if (seg3 === 'export') {
    if (method !== 'GET') return jsonError('Method not allowed', 405);
    if (!isBoardOrAbove(user)) return jsonError('Forbidden', 403);
    return exportMembers(request, env, url);
  }

  const memberId = seg3 ? parseInt(seg3, 10) : null;
  const sub      = segments[4] || null;

  if (!memberId) {
    if (method === 'GET')  return listMembers(request, env, user, url);
    if (method === 'POST') return createMember(request, env, user);
    return jsonError('Method not allowed', 405);
  }

  if (sub === 'history')          return getMemberHistory(request, env, user, memberId);
  if (sub === 'resolve-callsign') return resolveCallsignMismatch(request, env, user, memberId);
  if (sub === 'merge')            return mergeMember(request, env, user, memberId, url);

  if (method === 'GET')    return getMember(request, env, user, memberId);
  if (method === 'PUT')    return updateMember(request, env, user, memberId);
  if (method === 'DELETE') return deleteMember(request, env, user, memberId);

  return jsonError('Method not allowed', 405);
}

// ── GET /api/members ──────────────────────────────────────────────────────────
async function listMembers(request, env, user, url) {
  const search   = url.searchParams.get('q')         || '';
  const status   = url.searchParams.get('status')    || 'all'; // all|active|inactive|silent_key
  const year     = url.searchParams.get('year')      || '';
  const page     = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10));
  const pageSize = 50;
  const offset   = (page - 1) * pageSize;

  let where  = [];
  let params = [];

  if (search) {
    where.push(`(m.callsign LIKE ? OR m.first_name LIKE ? OR m.last_name LIKE ? OR m.email LIKE ?)`);
    const s = `%${search}%`;
    params.push(s, s, s, s);
  }
  if (status === 'active')     { where.push('m.is_active = 1'); }
  if (status === 'inactive')   { where.push('m.is_active = 0'); where.push('m.is_silent_key = 0'); }
  if (status === 'silent_key') { where.push('m.is_silent_key = 1'); }

  const arrl = url.searchParams.get('arrl') || 'all';
  if (arrl === 'arrl')    { where.push('m.is_arrl_member = 1'); }
  if (arrl === 'nonarrl') { where.push('m.is_arrl_member = 0'); }

  const eastman = url.searchParams.get('eastman') || 'all';
  if (eastman === 'eastman')    { where.push('m.is_eastman_member = 1'); }
  if (eastman === 'noneastman') { where.push('m.is_eastman_member = 0'); }

  const licClass = url.searchParams.get('class') || 'all';
  if (licClass !== 'all') { where.push('m.license_class = ?'); params.push(licClass); }

  const whereSQL = where.length ? 'WHERE ' + where.join(' AND ') : '';

  // If filtering by membership year, join memberships
  let joinSQL = '';
  if (year) {
    joinSQL = `JOIN memberships ms ON ms.member_id = m.id AND ms.year = ?`;
    params.unshift(parseInt(year, 10)); // prepend year param
    // Need to adjust param order — rebuild cleanly:
    params = year ? [parseInt(year, 10), ...params.slice(1)] : params;
  }

  // Get total count
  const countParams = [...params];
  const countSQL = `SELECT COUNT(*) as total FROM members m ${joinSQL} ${whereSQL}`;
  const countRow  = await env.DB.prepare(countSQL).bind(...countParams).first();
  const total     = countRow?.total || 0;

  // Get page of results
  const dataSQL = `
    SELECT m.id, m.callsign, m.first_name, m.last_name, m.email,
           m.phone, m.city, m.state, m.license_class, m.membership_type,
           m.is_active, m.is_silent_key, m.is_arrl_member, m.is_eastman_member, m.callsign_mismatch, m.joined_date,
           (SELECT ms2.status FROM memberships ms2
            WHERE ms2.member_id = m.id AND ms2.year = strftime('%Y', 'now')
            LIMIT 1) AS current_year_status,
           (SELECT ms2.amount_paid FROM memberships ms2
            WHERE ms2.member_id = m.id AND ms2.year = strftime('%Y', 'now')
            LIMIT 1) AS current_year_paid,
           (SELECT ms2.covered_by_member_id FROM memberships ms2
            WHERE ms2.member_id = m.id AND ms2.year = strftime('%Y', 'now')
            LIMIT 1) AS current_year_covered_by,
           (SELECT ms2.payment_method FROM memberships ms2
            WHERE ms2.member_id = m.id AND ms2.year = strftime('%Y', 'now')
            LIMIT 1) AS current_year_payment_method
    FROM members m ${joinSQL}
    ${whereSQL}
    ORDER BY m.last_name ASC, m.first_name ASC
    LIMIT ? OFFSET ?
  `;
  const { results } = await env.DB.prepare(dataSQL)
    .bind(...params, pageSize, offset)
    .all();

  return jsonResponse({
    members: results,
    pagination: { page, pageSize, total, pages: Math.ceil(total / pageSize) },
  });
}

// ── GET /api/members/export ───────────────────────────────────────────────────
async function exportMembers(request, env, url) {
  const search  = url.searchParams.get('q')       || '';
  const status  = url.searchParams.get('status')  || 'all';
  const arrl    = url.searchParams.get('arrl')    || 'all';
  const eastman = url.searchParams.get('eastman') || 'all';
  const year    = url.searchParams.get('year')    || '';

  let where  = [];
  let params = [];

  if (search) {
    where.push(`(m.callsign LIKE ? OR m.first_name LIKE ? OR m.last_name LIKE ? OR m.email LIKE ?)`);
    const s = `%${search}%`;
    params.push(s, s, s, s);
  }
  if (status === 'active')     { where.push('m.is_active = 1'); }
  if (status === 'inactive')   { where.push('m.is_active = 0'); where.push('m.is_silent_key = 0'); }
  if (status === 'silent_key') { where.push('m.is_silent_key = 1'); }
  if (arrl === 'arrl')    { where.push('m.is_arrl_member = 1'); }
  if (arrl === 'nonarrl') { where.push('m.is_arrl_member = 0'); }
  if (eastman === 'eastman')    { where.push('m.is_eastman_member = 1'); }
  if (eastman === 'noneastman') { where.push('m.is_eastman_member = 0'); }

  const licClass = url.searchParams.get('class') || 'all';
  if (licClass !== 'all') { where.push('m.license_class = ?'); params.push(licClass); }

  let joinSQL = '';
  if (year) {
    joinSQL = `JOIN memberships ms ON ms.member_id = m.id AND ms.year = ?`;
    params = [parseInt(year, 10), ...params];
  }

  const whereSQL = where.length ? 'WHERE ' + where.join(' AND ') : '';

  const sql = `
    SELECT m.callsign, m.first_name, m.last_name, m.email, m.phone,
           m.address, m.city, m.state, m.zip,
           m.license_class, m.license_expiry, m.license_status,
           m.membership_type, m.is_active, m.is_silent_key, m.is_arrl_member, m.is_eastman_member,
           m.joined_date,
           (SELECT ms2.status FROM memberships ms2
            WHERE ms2.member_id = m.id AND ms2.year = strftime('%Y', 'now')
            LIMIT 1) AS current_year_status,
           (SELECT ms2.amount_paid FROM memberships ms2
            WHERE ms2.member_id = m.id AND ms2.year = strftime('%Y', 'now')
            LIMIT 1) AS current_year_paid
    FROM members m ${joinSQL}
    ${whereSQL}
    ORDER BY m.last_name ASC, m.first_name ASC
    LIMIT 10000
  `;
  const { results } = await env.DB.prepare(sql).bind(...params).all();

  const headers = [
    'Callsign','First Name','Last Name','Email','Phone',
    'Address','City','State','ZIP',
    'License Class','License Expiry','License Status',
    'Membership Type','Active','Silent Key','ARRL Member','Eastman Member',
    'Joined Date','Current Year Status','Current Year Paid',
  ];

  function csvCell(v) {
    if (v == null) return '';
    const s = String(v);
    return (s.includes(',') || s.includes('"') || s.includes('\n'))
      ? '"' + s.replace(/"/g, '""') + '"'
      : s;
  }

  const rows = results.map(m => [
    m.callsign, m.first_name, m.last_name, m.email, m.phone,
    m.address, m.city, m.state, m.zip,
    m.license_class, m.license_expiry, m.license_status,
    m.membership_type,
    m.is_active ? 'Yes' : 'No',
    m.is_silent_key ? 'Yes' : 'No',
    m.is_arrl_member ? 'Yes' : 'No',
    m.is_eastman_member ? 'Yes' : 'No',
    m.joined_date, m.current_year_status, m.current_year_paid,
  ].map(csvCell).join(','));

  const csv = [headers.join(','), ...rows].join('\r\n');
  const date = clubToday();

  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="w4trc-members-${date}.csv"`,
    },
  });
}

// ── GET /api/members/:id ──────────────────────────────────────────────────────
async function getMember(request, env, user, memberId) {
  const member = await env.DB.prepare(
    `SELECT m.*,
            (SELECT json_group_array(json_object(
               'id', ms.id, 'year', ms.year, 'status', ms.status,
               'membership_type', ms.membership_type, 'amount_due', ms.amount_due,
               'amount_paid', ms.amount_paid, 'paid_date', ms.paid_date,
               'payment_method', ms.payment_method, 'check_number', ms.check_number,
               'notes', ms.notes,
               'covered_by_member_id', ms.covered_by_member_id,
               'covered_by_callsign',    (SELECT cb.callsign    FROM members cb WHERE cb.id = ms.covered_by_member_id),
               'covered_by_first_name',  (SELECT cb.first_name  FROM members cb WHERE cb.id = ms.covered_by_member_id),
               'covered_by_last_name',   (SELECT cb.last_name   FROM members cb WHERE cb.id = ms.covered_by_member_id)
             )) FROM memberships ms WHERE ms.member_id = m.id
            ) AS memberships_json,
            (SELECT json_group_array(json_object(
               'id', n.id, 'note_text', n.note_text, 'is_private', n.is_private,
               'created_at', n.created_at,
               'author_email', (SELECT u2.email FROM users u2 WHERE u2.id = n.author_id)
             )) FROM notes n WHERE n.member_id = m.id
            ) AS notes_json,
            (SELECT json_group_array(json_object(
               'id', d.id, 'donation_kind', d.donation_kind, 'amount', d.amount,
               'item_description', d.item_description, 'estimated_value', d.estimated_value,
               'donation_date', d.donation_date, 'payment_method', d.payment_method,
               'check_number', d.check_number, 'notes', d.notes, 'created_at', d.created_at
             )) FROM donations d WHERE d.member_id = m.id
            ) AS donations_json
     FROM members m WHERE m.id = ?`
  ).bind(memberId).first();

  if (!member) return jsonError('Member not found', 404);

  // Parse JSON subfields
  try { member.memberships = JSON.parse(member.memberships_json || '[]'); } catch { member.memberships = []; }
  try { member.notes       = JSON.parse(member.notes_json       || '[]'); } catch { member.notes = []; }
  try { member.donations   = JSON.parse(member.donations_json   || '[]'); } catch { member.donations = []; }
  // An ORDER BY beside json_group_array sorts the one aggregated row, not the
  // array, so the arrays come back in insertion order: sort them here, newest first.
  const desc = (a, b) => (a < b ? 1 : a > b ? -1 : 0);
  member.memberships.sort((a, b) => b.year - a.year);
  member.notes.sort((a, b) => desc(a.created_at, b.created_at) || b.id - a.id);
  member.donations.sort((a, b) => desc(a.donation_date, b.donation_date) || b.id - a.id);
  delete member.memberships_json;
  delete member.notes_json;
  delete member.donations_json;

  // Years a membership certificate and card can be printed for
  const year = clubYear();
  member.credential_years = await goodStandingYears(env, memberId, [year, duesYear()]);

  // Filter private notes for non-board users (future member portal)
  if (!isBoardOrAbove(user)) {
    member.notes = member.notes.filter(n => !n.is_private);
  }

  return jsonResponse(member);
}

// ── POST /api/members ─────────────────────────────────────────────────────────
async function createMember(request, env, user) {
  if (!isBoardOrAbove(user)) return jsonError('Forbidden', 403);

  let body;
  try { body = await request.json(); } catch { return jsonError('Invalid JSON', 400); }

  const required = ['first_name', 'last_name'];
  for (const f of required) {
    if (!body[f]?.trim()) return jsonError(`${f} is required`, 400);
  }

  // Normalize callsign
  if (body.callsign) body.callsign = body.callsign.toUpperCase().trim();

  // Check callsign uniqueness
  if (body.callsign) {
    const existing = await env.DB.prepare(
      'SELECT id FROM members WHERE callsign = ?'
    ).bind(body.callsign).first();
    if (existing) return jsonError(`Callsign ${body.callsign} already exists`, 409);
  }

  const result = await env.DB.prepare(`
    INSERT INTO members (
      callsign, first_name, last_name, email, phone,
      address, city, state, zip,
      license_class, license_expiry, license_status,
      membership_type, joined_date, is_active, is_arrl_member, is_eastman_member,
      bio, interests, emergency_name, emergency_phone
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).bind(
    body.callsign         || null,
    normalizeName(body.first_name),
    normalizeName(body.last_name),
    body.email            || null,
    body.phone            || null,
    body.address          || null,
    body.city             || null,
    body.state            || null,
    body.zip              || null,
    body.license_class    || null,
    body.license_expiry   || null,
    body.license_status   || null,
    body.membership_type  || 'individual',
    body.joined_date      || clubToday(),
    body.is_active !== undefined ? (body.is_active ? 1 : 0) : 1,
    body.is_arrl_member ? 1 : 0,
    body.is_eastman_member ? 1 : 0,
    body.bio              || null,
    body.interests        || null,
    body.emergency_name   || null,
    body.emergency_phone  || null,
  ).run();

  const newId = result.meta.last_row_id;
  await audit(env, { userId: user.id, action: 'member.create', targetType: 'member', targetId: newId, detail: { callsign: body.callsign }, request });

  // Auto-create current-year membership record if requested (or always for Eastman members)
  const isEastman = body.is_eastman_member ? true : false;
  if (body.create_membership || isEastman) {
    const year = clubYear();
    const isLifetimeHonorary = body.membership_type === 'lifetime_honorary';
    const duesType = isLifetimeHonorary ? 'individual' : (body.membership_type || 'individual');
    const amtDue  = (isLifetimeHonorary || isEastman) ? 0.00 : (body.membership_type === 'family' ? 30.00 : 20.00);
    const status  = isLifetimeHonorary ? 'honorary' : 'active';
    await env.DB.prepare(`
      INSERT OR IGNORE INTO memberships
        (member_id, year, status, membership_type, amount_due, amount_paid, paid_date, payment_method, check_number, recorded_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      newId, year, status, duesType, amtDue,
      isEastman        ? null         : isLifetimeHonorary ? null : (body.ms_amount_paid    || null),
      isEastman        ? null         : isLifetimeHonorary ? null : (body.ms_paid_date      || null),
      isEastman        ? 'eastman'    : isLifetimeHonorary ? null : (body.ms_payment_method || null),
      isEastman        ? null         : isLifetimeHonorary ? null : (body.ms_check_number   || null),
      user.id
    ).run();
  }

  const member = await env.DB.prepare('SELECT * FROM members WHERE id = ?').bind(newId).first();
  return jsonResponse(member, 201);
}

// ── PUT /api/members/:id ──────────────────────────────────────────────────────
async function updateMember(request, env, user, memberId) {
  if (!isBoardOrAbove(user)) return jsonError('Forbidden', 403);

  const existing = await env.DB.prepare('SELECT * FROM members WHERE id = ?').bind(memberId).first();
  if (!existing) return jsonError('Member not found', 404);

  let body;
  try { body = await request.json(); } catch { return jsonError('Invalid JSON', 400); }

  if (body.callsign) body.callsign = body.callsign.toUpperCase().trim();

  // Callsign uniqueness check (excluding this member)
  if (body.callsign && body.callsign !== existing.callsign) {
    const dup = await env.DB.prepare(
      'SELECT id FROM members WHERE callsign = ? AND id != ?'
    ).bind(body.callsign, memberId).first();
    if (dup) return jsonError(`Callsign ${body.callsign} already exists`, 409);
  }

  await env.DB.prepare(`
    UPDATE members SET
      callsign        = ?,
      first_name      = ?,
      last_name       = ?,
      email           = ?,
      phone           = ?,
      address         = ?,
      city            = ?,
      state           = ?,
      zip             = ?,
      license_class   = ?,
      license_expiry  = ?,
      license_status  = ?,
      membership_type = ?,
      joined_date     = ?,
      is_active          = ?,
      is_silent_key      = ?,
      is_arrl_member     = ?,
      is_eastman_member  = ?,
      bio             = ?,
      interests       = ?,
      emergency_name  = ?,
      emergency_phone = ?,
      updated_at      = datetime('now')
    WHERE id = ?
  `).bind(
    body.callsign        ?? existing.callsign,
    body.first_name !== undefined ? normalizeName(body.first_name) : existing.first_name,
    body.last_name  !== undefined ? normalizeName(body.last_name)  : existing.last_name,
    body.email           ?? existing.email,
    body.phone           ?? existing.phone,
    body.address         ?? existing.address,
    body.city            ?? existing.city,
    body.state           ?? existing.state,
    body.zip             ?? existing.zip,
    body.license_class   ?? existing.license_class,
    body.license_expiry  ?? existing.license_expiry,
    body.license_status  ?? existing.license_status,
    body.membership_type ?? existing.membership_type,
    body.joined_date     ?? existing.joined_date,
    // Silent Key forces is_active=0
    body.is_silent_key ? 0 : (body.is_active !== undefined ? (body.is_active ? 1 : 0) : existing.is_active),
    body.is_silent_key !== undefined ? (body.is_silent_key ? 1 : 0) : existing.is_silent_key,
    body.is_arrl_member !== undefined ? (body.is_arrl_member ? 1 : 0) : existing.is_arrl_member,
    body.is_eastman_member !== undefined ? (body.is_eastman_member ? 1 : 0) : existing.is_eastman_member,
    body.bio             ?? existing.bio,
    body.interests       ?? existing.interests,
    body.emergency_name  ?? existing.emergency_name,
    body.emergency_phone ?? existing.emergency_phone,
    memberId,
  ).run();

  await audit(env, { userId: user.id, action: 'member.update', targetType: 'member', targetId: memberId, detail: { before: existing, changes: body }, request });

  const updated = await env.DB.prepare('SELECT * FROM members WHERE id = ?').bind(memberId).first();
  return jsonResponse(updated);
}

// ── DELETE /api/members/:id ───────────────────────────────────────────────────
async function deleteMember(request, env, user, memberId) {
  if (!isAdmin(user)) return jsonError('Forbidden - admin only', 403);

  const member = await env.DB.prepare('SELECT * FROM members WHERE id = ?').bind(memberId).first();
  if (!member) return jsonError('Member not found', 404);

  // Soft delete by default — safer
  await env.DB.prepare(`UPDATE members SET is_active = 0, updated_at = datetime('now') WHERE id = ?`)
    .bind(memberId).run();

  await audit(env, { userId: user.id, action: 'member.delete', targetType: 'member', targetId: memberId, detail: { callsign: member.callsign, name: `${member.first_name} ${member.last_name}` }, request });

  return jsonResponse({ ok: true, message: 'Member deactivated' });
}

// ── GET /api/members/:id/history ─────────────────────────────────────────────
async function getMemberHistory(request, env, user, memberId) {
  const { results } = await env.DB.prepare(
    `SELECT ms.*, u.email as recorded_by_email
     FROM memberships ms
     LEFT JOIN users u ON u.id = ms.recorded_by
     WHERE ms.member_id = ?
     ORDER BY ms.year DESC`
  ).bind(memberId).all();

  return jsonResponse({ memberships: results });
}

// ── POST /api/members/:id/resolve-callsign ────────────────────────────────────
async function resolveCallsignMismatch(request, env, user, memberId) {
  if (!isBoardOrAbove(user)) return jsonError('Forbidden', 403);

  const member = await env.DB.prepare(
    'SELECT * FROM members WHERE id = ?'
  ).bind(memberId).first();
  if (!member) return jsonError('Member not found', 404);
  if (!member.callsign_mismatch) return jsonError('No mismatch flag on this record', 400);

  let body;
  try { body = await request.json(); } catch { return jsonError('Invalid JSON', 400); }
  if (!['keep', 'update'].includes(body.action)) return jsonError('action must be "keep" or "update"', 400);

  if (body.action === 'keep') {
    // Clear the flag — admin confirmed this is still the same person
    await env.DB.prepare(`
      UPDATE members SET callsign_mismatch = 0, hamdb_mismatch_data = NULL, updated_at = datetime('now')
      WHERE id = ?
    `).bind(memberId).run();

    await audit(env, { userId: user.id, action: 'member.callsign_mismatch_resolved', targetType: 'member', targetId: memberId, detail: { resolution: 'kept_existing', callsign: member.callsign }, request });
  } else {
    // Apply HamDB data to the record — the callsign now belongs to someone else
    let hamData;
    try { hamData = JSON.parse(member.hamdb_mismatch_data || '{}'); } catch { hamData = {}; }

    await env.DB.prepare(`
      UPDATE members SET
        first_name         = ?,
        last_name          = ?,
        address            = ?,
        city               = ?,
        state              = ?,
        zip                = ?,
        callsign_mismatch  = 0,
        hamdb_mismatch_data = NULL,
        updated_at         = datetime('now')
      WHERE id = ?
    `).bind(
      hamData.first_name ?? member.first_name,
      hamData.last_name  ?? member.last_name,
      hamData.address    ?? member.address,
      hamData.city       ?? member.city,
      hamData.state      ?? member.state,
      hamData.zip        ?? member.zip,
      memberId,
    ).run();

    await audit(env, { userId: user.id, action: 'member.callsign_mismatch_resolved', targetType: 'member', targetId: memberId, detail: { resolution: 'updated_from_hamdb', callsign: member.callsign, before: { first_name: member.first_name, last_name: member.last_name }, after: hamData }, request });
  }

  const updated = await env.DB.prepare('SELECT * FROM members WHERE id = ?').bind(memberId).first();
  return jsonResponse(updated);
}

// ── GET / POST /api/members/:id/merge ─────────────────────────────────────────
// :id is the duplicate that goes away; `into` is the record that is kept.
async function mergeMember(request, env, user, memberId, url) {
  if (!isAdmin(user)) return jsonError('Forbidden - admin only', 403);

  let intoId;
  if (request.method === 'GET') {
    intoId = parseInt(url.searchParams.get('into'), 10);
  } else if (request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return jsonError('Invalid JSON', 400); }
    intoId = parseInt(body.into, 10);
  } else {
    return jsonError('Method not allowed', 405);
  }

  const plan = await mergePlan(env, memberId, intoId);
  if (plan.error) return jsonError(plan.error, plan.status);

  const { removed, ...preview } = plan;
  if (request.method === 'GET') return jsonResponse(preview);

  if (plan.blockers.length) return jsonError(plan.blockers[0], 409);
  await mergeMembers(env, plan);

  await audit(env, {
    userId: user.id, action: 'member.merge', targetType: 'member', targetId: plan.into.id,
    detail: {
      merged: mergeLabel(plan.from), into: mergeLabel(plan.into),
      removed, fill: plan.fill, dues: plan.dues, counts: plan.counts, login: plan.login,
    },
    request,
  });

  return jsonResponse({ ok: true, ...preview });
}
