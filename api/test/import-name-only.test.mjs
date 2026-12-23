/** A row with only a name is imported, and uploading the file again adds nobody. Made-up people. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestDb, applyTestEnv, makeClient } from './harness.mjs';

const BASE = 'http://127.0.0.1:5704';
let dbh, server, client;
const q = async (sql, args) => (await dbh.db.query(sql, args)).rows;

test('boot', async () => {
  dbh = await startTestDb(5705);
  applyTestEnv(dbh.url, { PUBLIC_ORIGIN: BASE, DISABLE_BACKGROUND_WORK: 'true' });
  const { createApp } = await import('../src/app.js');
  await new Promise((r) => { server = createApp({ logger: { error() {}, log() {} } }).listen(5704, r); });
  const { hashPassword } = await import('../src/auth.js');
  await q(`insert into companies (id, name) values ('co_no', 'Name Co')`);
  const [u] = await q(`insert into users (email, password_hash, role) values ('rec.no@tl-sink.local', $1, 'recruiter') returning id`,
    [await hashPassword('Test12345pw')]);
  await q(`insert into recruiters (id, user_id, name, email, company_id) values ('r_no', $1, 'Rec', 'rec.no@tl-sink.local', 'co_no')`, [u.id]);
  client = makeClient(BASE);
  await client.get('/api/health');
  await client.post('/api/auth/login', { email: 'rec.no@tl-sink.local', password: 'Test12345pw', role: 'recruiter' });
});

const text = 'Name,Phone,Email,Location\nMeena Onlyname,,,\nMeena Onlyname,,,\nRavi Withcity,,,Guntur\nSita Phone,9848012399,,\n';

test('every named row is kept; the same file again adds nobody', async () => {
  const one = await client.post('/api/candidates/import', { text });
  assert.ok(one.status < 300, JSON.stringify(one.body));
  assert.equal((await q(`select count(*)::int as n from candidates`))[0].n, 4, JSON.stringify(one.body.detail || one.body));
  const two = await client.post('/api/candidates/import', { text });
  assert.ok(two.status < 300, JSON.stringify(two.body));
  assert.equal((await q(`select count(*)::int as n from candidates`))[0].n, 4);
});

test('a file with no phone or email column mapped is still refused', async () => {
  const r = await client.post('/api/candidates/import', { text: 'Name,Location\nSomebody Else,Vizag\n' });
  assert.equal((await q(`select count(*)::int as n from candidates where name = 'Somebody Else'`))[0].n, 0, JSON.stringify(r.body));
});

test('matching is as before, and a big file is quick', async () => {
  const merge = await client.post('/api/candidates/import', { text: 'Name,Phone,Email,Location\nSita Again,+91 98480 12399,,\nTwice Row,9848099999,,\nTwice Row,9848099999,t@tl-sink.local,\nRavi Withcity,9848088888,,Guntur\n' });
  assert.ok(merge.status < 300, JSON.stringify(merge.body));
  assert.equal((await q(`select count(*)::int as n from candidates`))[0].n, 5);
  assert.equal((await q(`select phone from candidates where name = 'Ravi Withcity'`))[0].phone, '9848088888');
  await q(`insert into candidates (id, name, phone) select 'bulk'||g, 'Bulk '||g, (7000000000 + g)::text from generate_series(1, 20000) g`);
  const lines = Array.from({ length: 1000 }, (_, k) => `Big ${k},${8000000000 + k},`).join('\n');
  const t0 = Date.now();
  const big = await client.post('/api/candidates/import', { text: 'Name,Phone,Email\n' + lines, preview: true });
  console.log('preview of 1000 rows over 20000 candidates ms', Date.now() - t0);
  assert.ok(big.status < 300, JSON.stringify(big.body).slice(0, 300));
  assert.ok(Date.now() - t0 < 20000);
});

test('shutdown', async () => { server.close(); setTimeout(() => process.exit(), 500); });
