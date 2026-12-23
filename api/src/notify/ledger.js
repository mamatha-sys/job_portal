/**
 * The email and SMS delivery ledger (0175).
 *
 *   sendRecorded()    every send through notify/providers.js, written down; email is held to the hourly limit here
 *   recordExternal()  a message that left another way (the embed: TeamLink's login SMS, its mail account)
 *   applyReport()     a real delivery report. The ONLY thing that sets "delivered"
 *   pollSmsStatus()   asks TeamLink about the SMS it sent for the portal
 *   drainOutbox()     sends the email that was waiting for the hourly limit
 *
 * Writing the ledger never breaks a send. No subject, body, password or code is kept in the ledger; a waiting email is
 * stored encrypted (message_outbox) and removed once handled.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { withUser } from '../db.js';
import { config } from '../config.js';

const ENGINE = { userId: '', role: 'admin' };
const HOUR_MS = 3_600_000;
const PRIORITY = { otp: 3, password_reset: 2 };
const EXPIRY_MIN = { password_reset: 45 };
const MAX_TRIES = 5;

const q = (sql, params) => withUser(ENGINE, (c) => c.query(sql, params));
const warn = (what, err) => console.error(`[ledger] ${what}:`, String((err && err.message) || err).slice(0, 200));

/* ---- the hourly email limit ------------------------------------------ */
export const hourlyCap = () => Math.max(1, Math.floor(Number(process.env.PORTAL_MAIL_HOURLY_CAP) || 15));
/** A quarter of the allowance is kept for codes and password resets. */
export const limitFor = (type) => {
  const cap = hourlyCap();
  return PRIORITY[type] ? cap : cap - Math.floor(cap / 4);
};

const recent = [];          // hand-over times seen by this process, used if the database cannot be read
let inFlight = 0;

async function usedThisHour() {
  const cut = Date.now() - HOUR_MS;
  while (recent.length && recent[0] < cut) recent.shift();
  try {
    const n = (await q(`select count(*)::int as n from message_events
      where channel = 'email' and accepted_at > now() - interval '1 hour' and provider is distinct from 'teamlink-email'`)).rows[0].n;
    return n;
  } catch (err) { warn('the hourly count could not be read', err); return recent.length; }
}

export async function emailCapacity(type = 'other') {
  return Math.max(0, limitFor(type) - (await usedThisHour()) - inFlight);
}

/* ---- describing a message -------------------------------------------- */
export function typeOf(args = {}) {
  if (args.type) return String(args.type).slice(0, 60);
  if (args.purpose === 'otp' || args.purpose === 'password_reset') return args.purpose;
  if (args.vars && !Array.isArray(args.vars) && args.vars.temporary_password) return 'login';
  if (args.purpose) return String(args.purpose).slice(0, 60);
  return 'other';
}

const varNames = (vars) => {
  if (Array.isArray(vars)) return vars.map((_, i) => `var${i + 1}`);
  return vars && typeof vars === 'object' ? Object.keys(vars).map((k) => k.slice(0, 60)).slice(0, 40) : [];
};

/** A provider's error text may quote the message: links, codes and every variable's value are taken out of it. */
export function scrubReason(text, args = {}) {
  if (!text) return null;
  let t = String(text);
  const vars = args.vars && typeof args.vars === 'object' ? Object.values(args.vars) : [];
  for (const v of vars.map((x) => String(x == null ? '' : x)).filter((x) => x.length >= 4)) t = t.split(v).join('***');
  t = t.replace(/https?:\/\/\S+/g, '(link)');
  if (typeOf(args) === 'otp') t = t.replace(/\b\d{4,8}\b/g, '***');
  return t.slice(0, 500);
}

const secretKey = () => createHash('sha256').update(`message-ledger|${config.authSecret || 'unset'}`).digest();
const messageKey = (channel, args) => createHmac('sha256', secretKey())
  .update([channel, String(args.to || '').toLowerCase(), args.subject || '', args.text || args.html || ''].join('\u0001'))
  .digest('hex');

function seal(obj) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', secretKey(), iv);
  const body = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
