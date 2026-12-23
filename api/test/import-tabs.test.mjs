/**
 * An Excel workbook split into tabs: EVERY tab is imported, not just the first one (founder 2026-12-23: "tab-wise ga estuntey ...
 * kotha matramey thisukuntundhi"). Made-up people only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestDb, applyTestEnv, makeClient } from './harness.mjs';
import { makeZip, readWorkbook, readSheet } from '../src/xlsx.js';

const BASE = 'http://127.0.0.1:5714';
let dbh, server, client, stackSheets;
const q = async (sql, args) => (await dbh.db.query(sql, args)).rows;

const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const colName = (i) => String.fromCharCode(65 + i);
const sheetXml = (rows) => '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
  + rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => (v === '' ? '' : `<c r="${colName(ci)}${ri + 1}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`)).join('')}</row>`).join('')
  + '</sheetData></worksheet>';

/** A real .xlsx with the given tabs: [{ name, rows, hidden? }] */
function workbook(tabs) {
  const files = [
    { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>') },
    { name: 'xl/workbook.xml', data: Buffer.from('<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'
      + tabs.map((t, i) => `<sheet name="${esc(t.name)}" sheetId="${i + 1}"${t.hidden ? ' state="hidden"' : ''} r:id="rId${i + 1}"/>`).join('') + '</sheets></workbook>') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + tabs.map((t, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') + '</Relationships>') },
    ...tabs.map((t, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: Buffer.from(sheetXml(t.rows)) })),
  ];
  return makeZip(files);
}

const TABS = [
  { name: 'Priya', rows: [['Name', 'Phone', 'Email', 'Location'], ['Anil Tabone', '9848011111', 'anil.tabone@tl-sink.local', 'Guntur'], ['Bala Tabone', '9848022222', '', 'Vizag']] },
  // different spelling of the same headings, and a column the first tab does not have
  { name: 'Ravi', rows: [['Candidate Name', 'Mobile No', 'Skills', 'Status 1'], ['Chitra Tabtwo', '9848033333', 'Nursing', 'Interested'], ['Deepa Tabtwo', '9848044444', 'Teaching', 'Not interested']] },
  { name: 'Hidden old', hidden: true, rows: [['Name', 'Phone'], ['Hidden Person', '9848055555']] },
  { name: 'Notes', rows: [['Please call these people before Friday'], ['Thanks']] },
  // the same person as on the first tab (same phone): must not be made twice
  { name: 'March', rows: [['Name', 'Phone'], ['Anil Tabone', '9848011111'], ['Esha Tabthree', '9848066666']] },
];

test('boot', async () => {
  dbh = await startTestDb(5715);
  applyTestEnv(dbh.url, { PUBLIC_ORIGIN: BASE, DISABLE_BACKGROUND_WORK: 'true' });
  ({ stackSheets } = await import('../src/routes/spreadsheet.js'));
  const { createApp } = await import('../src/app.js');
  await new Promise((r) => { server = createApp({ logger: { error() {}, log() {} } }).listen(5714, r); });
  const { hashPassword } = await import('../src/auth.js');
  await q(`insert into companies (id, name) values ('co_tab', 'Tab Co')`);
  const [u] = await q(`insert into users (email, password_hash, role) values ('rec.tab@tl-sink.local', $1, 'recruiter') returning id`,
    [await hashPassword('Test12345pw')]);
  await q(`insert into recruiters (id, user_id, name, email, company_id) values ('r_tab', $1, 'Rec', 'rec.tab@tl-sink.local', 'co_tab')`, [u.id]);
  client = makeClient(BASE);
  await client.get('/api/health');
  const login = await client.post('/api/auth/login', { email: 'rec.tab@tl-sink.local', password: 'Test12345pw', role: 'recruiter' });
  assert.ok(login.status < 300, JSON.stringify(login.body));
});

test('readWorkbook returns every tab by name, in order, with hidden ones flagged', () => {
  const book = readWorkbook(workbook(TABS));
  assert.deepEqual(book.map((t) => t.name), ['Priya', 'Ravi', 'Hidden old', 'Notes', 'March']);
  assert.deepEqual(book.map((t) => t.hidden), [false, false, true, false, false]);
  assert.equal(book[1].rows[1][0], 'Chitra Tabtwo');
  // the old single-tab reader still gives the first tab with rows, as before
  assert.equal(readSheet(workbook(TABS))[1][0], 'Anil Tabone');
});

test('stackSheets lays later tabs onto the first tab\'s columns and says what it left out', () => {
  const st = stackSheets(readWorkbook(workbook(TABS)));
  assert.equal(st.used, 3);
  assert.deepEqual(st.sheets.map((s) => [s.name, s.used, s.rows]), [['Priya', true, 2], ['Ravi', true, 2], ['Hidden old', false, 0], ['Notes', false, 0], ['March', true, 2]]);
  assert.match(st.sheets[2].why, /hidden/);
  assert.match(st.sheets[3].why, /no header row/);
  const [head, ...data] = st.rows;
  assert.deepEqual(head.slice(0, 4), ['Name', 'Phone', 'Email', 'Location']);
  assert.ok(head.includes('Skills') && head.includes('Status 1'), 'columns only the second tab has are added at the end');
  assert.equal(data.length, 6);
  // "Candidate Name" / "Mobile No" landed in the first tab's Name / Phone columns
  assert.equal(data[2][0], 'Chitra Tabtwo');
  assert.equal(data[2][1], '9848033333');
  assert.equal(data[2][head.indexOf('Skills')], 'Nursing');
  assert.deepEqual(st.origin[2], { sheet: 'Ravi', row: 2 });
});

test('a workbook with one usable tab is left to the old path', () => {
  const st = stackSheets(readWorkbook(workbook([TABS[0], TABS[3]])));
  assert.equal(st.used, 1);
});

const upload = (buf, extra = {}) => {
  const fd = new FormData();
  fd.append('file', new Blob([buf]), 'tabs.xlsx');
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  return client.post('/api/candidates/import', fd);
};

test('preview reads every tab and writes nothing', async () => {
  const r = await upload(workbook(TABS), { preview: 'true' });
  assert.ok(r.status < 300, JSON.stringify(r.body));
  assert.equal(r.body.preview, true);
  assert.equal((await q(`select count(*)::int as n from candidates`))[0].n, 0);
  assert.equal(r.body.sheets.filter((s) => s.used).length, 3);
  assert.equal(r.body.totalRows, 6);
  // 5 different people (Anil is on two tabs); the second Anil is the first one's duplicate, not a new person
  assert.equal(r.body.imported + r.body.updated + r.body.skipped, 6, JSON.stringify(r.body.detail).slice(0, 600));
});

test('the import brings in the people of every tab, once each', async () => {
  const r = await upload(workbook(TABS));
  assert.ok(r.status < 300, JSON.stringify(r.body));
  const names = (await q(`select name from candidates order by name`)).map((x) => x.name);
  assert.deepEqual(names, ['Anil Tabone', 'Bala Tabone', 'Chitra Tabtwo', 'Deepa Tabtwo', 'Esha Tabthree']);
  assert.equal(r.body.imported, 5);
  assert.equal(r.body.updated, 1, 'Anil, on the March tab as well, is a duplicate of the one just made from the first tab');
  // where each person came from is on the answer
  const chitra = r.body.detail.imported.find((x) => x.name === 'Chitra Tabtwo');
  assert.equal(chitra.sheet, 'Ravi');
  assert.equal(chitra.sheetLine, 2);
  // the "Status 1" column on the second tab was still read for interest
  assert.equal(r.body.interestedRows, 1);
  assert.equal(r.body.notInterestedRows, 1);
  // the person on a hidden tab was not imported
  assert.equal((await q(`select count(*)::int as n from candidates where name = 'Hidden Person'`))[0].n, 0);
});

test('a one-tab workbook still works exactly as before', async () => {
  const r = await upload(workbook([{ name: 'Only', rows: [['Name', 'Phone'], ['Gita Single', '9848077777']] }]));
  assert.ok(r.status < 300, JSON.stringify(r.body));
  assert.equal(r.body.sheets, null);
  assert.equal(r.body.imported, 1);
});

test('shutdown', async () => { server.close(); setTimeout(() => process.exit(), 500); });
