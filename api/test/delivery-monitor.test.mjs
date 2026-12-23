/**
 * Email / SMS delivery ledger (0175). Stand-in providers on this machine only; nothing real is sent.
 * Ports: database 5710, API 5711, provider 5712, TeamLink bridge stand-in 5713.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { startTestDb, applyTestEnv, makeClient } from './harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DB_PORT = 5710, API_PORT = 5711, MOCK_PORT = 5712, BRIDGE_PORT = 5713;
const base = `http://127.0.0.1:${API_PORT}`;
const PW = 'Delivery123monitor';
const KEY = 'zz-report-secret';
const WHSEC = `whsec_${Buffer.from('zz-resend-signing-key').toString('base64')}`;
const MAIL = 'mailbox-teamlink-tests.in';

let dbh, server, mock, raw, admin, rec, providers, providersMod, ledger;
const got = [];            // what the stand-in provider received
let mockFails = false;

const events = async (where = 'true', params = []) => (await raw(`select * from message_events where ${where} order by id`, params)).rows;
const last = async () => (await raw(`select * from message_events order by id desc limit 1`)).rows[0];
const wipe = async () => {
  await raw(`delete from message_outbox`); await raw(`delete from message_event_reports`); await raw(`delete from message_events`);
};
/* what was "sent" moves two hours back, so the hour is free again */
const ageHour = () => raw(`update message_events set accepted_at = accepted_at - interval '2 hours' where accepted_at is not null`);
const mail = (n, extra = {}) => providers.email.send({ to: `p${n}@${MAIL}`, subject: `Hello ${n}`, text: `Body ${n}`, ...extra });

async function staff(email, role, table, id) {
  const { hashPassword } = await import('../src/auth.js');
  const u = (await raw(`insert into users (email,password_hash,role) values ($1,$2,$3) returning id`, [email, await hashPassword(PW), role])).rows[0].id;
  if (table) await raw(`insert into ${table} (id, user_id, name, email, company_id) values ($1,$2,$3,$4,'co_d')`, [id, u, `${role} ${id}`, email]);
  const c = makeClient(base);
  await c.get('/api/health');
  const r = await c.post('/api/auth/login', { email, password: PW, role });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return c;
}

const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
function resend(type, emailId, extra = {}, { key = WHSEC, id = 'msg_1' } = {}) {
  const body = JSON.stringify({ type, created_at: new Date().toISOString(), data: { email_id: emailId, ...extra } });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac('sha256', Buffer.from(key.slice(6), 'base64')).update(`${id}.${ts}.${body}`).digest('base64');
  return post('/api/delivery-reports/email/resend', body, { 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': `v1,${sig}` });
}
const smsReport = (body, key = KEY) => post(`/api/delivery-reports/sms/generic?key=${key}`, JSON.stringify(body));

test('boot', async () => {
  dbh = await startTestDb(DB_PORT);
  mock = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      got.push({ url: req.url, body: body ? JSON.parse(body) : {} });
      if (mockFails) { res.writeHead(500); return res.end('provider down'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ id: `ref_${got.length}` }));
    });
  });
  await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));
  applyTestEnv(dbh.url, {
    PUBLIC_ORIGIN: base, DISABLE_BACKGROUND_WORK: 'true', AI_API_KEY: '', OUTBOUND_ALLOWLIST: '',
    EMAIL_API_KEY: 'test-key', EMAIL_FROM: 'noreply@teamlink.example', EMAIL_API_URL: `http://127.0.0.1:${MOCK_PORT}/email`,
    EMAIL_SMTP_HOST: '', EMAIL_SMTP_USER: '', EMAIL_SMTP_PASS: '',
    EMAILJS_SERVICE_ID: '', EMAILJS_TEMPLATE_ID: '', EMAILJS_PUBLIC_KEY: '', EMAILJS_PRIVATE_KEY: '',
    SMS_API_KEY: 'test-key', SMS_API_URL: `http://127.0.0.1:${MOCK_PORT}/sms`, SMS_GATEWAY: '', WHATSAPP_API_KEY: '',
    DELIVERY_REPORT_SECRET: KEY, RESEND_WEBHOOK_SECRET: WHSEC, PORTAL_MAIL_HOURLY_CAP: '80',
    STORAGE_LOCAL_DIR: resolve(HERE, '../var/test-uploads-delivery'),
  });
  raw = (sql, params) => dbh.db.query(sql, params);
  await raw(`insert into companies (id, name) values ('co_d', 'Delivery Co')`);
  const { createApp } = await import('../src/app.js');
  const app = createApp({ logger: { error() {}, log() {} } });
  await new Promise((r) => { server = app.listen(API_PORT, r); });
  providersMod = await import('../src/notify/providers.js');
  providers = providersMod.providers;
  ledger = await import('../src/notify/ledger.js');
  admin = await staff('admin.d@tl-sink.local', 'admin');
  rec = await staff('rec.d@tl-sink.local', 'recruiter', 'recruiters', 'r_d1');
});