function open(sealed) {
  const b = Buffer.from(sealed, 'base64');
  const d = createDecipheriv('aes-256-gcm', secretKey(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
}

/* ---- writing --------------------------------------------------------- */
const SKIPPED = /^skipped/;

function stateOf(result, reportable) {
  if (result.deferred) return 'queued';
  if (result.status === 'sent') return reportable && result.ref ? 'accepted' : 'unknown';
  if (result.unknown) return 'unknown';
  return 'failed';
}

/** One row for this hand-over; a row still "queued" for the same message is the one updated. -> the row id */
async function write(row) {
  return withUser(ENGINE, async (c) => {
    const handed = row.state === 'accepted' || (row.state === 'unknown' && row.handed);
    const cols = [row.channel, row.type, row.recipient, row.template, row.varNames, row.provider, row.ref, row.ackId,
      row.key, row.state, row.reason, handed, row.state === 'failed'];
    const waiting = row.key ? (await c.query(
      `select id from message_events where message_key = $1 and state = 'queued' order by id desc limit 1 for update`, [row.key])).rows[0] : null;
    let id;
    if (waiting) {
      id = waiting.id;
      await c.query(
        `update message_events set provider = $2, provider_ref = $3, ack_id = $4, state = $5, reason = $6,
                accepted_at = case when $7 then now() end, failed_at = case when $8 then now() end, updated_at = now()
          where id = $1`,
        [id, row.provider, row.ref, row.ackId, row.state, row.reason, handed, row.state === 'failed']);
    } else {
      id = (await c.query(
        `insert into message_events (channel, type, recipient, template, var_names, provider, provider_ref, ack_id, message_key,
                                     state, reason, accepted_at, failed_at, attempt)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,
                 case when $12::boolean then now() end, case when $13::boolean then now() end,
                 1 + (select count(*) from message_events where message_key = $9))
         returning id`, cols)).rows[0].id;
    }
    return id;
  });
}

/* A report can arrive before the row it is about is written: apply it now. */
async function applyEarlier(channel, ref) {
  if (!ref) return;
  const rows = (await q(`select source, status, reason from message_event_reports
      where channel = $1 and provider_ref = $2 and event_id is null order by id`, [channel, ref])).rows;
  for (const r of rows) await move({ channel, ref, state: r.status, reason: r.reason });
}

async function record(channel, args, result, { reportable = false, key = messageKey(channel, args) } = {}) {
  if (SKIPPED.test(String(result.status || ''))) return null;
  try {
    const state = stateOf(result, reportable);
    const id = await write({
      channel, type: typeOf(args), recipient: String(args.to || '').slice(0, 320) || null,
      template: String(args.templateName || args.templateId || (args.waTemplate && args.waTemplate.name) || '').slice(0, 120) || null,
      varNames: varNames(args.vars), provider: result.provider || channel, ref: result.ref ? String(result.ref).slice(0, 200) : null,
      ackId: result.ackId ? String(result.ackId).slice(0, 120) : null, key, state, handed: result.status === 'sent',
      reason: state === 'accepted' ? null : scrubReason(result.error || result.reason || (result.status !== 'sent' ? result.status : null), args),
    });
    if (state === 'accepted') {
      await applyEarlier(channel, result.ref);
      if (result.ackId && result.ackId !== result.ref) await applyEarlier(channel, result.ackId);
    }
    return id;
  } catch (err) { warn('a message could not be recorded', err); return null; }
}

/* ---- waiting for the hourly limit ------------------------------------ */
const KEEP = ['to', 'subject', 'html', 'text', 'vars', 'templateId', 'headers', 'type', 'purpose'];

async function hold(args, key) {
  const type = typeOf(args);
  const reason = `Waiting: the limit of ${hourlyCap()} portal emails an hour is used up. It is sent automatically.`;
  const id = await write({
    channel: 'email', type, recipient: String(args.to).slice(0, 320), template: args.templateId || null, varNames: varNames(args.vars),
    provider: 'email', ref: null, ackId: null, key, state: 'queued', handed: false, reason,
  });
  if (args.defer === 'caller') return { queued: true, reason };
  const payload = seal(Object.fromEntries(KEEP.filter((k) => args[k] !== undefined).map((k) => [k, args[k]])));
  await q(`insert into message_outbox (message_key, event_id, priority, payload, expires_at)
      values ($1,$2,$3,$4, now() + ($5 || ' minutes')::interval) on conflict (message_key) do nothing`,
    [key, id, PRIORITY[type] || 0, payload, String(EXPIRY_MIN[type] || 24 * 60)]);
  return { queued: true, reason };
}

/**
 * The one writer around a provider send.
 *   transmit(args) -> provider result;  attemptable: will it really be handed over;  reportable(result): can a report come.
 *   args.defer (email over the limit): 'outbox' (default) kept and sent later | 'caller' the caller keeps it queued |
 *                                      'never' refused, the reason said (codes are always 'never': they expire)
 */
export async function sendRecorded(channel, args, { transmit, attemptable = true, reportable = () => false }) {
  const type = typeOf(args);
  const key = messageKey(channel, args);
  const limited = channel === 'email' && attemptable;
  if (limited) {
    inFlight += 1;
    const others = inFlight - 1;
    if ((await usedThisHour()) + others >= limitFor(type)) {
      inFlight -= 1;
      const never = args.defer === 'never' || type === 'otp';
      let held = null;
      if (!never) { try { held = await hold(args, key); } catch (err) { warn('a message could not be queued', err); } }
      const error = held ? held.reason : `Not sent: the limit of ${hourlyCap()} portal emails an hour is used up. Please try again later.`;
      /* "failed" is what every caller's own table understands; `deferred` says it is waiting rather than lost */
      const out = { status: 'failed', provider: 'email', error, deferred: !!held, rateLimited: true };
      if (!held) await record(channel, args, out, { key });
      return out;
    }
  }
  try {
    let result;
    try { result = await transmit(args); } catch (err) { await record(channel, args, { status: 'failed', provider: channel, error: err.message }, { key }); throw err; }
    if (result.status === 'sent' && limited) recent.push(Date.now());
    await record(channel, args, result, { reportable: result.status === 'sent' && reportable(result), key });
    /* the same message got out by another route: the waiting copy must not go too */
    if (limited && result.status === 'sent') await q(`delete from message_outbox where message_key = $1 and claimed_at is null`, [key]).catch(() => {});
    return result;
  } finally { if (limited) inFlight -= 1; }
}

export async function recordExternal({ channel, to, type, provider, ref = null, ackId = null, vars, ok, error = null, reportable = false }) {
  try {
    if (ref && (await q(`select 1 from message_events where channel = $1 and provider = $2 and provider_ref = $3`, [channel, provider, ref])).rows.length) return null;
    const args = { to, type, vars };
    return await record(channel, args, { status: ok ? 'sent' : 'failed', provider, ref, ackId, error }, { reportable, key: null });
  } catch (err) { warn('a message could not be recorded', err); return null; }
}

/* ---- reports --------------------------------------------------------- */
/* Forward only: delivered from queued / accepted / unknown; failed wins over everything. */
async function move({ channel, ref, state, reason = null, at = null }) {
  return withUser(ENGINE, async (c) => {
    const rows = (await c.query(
      `select id, state from message_events where channel = $1 and (provider_ref = $2 or ack_id = $2) for update`, [channel, ref])).rows;
    let changed = 0;
    for (const r of rows) {
      const go = state === 'failed' ? r.state !== 'failed' : ['queued', 'accepted', 'unknown'].includes(r.state);
      if (!go) continue;
      await c.query(
        `update message_events set state = $2::text, updated_at = now(),
                delivered_at = case when $2::text = 'delivered' then coalesce($3::timestamptz, now()) else delivered_at end,
                failed_at    = case when $2::text = 'failed'    then coalesce($3::timestamptz, now()) else failed_at end,
                reason = $4
          where id = $1`, [r.id, state, at, state === 'failed' ? (reason || 'the provider reported it as not delivered') : null]);
      changed += 1;
    }
    if (rows.length) {
      await c.query(`update message_event_reports set event_id = $3 where channel = $1 and provider_ref = $2 and event_id is null`, [channel, ref, rows[0].id]);
    }
    await c.query(`select message_log_report($1,$2,$3,$4)`, [channel, ref, state, reason]);
    return { matched: rows.length, changed };
  });
}

/** state: 'delivered' | 'failed' (anything else is not final and changes nothing). The same report twice changes nothing. */
export async function applyReport({ channel, ref, state, reason = null, at = null, source }) {
  const id = String(ref || '').trim().slice(0, 200);
  if (!id || !['delivered', 'failed'].includes(state)) return { matched: 0, changed: 0, ignored: true };
  const why = reason ? String(reason).replace(/https?:\/\/\S+/g, '(link)').slice(0, 300) : null;
  const when = at && !Number.isNaN(new Date(at).getTime()) ? new Date(at) : null;
  const fresh = (await q(
    `insert into message_event_reports (channel, source, provider_ref, status, reason) values ($1,$2,$3,$4,$5)
      on conflict (channel, provider_ref, status) do nothing returning id`,
    [channel, String(source || 'unknown').slice(0, 40), id, state, why])).rows.length;
  if (!fresh) return { matched: 0, changed: 0, duplicate: true };
  return move({ channel, ref: id, state, reason: why, at: when });
}

/** fetchStatuses(refs) -> { <ref>: { status, error, at } } (TeamLink's records). Only delivered / failed change anything. */
export async function pollSmsStatus(fetchStatuses) {
  const rows = (await q(`select distinct provider_ref from message_events
      where channel = 'sms' and state = 'accepted' and provider in ('teamlink-sms', 'teamlink-dlt-login')
        and provider_ref is not null and created_at > now() - interval '3 days' limit 100`)).rows;
  if (!rows.length) return { asked: 0, changed: 0 };
  const got = (await fetchStatuses(rows.map((r) => r.provider_ref))) || {};
  let changed = 0;
  for (const [ref, s] of Object.entries(got)) {
    if (!s) continue;
    const out = await applyReport({ channel: 'sms', ref, state: s.status, reason: s.error, at: s.at, source: 'teamlink' });
    changed += out.changed || 0;
  }
  return { asked: rows.length, changed };
}

/* ---- the waiting email ----------------------------------------------- */
async function fail(item, reason) {
  await q(`update message_events set state = 'failed', failed_at = now(), updated_at = now(), reason = $2 where id = $1 and state = 'queued'`,
    [item.event_id, reason.slice(0, 500)]);
  await q(`delete from message_outbox where id = $1`, [item.id]);
}

let draining = false;
export async function drainOutbox({ transmit, reportable = () => false }, { limit = 50 } = {}) {
  const out = { sent: 0, failed: 0 };
  if (draining) return out;
  draining = true;
  try {
    for (let i = 0; i < limit; i += 1) {
      const used = (await usedThisHour()) + inFlight;
      /* priority first; an item is only taken while its own share of the hour has room */
      const item = (await q(
        `update message_outbox set claimed_at = now() where id = (
           select id from message_outbox
            where (claimed_at is null or claimed_at < now() - interval '10 minutes')
              and ((priority > 0 and $1) or (priority = 0 and $2) or expires_at < now())
            order by priority desc, created_at, id limit 1 for update skip locked)
         returning *, (expires_at < now()) as expired`,
        [used < limitFor('password_reset'), used < limitFor('other')])).rows[0];
      if (!item) break;
      if (item.expired) { out.failed += 1; await fail(item, 'Not sent: it waited too long for the hourly email limit.'); continue; }
      let args;
      try { args = open(item.payload); } catch { out.failed += 1; await fail(item, 'Not sent: the waiting copy can no longer be read (AUTH_SECRET changed).'); continue; }
      let res;
      try { res = await transmit(args); } catch (err) { res = { status: 'failed', provider: 'email', error: err.message }; }
      if (res.status === 'sent') {
        recent.push(Date.now());
        await record('email', args, res, { reportable: reportable(res), key: item.message_key });
        await q(`delete from message_outbox where id = $1`, [item.id]);
        out.sent += 1;
      } else if (item.tries + 1 >= MAX_TRIES || SKIPPED.test(String(res.status))) {
        out.failed += 1;
        await fail(item, scrubReason(res.error || res.reason || res.status, args) || 'not sent');
      } else {
        /* claimed_at stays: it is tried again in ten minutes, so one bad message does not spin */
        await q(`update message_outbox set tries = tries + 1 where id = $1`, [item.id]);
      }
    }
  } finally { draining = false; }
  return out;
}

/* ---- the Admin screen ------------------------------------------------ */
export async function monitorReport(session, { from = null, to = null, type = null } = {}) {
  return withUser(session, async (c) => {
    const where = `($1::date is null or (created_at at time zone 'Asia/Kolkata')::date >= $1::date)
      and ($2::date is null or (created_at at time zone 'Asia/Kolkata')::date <= $2::date)
      and ($3::text is null or type = $3)`;
    const p = [from, to, type];
    const counts = (await c.query(`select channel, state, count(*)::int as n from message_events where ${where} group by 1, 2`, p)).rows;
    const summary = {};
    for (const ch of ['email', 'sms']) {
      const of = (...states) => counts.filter((r) => r.channel === ch && states.includes(r.state)).reduce((a, r) => a + r.n, 0);
      summary[ch] = { total: of('queued', 'accepted', 'delivered', 'failed', 'unknown'), delivered: of('delivered'), failed: of('failed'),
        pending: of('queued', 'accepted'), noReport: of('unknown') };
    }
    const failures = (await c.query(`select id, channel, type, recipient, provider, attempt, reason, coalesce(failed_at, created_at) as at
      from message_events where ${where} and state = 'failed' order by id desc limit 100`, p)).rows;
    const reasons = (await c.query(`select channel, coalesce(reason, 'no reason given') as reason, count(*)::int as n
      from message_events where ${where} and state = 'failed' group by 1, 2 order by 3 desc limit 20`, p)).rows;
    const types = (await c.query(`select distinct type from message_events order by 1`)).rows.map((r) => r.type);
    const since = (await c.query(`select started_at from message_monitor_meta`)).rows[0]?.started_at || null;
    const waiting = (await c.query(`select count(*)::int as n from message_outbox`)).rows[0].n;
    return { since, summary, failures, reasons, types, waiting, emailHourlyCap: hourlyCap() };
  });
}
