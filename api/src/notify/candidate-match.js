/**
 * Automatic candidate-to-job match emails (0174).
 *
 * A trigger queues a candidate when they are added or their resume or
 * skills change. About an hour later this worker fills the blank profile
 * fields from the resume text (the same local reader an upload uses; a
 * filled field is never replaced), scores the open published jobs, and
 * sends ONE email holding only the jobs that pass. No match, no email.
 *
 * Off until an Admin switches it on; while off, what falls due is thrown
 * away, so switching it on never mails a backlog. An email is recorded as
 * `sent` or `failed` - never "delivered", which nothing here can know.
 */
import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto';
import { config } from '../config.js';
import { withUser } from '../db.js';
import { providers } from './providers.js';
import { refreshHostIntegrations } from './host-integrations.js';
import { emailLayout } from './layout.js';
import { matchCandidate } from '../ai/match.js';
import { extractFields } from '../resume/fields.js';
import { applyExtractedFields } from '../resume/apply.js';
import { toCandidate, toJob } from '../shapes.js';
import { companyLabel } from '../portal/alerts.js';

const ENGINE = { userId: '', role: 'admin', profileId: null };
const SOURCE = 'candidate_match';
const IST_MS = 330 * 60 * 1000;
export const istDay = (at) => new Date(Number(at) + IST_MS).toISOString().slice(0, 10);
const delayMinutes = () => {
  const n = Number(process.env.CANDIDATE_MATCH_DELAY_MIN);
  return Number.isFinite(n) && n >= 0 && process.env.CANDIDATE_MATCH_DELAY_MIN !== '' && process.env.CANDIDATE_MATCH_DELAY_MIN !== undefined ? n : 60;
};

/* ---------------------------------------------------------------- settings */

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: false, includeImported: false, minScore: 65, maxJobsPerEmail: 5, perCandidateDays: 7, dailyCap: 50,
});

const toSettings = (r) => (r ? {
  enabled: r.enabled === true,
  includeImported: r.include_imported === true,
  minScore: r.min_score,
  maxJobsPerEmail: r.max_jobs_per_email,
  perCandidateDays: r.per_candidate_days,
  dailyCap: r.daily_cap,
} : { ...DEFAULT_SETTINGS });

export async function readSettings(c) {
  return toSettings((await c.query(`select * from candidate_match_settings where id`)).rows[0]);
}

/* ---------------------------------------------------------- unsubscribe */

const sig = (id) => createHmac('sha256', config.authSecret).update(`candidate-match-stop:${id}`).digest('base64url');
export const stopToken = (candidateId) => `${candidateId}.${sig(candidateId)}`;

export function verifyStopToken(token) {
  const s = String(token || '');
  const dot = s.lastIndexOf('.');
  if (dot < 1) return null;
  const id = s.slice(0, dot);
  const given = Buffer.from(s.slice(dot + 1));
  const want = Buffer.from(sig(id));
  if (given.length !== want.length) return null;
  return timingSafeEqual(given, want) ? id : null;
}

const base = () => config.publicOrigin.replace(/\/$/, '');
export const stopUrl = (candidateId) =>
  `${base()}/api/candidate-match/unsubscribe?token=${encodeURIComponent(stopToken(candidateId))}`;

/* ----------------------------------------------------------------- jobs */

async function openJobs(c, now) {
  const rows = (await c.query(
    `select j.*, co.name as company_name
       from jobs j left join companies co on co.id = j.company_id
      where j.status = 'open' and not coalesce(j.paused, false) and not coalesce(j.archived, false)
        and j.source_type = 'TEAMLINK'
        and (j.expires_at is null or j.expires_at > $1)
        and (j.posting_kind is distinct from 'walkin'
             or walkin_ends_at(j.walkin_date, j.walkin_to) is null
             or walkin_ends_at(j.walkin_date, j.walkin_to) > $1)
      order by coalesce(j.published_at, j.created_at) desc`, [new Date(now)])).rows;
  return rows.map((r) => ({ ...toJob(r), companyName: companyLabel(r.company_name) }));
}

/* ------------------------------------------------------------ candidates */

const PERSON_SQL = `select c.*, p.enabled as job_emails_on
   from candidates c left join candidate_job_email_prefs p on p.candidate_id = c.id
  where c.id = $1`;

/** Why this person may not be emailed, or null. */
export function refusal(row, settings) {
  if (!row) return 'no such candidate';
  if (row.do_not_contact) return 'do not contact';
  if (row.email_opt_in === false) return 'opted out of email';
  if (row.job_emails_on === false) return 'turned job emails off';
  if (!String(row.email || '').includes('@')) return 'no email address';
  if (!settings.includeImported && !row.user_id) return 'no user account';
  return null;
}

