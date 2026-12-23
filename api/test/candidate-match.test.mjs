/**
 * Automatic candidate-to-job match emails (0177), against a real Postgres with RLS on.
 *
 * Nothing leaves the machine: the worker is given a stand-in sender, and the
 * two tests that go through the real provider point it at a local mock.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestDb, applyTestEnv, makeClient, startMockProvider } from './harness.mjs';

const DB_PORT = 5692;
const API_PORT = 9697;
const MOCK_PORT = 9698;

let dbh, mock, server, base, raw, match, jobAlerts, admin;
let seq = 0;
const outbox = [];
const send = async (m) => { outbox.push(m); return { status: 'sent', provider: 'stand-in', ref: `msg-${outbox.length}` }; };
const LATER = () => Date.now() + 2 * 3600e3;          // past the hour's wait
const run = (opts = {}) => match.runCandidateMatch({ now: LATER(), send, ...opts });
const mailsTo = (email) => outbox.filter((m) => m.to === email);

async function settings(f) {
  const s = { enabled: true, include_imported: false, min_score: 65, max_jobs_per_email: 5, per_candidate_days: 7, daily_cap: 50, ...f };
  await raw(`update candidate_match_settings set ${Object.keys(s).map((k, i) => `${k}=$${i + 1}`).join(', ')}`, Object.values(s));
}
async function reset() {
  await raw('delete from candidate_match_queue');
  await raw('delete from candidate_match_emails');
  await raw(`update jobs set status='closed'`);
  outbox.length = 0;
  await settings();
}
async function job(f = {}) {
  const id = `cmj${(seq += 1)}`;
  await raw(`insert into jobs (id, title, company_id, location, mode, exp_label, status, skills, published_at)
             values ($1,$2,'co_cm',$3,'Onsite','1-3 yrs','open',$4,now())`,
    [id, f.title || 'Staff Nurse', f.location || 'Nellore', f.skills || ['ICU', 'Patient Care']]);
  return id;
}
async function candidate(f = {}) {
  const id = `cmc${(seq += 1)}`;
  const email = `${id}@tl-sink.local`;
  let userId = null;
  if (f.account !== false) {
    userId = (await raw(`insert into users (email,password_hash,role) values ($1,'x','candidate') returning id`, [email])).rows[0].id;
  }
  await raw(`insert into candidates (id, user_id, name, email, title, location, exp_years, skills, resume_text, email_opt_in, do_not_contact)
             values ($1,$2,'Test Person',$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, userId, email, f.title === undefined ? 'Staff Nurse' : f.title, f.location === undefined ? 'Nellore' : f.location,
     f.years === undefined ? 2 : f.years, f.skills || ['ICU', 'Patient Care'], f.resume || null, f.optIn !== false, !!f.dnc]);
  return { id, email };
}
const queued = async (id) => (await raw('select * from candidate_match_queue where candidate_id=$1', [id])).rows[0];
const rows = async (id) => (await raw('select * from candidate_match_emails where candidate_id=$1 order by created_at', [id])).rows;

test('boot', async () => {
  dbh = await startTestDb(DB_PORT);
  mock = await startMockProvider(MOCK_PORT);
  applyTestEnv(dbh.url, {
    PUBLIC_ORIGIN: `http://127.0.0.1:${API_PORT}`,
    DISABLE_BACKGROUND_WORK: 'true',
    SMS_API_KEY: '', WHATSAPP_API_KEY: '',
    EMAIL_API_KEY: 'test-key', EMAIL_FROM: 'jobs@teamlink.example', EMAIL_API_URL: `http://127.0.0.1:${MOCK_PORT}/email`,
    EMAIL_SMTP_HOST: '', EMAIL_SMTP_USER: '', EMAIL_SMTP_PASS: '',
    EMAILJS_SERVICE_ID: '', EMAILJS_TEMPLATE_ID: '', EMAILJS_PUBLIC_KEY: '', EMAILJS_PRIVATE_KEY: '',
    OUTBOUND_ALLOWLIST: '',
  });
  raw = (sql, params) => dbh.db.query(sql, params);
  const { hashPassword } = await import('../src/auth.js');
  await raw(`insert into companies (id, name) values ('co_cm', 'Sunrise Hospitals')`);
  await raw(`insert into users (email,password_hash,role) values ('adm.cm@tl-sink.local',$1,'admin')`, [await hashPassword('Staff123pass')]);
  match = await import('../src/notify/candidate-match.js');
  jobAlerts = await import('../src/notify/job-alerts.js');
  const { createApp } = await import('../src/app.js');
  server = createApp({ logger: { log() {}, error() {}, warn() {} } }).listen(API_PORT, '127.0.0.1');
  base = `http://127.0.0.1:${API_PORT}`;
  admin = makeClient(base);
  await admin.get('/api/csrf');
  const r = await admin.post('/api/auth/login', { email: 'adm.cm@tl-sink.local', password: 'Staff123pass', role: 'admin' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test('off by default: queued by the trigger, nothing sent, nothing saved up', async () => {
  const d = (await admin.get('/api/candidate-match/settings')).body.settings;
  assert.deepEqual(d, { enabled: false, includeImported: false, minScore: 65, maxJobsPerEmail: 5, perCandidateDays: 7, dailyCap: 50 });
  await job();
  const c = await candidate();
  assert.ok(await queued(c.id));
  const out = await run();
  assert.equal(out.disabled, true);
  assert.equal(outbox.length, 0);
  assert.equal(await queued(c.id), undefined);
});

test('waits an hour, sends one email with only the passing jobs, records sent', async () => {
  await reset();
  const good = await job();
  await job({ title: 'Java Developer', skills: ['Java', 'Spring Boot'] });
  const c = await candidate();
  await match.runCandidateMatch({ send });
  assert.equal(outbox.length, 0, 'not before the hour');
  await run();
  const [m] = mailsTo(c.email);
  assert.ok(m);
  assert.ok(m.html.includes(good));
  assert.ok(!m.text.includes('Java Developer'));
  assert.match(m.headers['List-Unsubscribe'], /candidate-match\/unsubscribe\?token=/);
  const [r] = await rows(c.id);
  assert.equal(r.status, 'sent');
  assert.equal(r.provider_message_id, 'msg-1');
  assert.deepEqual(r.jobs.map((j) => j.id), [good]);
});

test('no match, no email', async () => {
  await reset();
  await job({ title: 'Java Developer', skills: ['Java', 'Spring Boot'] });
  const c = await candidate();
  const out = await run();
  assert.equal(out.no_match, 1);
  assert.equal(outbox.length, 0);
  assert.equal((await rows(c.id)).length, 0);
  assert.equal(await queued(c.id), undefined);
});

test('no duplicate: the same job is never emailed twice; applied jobs are dropped', async () => {
  await reset();
  await settings({ per_candidate_days: 0 });
  const j1 = await job();
  const c = await candidate();
  const applied = await candidate();
  await raw(`insert into applications (id, candidate_id, job_id) values ($1,$2,$3)`, [`cma${(seq += 1)}`, applied.id, j1]);
  await run();
  assert.equal(mailsTo(c.email).length, 1);
  assert.equal(mailsTo(applied.email).length, 0);
  await raw(`update candidates set skills = skills || 'CPR'::text where id=$1`, [c.id]);
  assert.ok(await queued(c.id), 'a skills change queues again');
  await run();
  assert.equal(mailsTo(c.email).length, 1);
});

test('once per N days: put off, not dropped', async () => {
  await reset();
  await job();
  const c = await candidate();
  await run();
  await job();
  await raw(`update candidates set skills = skills || 'CPR'::text where id=$1`, [c.id]);
  assert.equal((await run()).waiting, 1);
  assert.ok((await queued(c.id)).not_before);
  await run({ now: Date.now() + 8 * 86400e3 });
  assert.equal(mailsTo(c.email).length, 2);
});

test('opt-out, do-not-contact, preference and accounts are respected', async () => {
  await reset();
  await job();
  const out1 = await candidate({ optIn: false });
  const dnc = await candidate({ dnc: true });
  const off = await candidate();
  await raw(`insert into candidate_job_email_prefs (candidate_id, enabled) values ($1,false)`, [off.id]);
  const imported = await candidate({ account: false });
  const r = await run();
  assert.equal(r.refused, 4);
  assert.equal(outbox.length, 0);
  await settings({ include_imported: true });
  await raw(`update candidates set skills = skills || 'CPR'::text where id = any($1)`, [[out1.id, dnc.id, off.id, imported.id]]);
  await run();
  assert.deepEqual(outbox.map((m) => m.to), [imported.email]);
});

test('daily cap and jobs-per-email cap', async () => {
  await reset();
  await settings({ daily_cap: 1, max_jobs_per_email: 2 });
  await job(); await job(); await job();
  const a = await candidate();
  const b = await candidate();
  await run();
  await run();
  assert.equal(outbox.length, 1);
  assert.equal((await rows(a.id))[0].jobs.length, 2);
  assert.ok(await queued(b.id), 'the one over the cap still waits');
});

test('blank fields are filled from the resume; filled ones are left alone', async () => {
  await reset();
  await job();
  const resume = 'Asha Rao\nasha@tl-sink.local\nCurrent Location: Hyderabad\n\nSkills\nICU, Patient Care, Ventilator\n';
  const blank = await candidate({ skills: [], location: null, resume });
  const filled = await candidate({ skills: ['Billing'], location: 'Guntur', resume });
  await run();
  const get = async (id) => (await raw('select skills, location from candidates where id=$1', [id])).rows[0];
  assert.ok((await get(blank.id)).skills.length >= 2);
  assert.ok((await get(blank.id)).location);
  assert.deepEqual(await get(filled.id), { skills: ['Billing'], location: 'Guntur' });
  assert.equal(await queued(blank.id), undefined, 'filling does not queue them again');
});

test('a failed send is recorded as failed and frees the job for other alerts', async () => {
  await reset();
  const j = await job();
  const c = await candidate();
  await run({ send: async () => ({ status: 'failed', provider: 'stand-in', error: 'mailbox full' }) });
  const [r] = await rows(c.id);
  assert.equal(r.status, 'failed');
  assert.equal(r.error, 'mailbox full');
  assert.equal(r.sent_at, null);
  assert.equal((await raw('select 1 from candidate_new_job_notices where candidate_id=$1 and job_id=$2', [c.id, j])).rows.length, 0);
});

test('preview says who would get what, sends nothing and changes nothing, even while off', async () => {
  await reset();
  await settings({ enabled: false });
  const j = await job();
  const c = await candidate({ skills: [], resume: 'Skills\nICU, Patient Care\n' });
  const r = await admin.post('/api/candidate-match/preview', { limit: 100 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = r.body.rows.find((x) => x.candidateId === c.id);
  assert.deepEqual(row.jobs.map((x) => x.id), [j]);
  assert.equal(outbox.length, 0);
  assert.deepEqual((await raw('select skills from candidates where id=$1', [c.id])).rows[0].skills, []);
  assert.equal((await rows(c.id)).length, 0);
  assert.ok(await queued(c.id));
});

test('admin routes: settings and history; not open to the public', async () => {
  const put = await admin.put('/api/candidate-match/settings', { enabled: true, dailyCap: 9 });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal(put.body.settings.dailyCap, 9);
  assert.equal((await admin.put('/api/candidate-match/settings', { minScore: 500 })).status, 400);
  assert.equal((await admin.get('/api/candidate-match/history')).status, 200);
  assert.equal((await makeClient(base).get('/api/candidate-match/history')).status, 401);
});

test('unsubscribe: the link only asks; the POST switches it off; through the real provider', async () => {
  await reset();
  await job();
  const c = await candidate();
  mock.received.length = 0;
  await match.runCandidateMatch({ now: LATER() });          // the real provider, pointed at the local mock
  const sent = mock.received.find((m) => (m.body.to || []).includes(c.email));
  assert.ok(sent);
  const url = sent.body.headers['List-Unsubscribe'].slice(1, -1);
  const pref = async () => (await raw('select enabled from candidate_job_email_prefs where candidate_id=$1', [c.id])).rows[0];
  const get = await fetch(url);
  assert.equal(get.status, 200);
  assert.match(await get.text(), /<form method="post"/);
  assert.equal(await pref(), undefined, 'opening the link changes nothing');
  assert.equal((await fetch(url.replace(/.$/, (x) => (x === 'A' ? 'B' : 'A')), { method: 'POST' })).status, 400);
  /* one-click from a mail app; and the same while signed in, without a CSRF header */
  const post = await admin.post(url.slice(base.length), undefined, { headers: { 'x-csrf-token': 'none' } });
  assert.equal(post.status, 200);
  assert.equal((await pref()).enabled, false);
  outbox.length = 0;
  await settings({ per_candidate_days: 0 });
  await job();
  await raw(`update candidates set skills = skills || 'CPR'::text where id=$1`, [c.id]);
  await run();
  assert.equal(mailsTo(c.email).length, 0);
});

test('publish-time alert respects email_opt_in and do_not_contact', async () => {
  await reset();
  const j = await job({ title: 'Staff Nurse' });
  const yes = await candidate();
  const noMail = await candidate({ optIn: false });
  const dnc = await candidate({ dnc: true });
  mock.received.length = 0;
  await jobAlerts.runJobAlerts(j);
  const got = (e) => mock.received.some((m) => (m.body.to || []).includes(e));
  assert.ok(got(yes.email));
  assert.ok(!got(noMail.email));
  assert.ok(!got(dnc.email));
});

test('stop', async () => {
  const { closePool } = await import('../src/db.js');
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  await closePool();
  await mock.stop();
  await dbh.stop();
});
