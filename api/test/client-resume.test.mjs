/* Client resumes (0176): built from stored data only, consent, review and approval, hidden fields, who may see. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestDb, applyTestEnv, makeClient } from './harness.mjs';

const dbh = await startTestDb(5720);
applyTestEnv(dbh.url, { DISABLE_BACKGROUND_WORK: 'true' });
const raw = (s, p) => dbh.db.query(s, p);
const { hashPassword } = await import('../src/auth.js');
const PASS = 'LocalTest123x';
const hash = await hashPassword(PASS);
await raw(`insert into companies (id,name) values ('teamlink','TeamLink') on conflict do nothing`);
const user = async (key, r) => (await raw(`insert into users (email,password_hash,role) values ($1,$2,$3) returning id`, [`${key}@tl-sink.local`, hash, r])).rows[0].id;
for (const [id, dept] of [['r_cr', null], ['r_cr2', null], ['r_bde', 'BDE']]) {
  await raw(`insert into recruiters (id,user_id,name,email,company_id,department) values ($1,$2,$3,$4,'teamlink',$5)`,
    [id, await user(id, 'recruiter'), `Name ${id}`, `${id}@tl-sink.local`, dept]);
}
await raw(`insert into candidates (id,name,email,phone,title,location,address,pincode,summary,skills,technical_skills,ctc,expected_ctc,current_company,owner_recruiter_id,user_id) values
  ('cr1','Fake Person','fake.person@tl-sink.local','9000000001','Staff Nurse','Guntur','12 Sample Street, Brodipet','522002',
   'Nurse with intensive care ward experience across two hospitals in Andhra Pradesh.',ARRAY['ICU','Ventilator','BLS'],ARRAY['ECG'],'3.2 LPA',4.5,'Apex Hospital','r_cr',$1)`, [await user('cand', 'candidate')]);
await raw(`insert into candidate_experience (candidate_id,company,job_title,start_date,currently_working,responsibilities) values ('cr1','Apex Hospital','Staff Nurse','2023-04-01',true,'ICU care <script>alert(1)</script>')`);
await raw(`insert into candidate_education (candidate_id,qualification,institution,passing_year) values ('cr1','GNM Nursing','Sample College',2020)`);
await raw(`insert into candidates (id,name,email,owner_recruiter_id) values ('cr_bare','Bare Person','bare@tl-sink.local','r_cr')`);
await raw(`insert into candidates (id,name,email,owner_recruiter_id,is_private) values ('cr_priv','Hidden Person','hidden@tl-sink.local','r_cr',true)`);

const { createApp } = await import('../src/app.js');
const app = createApp({ logger: { error: console.error, log() {} } });
const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
const signIn = async (key) => {
  const c = makeClient(base);
  const res = await c.post('/api/auth/login', { email: `${key}@tl-sink.local`, password: PASS });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return c;
};
const rec = await signIn('r_cr'), other = await signIn('r_cr2'), bde = await signIn('r_bde'), cand = await signIn('cand');

test.after(async () => { server.close(); await dbh.stop(); });

const create = async (cid = 'cr1', body = {}) => {
  const res = await rec.post(`/api/candidates/${cid}/client-resume`, body);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
};
const url = (d, p = '') => `/api/client-resumes/${d.resume.id}${p}`;
const approve = (d, who = rec) => who.post(url(d, '/approve'), { revision: d.resume.revision, reviewed: true });
const grant = () => rec.post('/api/candidates/cr1/share-consent', { status: 'granted', method: 'phone', note: 'Said yes on a call today' });

test('a draft holds only stored information; missing stays missing and nothing to show cannot be approved', async () => {
  const d = await create('cr_bare');
  assert.equal(d.resume.content.summary, '');
  assert.deepEqual(d.resume.content.skills, []);
  assert.deepEqual(d.resume.content.experience, []);
  assert.ok(d.completeness.percent <= 15);
  for (const k of ['phone', 'skills', 'experience', 'education', 'summary']) assert.ok(d.completeness.missing.some((m) => m.key === k), k);
  assert.equal(d.canApprove, false);
  assert.equal((await approve(d)).status, 409);
  const page = (await rec.get(url(d, '/preview'))).body.html;
  assert.ok(!/<h2>(Skills|Experience|Education|Professional summary)/.test(page));
});

test('approval and consent are both needed; hidden fields never reach the client copy', async () => {
  const d = await create();
  assert.equal(d.completeness.missing.some((m) => m.key === 'skills'), false);
  let res = await rec.post(url(d, '/client-copy'), {});
  assert.equal(res.body.error.code, 'RESUME_NOT_APPROVED');
  const preview = (await rec.get(url(d, '/preview'))).body.html;
  assert.match(preview, /DRAFT - NOT APPROVED/);

  assert.equal((await rec.post(url(d, '/approve'), { revision: d.resume.revision, reviewed: false })).status, 400);
  res = await approve(d);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.resume.approvedBy, 'Name r_cr');

  res = await rec.post(url(d, '/client-copy'), {});
  assert.equal(res.body.error.code, 'CONSENT_REQUIRED');
  assert.equal((await rec.post(url(d, '/share'), { clientName: 'Sample Client' })).body.error.code, 'CONSENT_REQUIRED');
  assert.equal((await grant()).status, 200);
  res = await rec.post(url(d, '/client-copy'), {});
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const { html, fileName } = res.body;
  for (const secret of ['9000000001', 'fake.person@', 'Sample Street', '522002', '3.2 LPA', '4.5 LPA', '<script>', 'NOT APPROVED']) {
    assert.ok(!html.includes(secret), secret);
  }
  assert.match(html, /Staff Nurse, Apex Hospital/);
  assert.match(html, /GNM Nursing/);
  assert.match(fileName, /^Fake_Person_Resume_v\d+\.pdf$/);

  res = await rec.post(url(d, '/share'), { clientName: 'Sample Client' });
  assert.equal(res.body.sent, false);
  const full = (await rec.get(url(d))).body;
  assert.deepEqual(full.events.map((e) => e.action), ['created', 'approved', 'downloaded', 'shared']);
  assert.equal(full.events[3].detail.clientName, 'Sample Client');
  const audit = (await raw(`select count(*)::int as n from audit_log where action like 'client_resume.%' and entity_id = 'cr1'`)).rows[0].n;
  assert.ok(audit >= 4);
});

test('an edit does not touch the profile and ends the approval', async () => {
  let d = await create();
  d = (await approve(d)).body;
  const content = { ...d.resume.content, headline: 'ICU Nurse', skills: [...d.resume.content.skills, 'Dialysis'] };
  let res = await rec.patch(url(d), { revision: d.resume.revision, content });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.resume.status, 'draft');
  assert.equal(res.body.resume.approvedBy, null);
  assert.equal(res.body.resume.revision, d.resume.revision + 1);
  assert.ok(res.body.changesFromProfile.some((x) => x.key === 'headline'));
  assert.ok(res.body.checks.some((x) => x.code === 'skill_not_on_record' && x.message.includes('Dialysis')));
  const row = (await raw(`select title, skills from candidates where id='cr1'`)).rows[0];
  assert.equal(row.title, 'Staff Nurse');
  assert.ok(!row.skills.includes('Dialysis'));
  assert.equal((await rec.post(url(d, '/client-copy'), {})).body.error.code, 'RESUME_NOT_APPROVED');
  /* the version reviewed earlier can no longer be approved, nor edited over */
  assert.equal((await approve(d)).body.error.code, 'STALE_REVISION');
  assert.equal((await rec.patch(url(d), { revision: d.resume.revision, content })).body.error.code, 'STALE_REVISION');
  /* template or privacy switch changes also need a new approval */
  d = (await approve(res.body)).body;
  res = await rec.patch(url(d), { revision: d.resume.revision, hide: { ...d.resume.hide, phone: false } });
  assert.equal(res.body.resume.status, 'draft');
  assert.match((await rec.get(url(d, '/preview'))).body.html, /9000000001/);
  /* even a write that skips the route */
  d = (await approve(res.body)).body;
  await raw(`update client_resumes set content = jsonb_set(content, '{summary}', '"changed"') where id=$1`, [d.resume.id]);
  assert.equal((await rec.get(url(d))).body.resume.status, 'draft');
});