/* Contact details are identity, not matching data: never taken from a resume here. */
const NEVER_FILL = ['phone', 'altPhone'];

/** Blank profile fields, read from the resume text. A filled field is left alone. */
async function fillBlanks(c, row) {
  if (!String(row.resume_text || '').trim()) return;
  const fields = { ...(extractFields(row.resume_text).fields || {}) };
  for (const k of NEVER_FILL) delete fields[k];
  /* the upload path ADDS resume skills to existing ones; here a filled list stays as it is */
  if ((row.skills || []).length) delete fields.skills;
  await applyExtractedFields(c, row.id, fields);
}

/** The jobs that pass for one person, best first. Reads only. */
async function passingJobs(c, row, jobs, settings) {
  const seen = new Set((await c.query(
    `select job_id from applications where candidate_id = $1
     union select job_id from job_matches where candidate_id = $1 and notified
     union select job_id from candidate_new_job_notices where candidate_id = $1
     union select job_id from hidden_jobs where candidate_id = $1`, [row.id])).rows.map((r) => r.job_id));
  const cand = { ...toCandidate(row), resumeText: row.resume_text || '' };
  return jobs
    .filter((j) => !seen.has(j.id))
    .map((job) => ({ job, m: matchCandidate(job, cand, { threshold: settings.minScore }) }))
    .filter((x) => x.m.notify)
    .sort((a, b) => b.m.aiMatch.score - a.m.aiMatch.score || b.m.score - a.m.score)
    .slice(0, settings.maxJobsPerEmail)
    .map(({ job, m }) => ({ job, score: m.aiMatch.score }));
}

/** When the person may next be emailed (ms), or null when they may be now. */
async function waitUntil(c, candidateId, settings, now) {
  if (!settings.perCandidateDays) return null;
  const last = (await c.query(
    `select max(created_at) as at from candidate_match_emails
      where candidate_id = $1 and status in ('sending', 'sent')`, [candidateId])).rows[0].at;
  if (!last) return null;
  const next = new Date(last).getTime() + settings.perCandidateDays * 86400000;
  return next > now ? next : null;
}

/* every attempt counts, so a broken mail server cannot run through the whole queue in a day */
const usedToday = async (c, now) => (await c.query(
  `select count(*)::int as n from candidate_match_emails where day = $1`, [istDay(now)])).rows[0].n;

/* ----------------------------------------------------------------- email */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (m) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[m]);

export function buildMatchEmail({ candidate, matches, unsubscribeUrl }) {
  const n = matches.length;
  const subject = n === 1 ? `A job that matches your profile: ${matches[0].job.title}` : `${n} jobs that match your profile`;
  const url = (id) => `${base()}/#/job/${encodeURIComponent(id)}`;
  const line = (x) => [x.job.companyName, x.job.location, x.job.exp].filter(Boolean).join(' · ');
  const bodyHtml = `<p style="margin:0 0 14px;font-size:15px">These open jobs match the skills on your TeamLink profile.</p>`
    + matches.map((x) => `<p style="margin:0 0 14px;font-size:15px"><a href="${esc(url(x.job.id))}"><b>${esc(x.job.title)}</b></a>`
      + `<br>${esc(line(x))}<br>AI Match ${x.score}%</p>`).join('');
  const html = emailLayout({
    title: subject,
    greeting: `Dear ${candidate.name || 'Candidate'},`,
    bodyHtml,
    cta: { label: 'View jobs & apply', url: n === 1 ? url(matches[0].job.id) : `${base()}/#/jobs` },
    stopLink: { label: 'Unsubscribe from job match emails', url: unsubscribeUrl },
    footerReason: 'This message was sent because your profile is registered with TeamLink Consultants.',
  });
  const text = [`Dear ${candidate.name || 'Candidate'},`, '', 'These open jobs match your TeamLink profile:', '',
    ...matches.map((x) => `- ${x.job.title} (${line(x)}), AI Match ${x.score}%\n  ${url(x.job.id)}`),
    '', `Unsubscribe from job match emails: ${unsubscribeUrl}`].join('\n');
  return { subject, html, text };
}

/* ---------------------------------------------------------------- worker */