test('accepted is not delivered; the ledger keeps variable names and never their values', async () => {
  await wipe();
  const out = await providers.email.send({ to: `a@${MAIL}`, subject: 'Your login', text: 'Password Tmp-99887', templateId: 'tpl1',
    vars: { login_email: `a@${MAIL}`, temporary_password: 'Tmp-99887' } });
  assert.equal(out.status, 'sent');
  const e = await last();
  assert.deepEqual([e.channel, e.state, e.type, e.template, e.delivered_at], ['email', 'accepted', 'login', 'tpl1', null]);
  assert.deepEqual(e.var_names.sort(), ['login_email', 'temporary_password']);
  assert.ok(e.accepted_at);
  assert.ok(!JSON.stringify(e).includes('Tmp-99887'));
});

test('email reports: signature checked, delivered only from a report, replay harmless, failure wins, never backwards', async () => {
  await wipe();
  const out = await mail(1);
  assert.equal((await resend('email.delivered', out.ref, {}, { key: `whsec_${Buffer.from('wrong').toString('base64')}` })).status, 403);
  assert.equal((await last()).state, 'accepted');
  assert.equal((await resend('email.delivered', out.ref)).status, 200);
  const d = await last();
  assert.equal(d.state, 'delivered');
  assert.ok(d.delivered_at);
  await resend('email.delivered', out.ref);
  assert.equal((await raw(`select count(*)::int n from message_event_reports`)).rows[0].n, 1, 'a replay is stored once');
  await resend('email.bounced', out.ref, { bounce: { message: 'mailbox full' } });
  assert.deepEqual([(await last()).state, (await last()).reason], ['failed', 'mailbox full']);
  await raw(`delete from message_event_reports where status = 'delivered'`);
  await resend('email.delivered', out.ref);
  assert.equal((await last()).state, 'failed', 'delivered never replaces failed');
});

test('SMS reports need the secret; a report that came before the row is applied to it', async () => {
  await wipe();
  const out = await providers.sms.send({ to: '9876500001', text: 'hi' });
  assert.equal((await last()).state, 'accepted');
  assert.equal((await smsReport({ messageId: out.ref, status: 'DELIVRD' }, 'nope')).status, 403);
  assert.equal((await smsReport({ messageId: out.ref, status: 'SUBMITTED' })).status, 200);
  assert.equal((await last()).state, 'accepted', 'not a final word');
  await smsReport({ messageId: out.ref, status: 'DELIVRD' });
  assert.equal((await last()).state, 'delivered');

  await smsReport({ messageId: `ref_${got.length + 1}`, status: 'UNDELIV', reason: 'switched off' });
  await providers.sms.send({ to: '9876500002', text: 'hi again' });
  assert.deepEqual([(await last()).state, (await last()).reason], ['failed', 'switched off']);
});

test('a refused send is failed with the reason; a code in the reason is blanked; no report possible without a secret', async () => {
  await wipe();
  mockFails = true;
  await providers.sms.send({ to: '9876500003', text: '123456 is your code', purpose: 'otp', vars: ['123456', '10'] });
  mockFails = false;
  let e = await last();
  assert.deepEqual([e.state, e.type], ['failed', 'otp']);
  assert.match(e.reason, /provider down/);
  assert.ok(!JSON.stringify(e).includes('123456'));
  delete process.env.DELIVERY_REPORT_SECRET;
  await providers.sms.send({ to: '9876500004', text: 'x' });
  process.env.DELIVERY_REPORT_SECRET = KEY;
  e = await last();
  assert.equal(e.state, 'unknown');
});

