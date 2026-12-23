/**
 * Automatic candidate-to-job match emails (0174).
 *
 *   GET/PUT /api/candidate-match/settings      Admin: the switch and the limits
 *   GET     /api/candidate-match/history       Admin: what was sent or failed
 *   POST    /api/candidate-match/preview       Admin: who would get what; sends nothing
 *   GET/PUT /api/candidate-match/preference    the candidate's own switch
 *   GET     /api/candidate-match/unsubscribe   the email link: a confirm button
 *   POST    /api/candidate-match/unsubscribe   switches it off (the button, or a mail app's one-click)
 */
import { Router } from 'express';
import { z } from 'zod';
import { withUser } from '../db.js';
import { wrap, badRequest } from '../errors.js';
import { requireAuth, requireRole } from '../auth.js';
import { readSettings, verifyStopToken, previewCandidateMatch } from '../notify/candidate-match.js';

const ENGINE = { userId: '', role: 'admin', profileId: null };

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (m) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[m]);

function page(title, line, form = '') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} · TeamLink</title>
<style>body{margin:0;background:#f4f7fb;font:15px/1.6 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#16202c}
main{max-width:480px;margin:12vh auto;padding:28px 26px;background:#fff;border:1px solid #e6ebf2;border-radius:14px}
h1{font-size:19px;margin:0 0 8px}p{margin:0 0 14px;color:#42505f}button{background:#1d6ff2;color:#fff;border:0;border-radius:8px;padding:11px 20px;font:inherit;font-weight:700;cursor:pointer}</style></head>
<body><main><h1>${esc(title)}</h1><p>${esc(line)}</p>${form}</main></body></html>`;
}

const invalid = (res) => res.status(400).type('html').send(page('That link is not valid',
  'It may have been cut short by your email app. Please open the link from the email again.'));

/** No sign-in and no session: mounted ahead of them, the signed token is the authority. */
export function candidateMatchPublicRoutes() {
  const r = Router();

  /* A GET changes nothing: mail scanners open links. */
  r.get('/candidate-match/unsubscribe', (req, res) => {
    if (!verifyStopToken(req.query.token)) return invalid(res);
    return res.type('html').send(page('Stop job match emails?',
      'You will no longer get emails about jobs that match your profile.',
      `<form method="post" action="/api/candidate-match/unsubscribe?token=${esc(encodeURIComponent(req.query.token))}"><button type="submit">Unsubscribe</button></form>`));
  });

  r.post('/candidate-match/unsubscribe', wrap(async (req, res) => {
    const id = verifyStopToken(req.query.token);
    if (!id) return invalid(res);
    await withUser(ENGINE, (c) => c.query(
      `insert into candidate_job_email_prefs (candidate_id, enabled, changed_via, updated_at)
       select id, false, 'email_link', now() from candidates where id = $1
       on conflict (candidate_id) do update set enabled = false, changed_via = 'email_link', updated_at = now()`, [id]));
    return res.type('html').send(page('Job match emails stopped', 'You will not get these emails any more.'));
  }));

  return r;
}

const int = (min, max) => z.number().int().min(min).max(max);
const settingsBody = z.object({
  enabled: z.boolean(), includeImported: z.boolean(), minScore: int(1, 100), maxJobsPerEmail: int(1, 20),
  perCandidateDays: int(0, 365), dailyCap: int(0, 5000),
}).partial().strict();

const COLUMNS = {
  enabled: 'enabled', includeImported: 'include_imported', minScore: 'min_score',
  maxJobsPerEmail: 'max_jobs_per_email', perCandidateDays: 'per_candidate_days', dailyCap: 'daily_cap',
};

export default function candidateMatchRoutes() {
  const r = Router();
  const admin = [requireAuth(), requireRole('admin')];
  const candidate = [requireAuth(), requireRole('candidate')];

  r.get('/candidate-match/settings', ...admin, wrap(async (req, res) => {
    res.json({ settings: await withUser(req.session, readSettings) });
  }));

  r.put('/candidate-match/settings', ...admin, wrap(async (req, res) => {
    const b = settingsBody.safeParse(req.body || {});
    if (!b.success) {
      throw badRequest('Check the limits.', Object.fromEntries(b.error.issues.map((i) => [i.path[0] || 'body', i.message])));
    }
    const keys = Object.keys(b.data);
    const settings = await withUser(req.session, async (c) => {
      if (keys.length) {
        await c.query(
          `update candidate_match_settings set ${keys.map((k, i) => `${COLUMNS[k]} = $${i + 2}`).join(', ')},
             updated_by = $1, updated_at = now() where id`,
          [String(req.session.userId), ...keys.map((k) => b.data[k])]);
      }
      return readSettings(c);
    });
    res.json({ settings });
  }));

  r.get('/candidate-match/history', ...admin, wrap(async (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const out = await withUser(req.session, async (c) => ({
      waiting: (await c.query(`select count(*)::int as n from candidate_match_queue`)).rows[0].n,
      rows: (await c.query(
        `select e.*, c.name from candidate_match_emails e join candidates c on c.id = e.candidate_id
          order by e.created_at desc limit $1`, [limit])).rows,
    }));
    res.json({
      waiting: out.waiting,
      history: out.rows.map((e) => ({
        id: e.id, candidateId: e.candidate_id, name: e.name, email: e.to_address, subject: e.subject,
        jobs: e.jobs, status: e.status, error: e.error, providerMessageId: e.provider_message_id,
        createdAt: e.created_at, sentAt: e.sent_at,
      })),
    });
  }));

  r.post('/candidate-match/preview', ...admin, wrap(async (req, res) => {
    res.json(await previewCandidateMatch({ limit: Number((req.body || {}).limit) || 25 }));
  }));

  r.get('/candidate-match/preference', ...candidate, wrap(async (req, res) => {
    const row = await withUser(req.session, async (c) => (await c.query(
      `select enabled from candidate_job_email_prefs where candidate_id = $1`, [req.session.profileId])).rows[0]);
    res.json({ enabled: row ? row.enabled : true });
  }));

  r.put('/candidate-match/preference', ...candidate, wrap(async (req, res) => {
    const b = z.object({ enabled: z.boolean() }).strict().safeParse(req.body || {});
    if (!b.success) throw badRequest('Send { enabled: true } or { enabled: false }.', { enabled: 'Must be true or false.' });
    await withUser(req.session, (c) => c.query(
      `insert into candidate_job_email_prefs (candidate_id, enabled, changed_via, updated_at)
       values ($1, $2, 'page', now())
       on conflict (candidate_id) do update set enabled = excluded.enabled, changed_via = 'page', updated_at = now()`,
      [req.session.profileId, b.data.enabled]));
    res.json({ enabled: b.data.enabled });
  }));

  return r;
}