const newId = () => `cme_${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
const dequeue = (c, id) => c.query(`delete from candidate_match_queue where candidate_id = $1`, [id]);

/**
 * One queued candidate. Returns 'sent' | 'failed' | 'no_match' | 'refused' |
 * 'waiting' | 'capped' | 'gone'.
 */
async function processOne(candidateId, jobs, settings, now, send) {
  const early = await withUser(ENGINE, async (c) => {
    const row = (await c.query(PERSON_SQL, [candidateId])).rows[0];
    if (refusal(row, settings)) { await dequeue(c, candidateId); return { outcome: 'refused' }; }
    const until = await waitUntil(c, candidateId, settings, now);
    if (until) {
      await c.query(`update candidate_match_queue set not_before = $2 where candidate_id = $1`, [candidateId, new Date(until)]);
      return { outcome: 'waiting' };
    }
    return { row };
  });
  if (early.outcome) return early.outcome;

  /* its own transaction: a resume the reader cannot file must not stop the match */
  try { await withUser(ENGINE, (c) => fillBlanks(c, early.row)); }
  catch (err) { console.error(`[candidate-match] could not fill ${candidateId} from the resume:`, err.message); }

  const claim = await withUser(ENGINE, async (c) => {
    await c.query(`select pg_advisory_xact_lock(hashtext('candidate_match_email'))`);
    const row = (await c.query(PERSON_SQL, [candidateId])).rows[0];
    if (refusal(row, settings)) { await dequeue(c, candidateId); return { outcome: 'refused' }; }
    const found = await passingJobs(c, row, jobs, settings);
    /* (filling the blanks queued them again: this removes that row too) */
    if (!found.length) { await dequeue(c, candidateId); return { outcome: 'no_match' }; }
    if (await usedToday(c, now) >= settings.dailyCap) return { outcome: 'capped' };
    if (!(await dequeue(c, candidateId)).rowCount) return { outcome: 'gone' };

    const matches = [];
    for (const x of found) {
      const ok = (await c.query(`select new_job_notice_claim($1,$2,$3) as ok`, [candidateId, x.job.id, SOURCE])).rows[0].ok;
      if (ok) matches.push(x);
    }
    if (!matches.length) return { outcome: 'no_match' };

    const unsubscribeUrl = stopUrl(candidateId);
    const mail = buildMatchEmail({ candidate: row, matches, unsubscribeUrl });
    const id = newId();
    await c.query(
      `insert into candidate_match_emails (id, candidate_id, to_address, subject, jobs, status, day, created_at)
       values ($1,$2,$3,$4,$5::jsonb,'sending',$6,$7)`,
      [id, candidateId, row.email, mail.subject,
       JSON.stringify(matches.map((x) => ({ id: x.job.id, title: x.job.title, score: x.score }))), istDay(now), new Date(now)]);
    return { id, row, mail, matches, unsubscribeUrl };
  });
  if (claim.outcome) return claim.outcome;

  let res;
  try {
    res = await send({
      to: claim.row.email,
      ...claim.mail,
      vars: { to_name: claim.row.name, candidate_name: claim.row.name },
      headers: {
        'List-Unsubscribe': `<${claim.unsubscribeUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    });
  } catch (err) {
    res = { status: 'failed', error: err.message };
  }
  const sent = !!res && res.status === 'sent';
  const error = sent ? null
    : String([res && res.status !== 'failed' ? res && res.status : null, res && (res.error || res.reason)].filter(Boolean).join(': ') || 'failed').slice(0, 500);

  await withUser(ENGINE, async (c) => {
    await c.query(
      `update candidate_match_emails
          set status = $2, error = $3, provider = $4, provider_message_id = $5, sent_at = $6
        where id = $1`,
      [claim.id, sent ? 'sent' : 'failed', error, (res && res.provider) || null, (res && res.ref) || null, sent ? new Date(now) : null]);
    if (!sent) {
      /* it reached nobody: another alert may still tell them */
      for (const x of claim.matches) await c.query(`select new_job_notice_release($1,$2,$3)`, [candidateId, x.job.id, SOURCE]);
    }
  });
  return sent ? 'sent' : 'failed';
}

/**
 * Work through what has waited long enough.
 *
 * @param opts { now, send, limit }  send replaces the mail provider (tests)
 */