test('hourly limit: queued not dropped, codes first, sent when the hour frees up', async () => {
  await wipe();
  process.env.PORTAL_MAIL_HOURLY_CAP = '4';          // 3 for ordinary mail, the 4th kept for codes and resets
  for (let i = 1; i <= 3; i += 1) assert.equal((await mail(i)).status, 'sent');
  const before = got.length;
  const held = await mail(4, { text: 'Password Secr3t-pass', vars: { temporary_password: 'Secr3t-pass' } });
  assert.deepEqual([held.status, held.deferred], ['failed', true]);
  assert.equal(got.length, before, 'nothing handed over');
  assert.equal((await last()).state, 'queued');
  const box = (await raw(`select * from message_outbox`)).rows;
  assert.equal(box.length, 1);
  assert.ok(!box[0].payload.includes('Secr3t'), 'the waiting copy is encrypted');
  await mail(4, { text: 'Password Secr3t-pass', vars: { temporary_password: 'Secr3t-pass' } });
  assert.equal((await raw(`select count(*)::int n from message_outbox`)).rows[0].n, 1, 'the same message waits once');

  assert.equal((await mail(5, { purpose: 'otp' })).status, 'sent', 'a code uses the kept share');
  const full = await mail(6, { purpose: 'otp' });
  assert.deepEqual([full.status, full.deferred], ['failed', false], 'a code is never queued');
  assert.equal((await last()).state, 'failed');
  assert.equal((await mail(7, { purpose: 'password_reset' })).deferred, true);
  assert.equal((await mail(8, { defer: 'never' })).deferred, false);

  assert.equal((await providersMod.drainMailOutbox()).sent, 0, 'the hour is still full');
  await ageHour();
  const at = got.length;
  const out = await providersMod.drainMailOutbox();
  assert.equal(out.sent, 2);
  assert.equal(got[at].body.subject, 'Hello 7', 'the password reset goes first');
  assert.equal((await raw(`select count(*)::int n from message_outbox`)).rows[0].n, 0);
  assert.equal((await events(`state = 'queued'`)).length, 0);
  process.env.PORTAL_MAIL_HOURLY_CAP = '80';
});

test('TeamLink SMS: the ref and ack id are kept; only a delivery status from TeamLink moves it', async () => {
  await wipe();
  const H = await import('../src/notify/host-integrations.js');
  H.useHostIntegrations({ load: async () => ({ sms: { relay: true } }), sendSms: async () => ({ status: 'sent', provider: 'teamlink-sms', ref: 'msg-1', ackId: 'ack-1' }) });
  await H.refreshHostIntegrations({ force: true });
  await providers.sms.send({ to: '9876500005', text: 'relayed', purpose: 'otp' });
  H.useHostIntegrations(null);
  let e = await last();
  assert.deepEqual([e.provider, e.provider_ref, e.ack_id, e.state], ['teamlink-sms', 'msg-1', 'ack-1', 'accepted']);
  await ledger.pollSmsStatus(async (refs) => Object.fromEntries(refs.map((r) => [r, { status: 'sent' }])));
  assert.equal((await last()).state, 'accepted', '"sent" at TeamLink is not delivered');
  await ledger.pollSmsStatus(async (refs) => Object.fromEntries(refs.map((r) => [r, { status: 'delivered' }])));
  assert.equal((await last()).state, 'delivered');

  await ledger.recordExternal({ channel: 'sms', type: 'login', to: '9876500006', provider: 'teamlink-dlt-login', ref: 'login-1', ok: true, reportable: true, vars: { temporary_password: 'x1234567' } });
  await ledger.recordExternal({ channel: 'sms', type: 'login', to: '9876500006', provider: 'teamlink-dlt-login', ref: 'login-1', ok: true, reportable: true });
  assert.equal((await events(`provider_ref = 'login-1'`)).length, 1);
});

test('TeamLink bridge: /sms goes by the recorded channel send with the purpose; /sms-status needs the secret', async () => {
  const require = createRequire(import.meta.url);
  const Module = require('node:module');
  const express = require('express');
  const sent = [];
  const fakes = {
    express,
    '../utils/jobPortalBridge': { secretMatches: (s) => s === 'bridge', status: () => ({}), pollShortlisted: async () => ({}) },
    '../channels': { send: async (channel, o) => { sent.push({ channel, ...o }); return { ok: true, providerRef: 'm9', ackId: 'a9', provider: 'sms.gateway' }; } },
    '../channels/store': { byRef: async (r) => (r === 'm9' ? { channel: 'SMS', status: 'delivered', history: [{ at: '2026-12-23T00:00:00Z' }] } : null) },
  };
  const real = Module._resolveFilename;
  Module._resolveFilename = function resolveFake(request, ...rest) { return fakes[request] ? `zz:${request}` : real.call(this, request, ...rest); };
  for (const [k, v] of Object.entries(fakes)) require.cache[`zz:${k}`] = { id: `zz:${k}`, filename: `zz:${k}`, loaded: true, exports: v };
  const app = express();
  app.use(express.json());
  let srv;
  try {
    app.use(require(resolve(HERE, '../../../../backend/src/routes/jobPortalBridge.js')));
    await new Promise((r) => { srv = app.listen(BRIDGE_PORT, '127.0.0.1', r); });
    const at = `http://127.0.0.1:${BRIDGE_PORT}`;
    const h = { 'content-type': 'application/json', 'x-job-portal-secret': 'bridge' };
    const r = await (await fetch(`${at}/sms`, { method: 'POST', headers: h, body: JSON.stringify({ to: '9876500007', text: 'hello', purpose: 'otp' }) })).json();
    assert.deepEqual([r.ok, r.providerRef, r.ackId], [true, 'm9', 'a9']);
    assert.deepEqual([sent[0].channel, sent[0].providerOnly, sent[0].meta.purpose, sent[0].meta.module], ['SMS', 'sms.gateway', 'otp', 'Job Portal']);
    assert.equal((await fetch(`${at}/sms-status?refs=m9`)).status, 401);
    const s = await (await fetch(`${at}/sms-status?refs=m9,zzz`, { headers: h })).json();
    assert.deepEqual(Object.keys(s.statuses), ['m9']);
    assert.equal(s.statuses.m9.status, 'delivered');
  } finally {
    Module._resolveFilename = real;
    if (srv) await new Promise((r) => srv.close(r));
  }
});