test('contact or salary typed into free text blocks approval while hidden', async () => {
  const d = await create();
  const content = { ...d.resume.content, summary: 'Call me on 90000 00001 or fake.person@tl-sink.local. Current salary 3 LPA.' };
  const res = await rec.patch(url(d), { revision: d.resume.revision, content });
  const codes = res.body.checks.filter((x) => x.level === 'blocker').map((x) => x.code);
  for (const k of ['phone_in_text', 'email_in_text', 'salary_in_text']) assert.ok(codes.includes(k), k);
  assert.equal((await approve(res.body)).body.error.code, 'RESUME_HAS_PROBLEMS');
});

test("the candidate's own withdrawal stops sharing and staff cannot undo it", async () => {
  await grant();
  let d = await create();
  d = (await approve(d)).body;
  assert.equal(d.canShare, true);
  assert.equal((await cand.post('/api/me/resume-sharing', { status: 'withdrawn' })).body.consent.status, 'withdrawn');
  assert.equal((await rec.post(url(d, '/client-copy'), {})).body.error.code, 'CONSENT_REQUIRED');
  assert.equal((await grant()).status, 403);
  assert.equal((await cand.post('/api/me/resume-sharing', { status: 'granted' })).status, 200);
  assert.equal((await rec.post(url(d, '/client-copy'), {})).status, 200);
});

test('only those allowed to see the candidate', async () => {
  const d = await create();
  /* a shared-database candidate is visible to another recruiter; a private one is not */
  assert.equal((await other.get(url(d))).status, 200);
  const p = await create('cr_priv');
  assert.equal((await other.get(url(p))).status, 404);
  assert.equal((await other.get('/api/candidates/cr_priv/client-resume')).status, 404);
  /* the BDE limit: not their team's candidate */
  assert.equal((await bde.get('/api/candidates/cr1/client-resume')).status, 404);
  assert.equal((await bde.get(url(d))).status, 404);
  assert.equal((await bde.post('/api/candidates/cr1/client-resume', {})).status, 404);
  assert.equal((await bde.post('/api/candidates/cr1/share-consent', { status: 'granted', method: 'phone', note: 'not allowed' })).status, 404);
  await raw(`update candidates set owner_recruiter_id='r_bde' where id='cr_bare'`);
  assert.equal((await bde.get('/api/candidates/cr_bare/client-resume')).status, 200);
  assert.equal((await cand.get('/api/candidates/cr1/client-resume')).status, 403);
  assert.equal((await cand.get(url(d))).status, 403);
  assert.equal((await makeClient(base).get(url(d))).status, 401);
});
