/** A Medical recruiter's Talent Pool holds no Education / Manufacturing people; a BDE and the Admin are unchanged. Made-up people. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestDb, applyTestEnv, makeClient } from './harness.mjs';

const BASE = 'http://127.0.0.1:5706';
let dbh, server, med;
const q = async (sql, args) => (await dbh.db.query(sql, args)).rows;

test('boot', async () => {
  dbh = await startTestDb(5707);
  applyTestEnv(dbh.url, { PUBLIC_ORIGIN: BASE, DISABLE_BACKGROUND_WORK: 'true' });
  const { createApp } = await import('../src/app.js');
  await new Promise((r) => { server = createApp({ logger: { error() {}, log() {} } }).listen(5706, r); });
  const { hashPassword } = await import('../src/auth.js');
  await q(`insert into companies (id, name) values ('co_dp', 'Dept Co')`);
  const [u] = await q(`insert into users (email, password_hash, role) values ('med.dp@tl-sink.local', $1, 'recruiter') returning id`,
    [await hashPassword('Test12345pw')]);
  await q(`insert into recruiters (id, user_id, name, email, company_id, department) values
    ('r_med', $1, 'Med', 'med.dp@tl-sink.local', 'co_dp', 'Medical'), ('r_edu', null, 'Edu', 'edu.dp@tl-sink.local', 'co_dp', 'Education')`, [u.id]);
  await q(`insert into candidates (id, name, email, owner_recruiter_id, pool_department) values
    ('c_medpool', 'A', 'a@tl-sink.local', null, 'Medical'), ('c_edupool', 'B', 'b@tl-sink.local', null, 'Education'),
    ('c_eduheld', 'C', 'c@tl-sink.local', 'r_edu', null), ('c_nobody', 'D', 'd@tl-sink.local', null, null),
    ('c_mine', 'E', 'e@tl-sink.local', 'r_med', null)`);
  // a BDE's list, marked Medical: still the BDE's only
  await q(`insert into recruiters (id, user_id, name, email, company_id, department) values ('r_bde', null, 'Bde', 'bde.dp@tl-sink.local', 'co_dp', 'BDE')`);
  await q(`insert into candidates (id, name, email, owner_recruiter_id, pool_department) values ('c_bde', 'F', 'f@tl-sink.local', 'r_bde', 'Medical')`);
  med = makeClient(BASE);
  await med.get('/api/health');
  const r = await med.post('/api/auth/login', { email: 'med.dp@tl-sink.local', password: 'Test12345pw', role: 'recruiter' });
  assert.equal(r.status, 200);
});

test('the list, a profile and the page load leave the other departments out', async () => {
  const list = await med.get('/api/candidates?limit=100');
  assert.deepEqual(list.body.candidates.map((x) => x.id).sort(), ['c_medpool', 'c_mine', 'c_nobody']);
  assert.notEqual((await med.get('/api/candidates/c_edupool')).status, 200);
  assert.equal((await med.get('/api/candidates/c_medpool')).status, 200);
  const boot = await med.get('/api/bootstrap');
  assert.ok(!JSON.stringify(boot.body).includes('c_eduheld'));
});

test('an import by a Medical recruiter is Medical whatever was sent', async () => {
  await med.post('/api/candidates/import', { text: 'Name,Phone\nNew Person,9848012377\n', poolDepartment: 'Education' });
  assert.equal((await q(`select pool_department as d from candidates where name = 'New Person'`))[0].d, 'Medical');
});

test('shutdown', async () => { server.close(); setTimeout(() => process.exit(), 500); });
