/* Find Candidates' server match: name, mobile, email, skills, designation, location, qualification, resume, job title, AND/OR/NOT, BDE scope. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestDb, applyTestEnv } from './harness.mjs';

const dbh = await startTestDb(5691);
applyTestEnv(dbh.url, { DISABLE_BACKGROUND_WORK: 'true' });
const raw = (s, p) => dbh.db.query(s, p);
const { hashPassword } = await import('../src/auth.js');
await raw(`insert into companies (id,name) values ('teamlink','TeamLink') on conflict do nothing`);
const u = (await raw(`insert into users (email,password_hash,role) values ('fm.rec@tl-sink.local',$1,'recruiter') returning id`, [await hashPassword('LocalTest123x')])).rows[0].id;
await raw(`insert into recruiters (id,user_id,name,email,company_id) values ('r_fm',$1,'Rec','fm.rec@tl-sink.local','teamlink')`, [u]);
await raw(`insert into jobs (id,title,company_id,status,recruiter_id) values ('j_fm','Boiler Supervisor','teamlink','open','r_fm')`);
await raw(`insert into candidates (id,name,email,phone,title,location,skills,education,previous_companies,preferred_role) values
  ('fm1','Zed Kumar','zed.kumar@mailbox-teamlink-tests.in','+91 93517 00011','Staff Nurse','Guntur',ARRAY['ICU','Ventilator'],'GNM Nursing',ARRAY['Apex Hospital'],'Charge Nurse'),
  ('fm2','Yam Rao','yam.rao@mailbox-teamlink-tests.in','09351700022','Operator','Vizag',ARRAY['CNC'],'ITI Fitter',null,null)`);
await raw(`update candidates set resume_text='Worked on turbine maintenance at Ramagundam.' where id='fm2'`);
await raw(`insert into applications (id,job_id,candidate_id,recruiter_id,stage) values ('app_fm','j_fm','fm2','r_fm','applied')`);

const { createApp } = await import('../src/app.js');
const app = createApp({ logger: { error() {}, log() {} } });
const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'fm.rec@tl-sink.local', password: 'LocalTest123x' }) });
const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
const ask = async (q) => (await (await fetch(`${base}/api/candidates/find-match?q=${encodeURIComponent(q)}`, { headers: { cookie } })).json()).matches;
const ids = async (q) => (await ask(q)).map((m) => m.id).filter((id) => id.startsWith('fm')).sort();

test.after(async () => { server.close(); await dbh.stop?.(); });

test('every kind of search finds the right person', async () => {
  const cases = [['Zed Kumar', ['fm1']], ['9351700011', ['fm1']], ['93517 00022', ['fm2']], ['yam.rao@mailbox-teamlink-tests.in', ['fm2']],
    ['ventilator', ['fm1']], ['"staff nurse"', ['fm1']], ['"charge nurse"', ['fm1']], ['Guntur', ['fm1']], ['GNM', ['fm1']], ['Apex', ['fm1']],
    ['turbine', ['fm2']], ['"boiler supervisor"', ['fm2']], ['ICU OR CNC', ['fm1', 'fm2']], ['ICU CNC', []], ['nurse -ventilator', []], ['notthere', []]];
  for (const [q, want] of cases) assert.deepEqual(await ids(q), want, q);
});

test('the score is higher for a skill than for a word only in the resume, and says why', async () => {
  const [a] = await ask('ventilator'), [b] = await ask('turbine');
  assert.equal(a.pct, 100);
  assert.equal(b.pct, 40);
  assert.match(b.why[0], /turbine: in resume/);
});

test('signed out gets nothing', async () => {
  assert.equal((await fetch(`${base}/api/candidates/find-match?q=nurse`)).status, 401);
});