test('the Admin screen: Admin only; counts by channel and state; date and type filters', async () => {
  await wipe();
  const ok = await mail(20, { type: 'bulk' });
  await resend('email.delivered', ok.ref);
  await mail(21);
  mockFails = true; await providers.sms.send({ to: '9876500008', text: 'n' }); mockFails = false;
  assert.equal((await rec.get('/api/admin/delivery-monitor')).status, 403);
  const r = await admin.get('/api/admin/delivery-monitor');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.summary.email, { total: 2, delivered: 1, failed: 0, pending: 1, noReport: 0 });
  assert.deepEqual(r.body.summary.sms, { total: 1, delivered: 0, failed: 1, pending: 0, noReport: 0 });
  assert.equal(r.body.failures.length, 1);
  assert.ok(r.body.since);
  assert.equal((await admin.get('/api/admin/delivery-monitor?type=bulk')).body.summary.email.total, 1);
  assert.equal((await admin.get('/api/admin/delivery-monitor?from=2000-01-01&to=2000-01-02')).body.summary.email.total, 0);
  assert.equal((await admin.get('/api/admin/delivery-monitor?from=yesterday')).status, 400);
});

test('bulk: opted-out people are left out; a delivered row still counts as sent; over the limit it stays queued', async () => {
  await wipe();
  for (const [id, em] of [['cand_d1', true], ['cand_d2', false], ['cand_d3', true]]) {
    await raw(`insert into candidates (id, name, email, phone, email_opt_in, sms_opt_in) values ($1,$1,$2,$3,$4,$4)`,
      [id, `${id}@${MAIL}`, `98765111${id.slice(-1)}0`, em]);
  }
  const all = ['cand_d1', 'cand_d2', 'cand_d3'];
  const q = await admin.post('/api/candidates/bulk-message', { channel: 'email', candidateIds: all, subject: 'Hi', body: 'Hello {{first_name}}' });
  assert.equal(q.status, 202, JSON.stringify(q.body));
  assert.deepEqual([q.body.queued, q.body.optedOut], [2, 1]);

  const { drainQueue } = await import('../src/notify/bulk.js');
  process.env.PORTAL_MAIL_HOURLY_CAP = '1';          // room for one mail
  const one = await drainQueue();
  assert.deepEqual([one.sent, one.failed], [1, 0]);
  let p = (await admin.get(`/api/candidates/bulk-message/${q.body.batchId}`)).body;
  assert.deepEqual([p.sent, p.pending, p.failed], [1, 1, 0]);
  assert.equal((await drainQueue()).claimed, 0, 'no room: email rows are left queued');
  process.env.PORTAL_MAIL_HOURLY_CAP = '80';
  await drainQueue();

  const refs = (await raw(`select provider_ref from message_logs where batch_id = $1`, [q.body.batchId])).rows;
  await resend('email.delivered', refs[0].provider_ref);
  p = (await admin.get(`/api/candidates/bulk-message/${q.body.batchId}`)).body;
  assert.deepEqual([p.sent, p.delivered, p.finished], [2, 1, true]);
});

test('joining reminders and interview invitations are not counted as sent when nothing went', async () => {
  await raw(`insert into jobs (id, title, company_id, location, mode, exp_label, skills, status, recruiter_id, description, published_at)
             values ('j_d', 'Clerk', 'co_d', 'Hyderabad', 'Onsite', '1-3 yrs', $1, 'open', 'r_d1', 'x', now())`, [['Excel']]);
  await raw(`insert into applications (id, job_id, candidate_id, recruiter_id, stage) values ('app_d', 'j_d', 'cand_d1', 'r_d1', 'selected')`);
  await raw(`insert into offers (id, application_id, candidate_id, job_id, joining_date)
             values ('off_d', 'app_d', 'cand_d1', 'j_d', current_date + 1)`);
  const { sendJoiningReminders } = await import('../src/notify/joining.js');
  mockFails = true;
  const out = await sendJoiningReminders();
  mockFails = false;
  assert.equal(out.sent, 0);
  assert.ok(out.failed >= 1);
});

test('teardown', async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => mock.close(r));
  const { stopBackgroundWork } = await import('../src/app.js');
  stopBackgroundWork();
  const { closePool } = await import('../src/db.js');
  await closePool();
  await dbh.stop();
});