export async function runCandidateMatch(opts = {}) {
  const now = opts.now ?? Date.now();
  const out = { sent: 0, failed: 0, no_match: 0, refused: 0, waiting: 0, capped: 0, gone: 0 };
  const due = new Date(now - delayMinutes() * 60000);

  const settings = await withUser(ENGINE, readSettings);
  if (!settings.enabled) {
    const dropped = await withUser(ENGINE, async (c) =>
      (await c.query(`delete from candidate_match_queue where queued_at <= $1`, [due])).rowCount);
    return { ...out, disabled: true, dropped };
  }
  if (!opts.send) {
    /* with no mail server, keep people waiting rather than use their turn up */
    await refreshHostIntegrations();
    if (!providers.email.configured()) return { ...out, notConfigured: true };
  }
  const send = opts.send || ((m) => providers.email.send(m));

  const ctx = await withUser(ENGINE, async (c) => {
    if (await usedToday(c, now) >= settings.dailyCap) return null;
    const ids = (await c.query(
      `select candidate_id from candidate_match_queue
        where queued_at <= $1 and (not_before is null or not_before <= $2)
        order by queued_at limit $3`, [due, new Date(now), opts.limit || 200])).rows.map((r) => r.candidate_id);
    return { ids, jobs: ids.length ? await openJobs(c, now) : [] };
  });
  if (!ctx) return { ...out, capReached: true };

  for (const id of ctx.ids) {
    let r;
    try { r = await processOne(id, ctx.jobs, settings, now, send); }
    catch (err) { console.error(`[candidate-match] ${id} failed:`, err.message); continue; }
    out[r] += 1;
    if (r === 'capped') break;
  }
  return out;
}

/* --------------------------------------------------------------- preview */

const ROLLBACK = Symbol('preview');

/**
 * Who would get what, without sending and without changing anything: the
 * blanks are filled inside a transaction that is rolled back. Works while
 * the feature is off. Queued people first, then the latest changed.
 */
export async function previewCandidateMatch({ limit = 25, now = Date.now() } = {}) {
  const ctx = await withUser(ENGINE, async (c) => {
    const settings = await readSettings(c);
    const people = (await c.query(
      `select c.id, (q.candidate_id is not null) as queued
         from candidates c
         left join candidate_match_queue q on q.candidate_id = c.id
         left join candidate_job_email_prefs p on p.candidate_id = c.id
        where coalesce(c.do_not_contact, false) = false and coalesce(c.email_opt_in, true)
          and coalesce(p.enabled, true) and position('@' in coalesce(c.email, '')) > 0
          and ($1 or c.user_id is not null)
        order by (q.candidate_id is not null) desc, c.updated_at desc nulls last
        limit $2`, [settings.includeImported, Math.min(100, Math.max(1, limit))])).rows;
    return { settings, people, jobs: await openJobs(c, now), used: await usedToday(c, now) };
  });

  const rows = [];
  let noMatch = 0;
  for (const p of ctx.people) {
    let found = null;
    try {
      await withUser(ENGINE, async (c) => {
        let row = (await c.query(PERSON_SQL, [p.id])).rows[0];
        await c.query('savepoint fill');
        try { await fillBlanks(c, row); } catch { await c.query('rollback to savepoint fill'); }
        row = (await c.query(PERSON_SQL, [p.id])).rows[0];
        const matches = await passingJobs(c, row, ctx.jobs, ctx.settings);
        if (matches.length) {
          const until = await waitUntil(c, p.id, ctx.settings, now);
          found = {
            candidateId: row.id, name: row.name, email: row.email, queued: p.queued,
            waitingUntil: until ? new Date(until).toISOString() : null,
            jobs: matches.map((x) => ({ id: x.job.id, title: x.job.title, score: x.score })),
          };
        }
        throw ROLLBACK;
      });
    } catch (err) { if (err !== ROLLBACK) throw err; }
    if (found) rows.push(found); else noMatch += 1;
  }
  return {
    settings: ctx.settings, considered: ctx.people.length, noMatch, openJobs: ctx.jobs.length,
    remainingToday: Math.max(0, ctx.settings.dailyCap - ctx.used), rows,
  };
}

/* -------------------------------------------------------------- schedule */

const EVERY_MS = Number(process.env.CANDIDATE_MATCH_SWEEP_MS || 5 * 60 * 1000);

export function startCandidateMatch() {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const r = await runCandidateMatch();
      if (r.sent || r.failed) console.log(`[candidate-match] ${r.sent} sent, ${r.failed} failed`);
    } catch (err) {
      console.error('[candidate-match] the sweep failed:', err.message);
    } finally {
      running = false;
    }
  };
  const first = setTimeout(run, Number(process.env.CANDIDATE_MATCH_FIRST_MS || 130_000));
  const timer = setInterval(run, EVERY_MS);
  first.unref?.();
  timer.unref?.();
  return () => { clearTimeout(first); clearInterval(timer); };
}
