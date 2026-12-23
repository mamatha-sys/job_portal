/**
 * Resume reading and import: the defects of the resume audit. Every person here is made up.
 * Fixtures: resume-word97.doc is a real Word 97-2003 file, resume-locked.doc/.docx are password-protected.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startTestDb, applyTestEnv, makeClient } from './harness.mjs';

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const BASE = 'http://127.0.0.1:5702';
let dbh, server, extract, extractFields, validateResume, classify, processMessage;
const q = (sql, args) => dbh.db.query(sql, args);
const fields = (text) => extractFields(text).fields;

test('boot', async () => {
  dbh = await startTestDb(5701);
  applyTestEnv(dbh.url, { PUBLIC_ORIGIN: BASE, DISABLE_BACKGROUND_WORK: 'true', AI_API_KEY: '', EMAIL_API_KEY: '', EMAIL_SMTP_HOST: '',
    EMAIL_SMTP_USER: '', EMAIL_SMTP_PASS: '', EMAILJS_SERVICE_ID: '', SMS_API_KEY: '', SMS_API_URL: '', WHATSAPP_API_KEY: '', WHATSAPP_API_URL: '' });
  ({ extractResumeText: extract } = await import('../src/resume/extract.js'));
  ({ extractFields } = await import('../src/resume/fields.js'));
  ({ validateResume } = await import('../src/storage.js'));
  ({ classify } = await import('../src/intake/parse.js'));
  ({ processMessage } = await import('../src/intake/process.js'));
});

test('a real .doc is read as its text, not as Word style names', async () => {
  const doc = await extract(fixture('resume-word97.doc'), 'cv.doc');
  assert.doesNotMatch(doc.text, /Default Paragraph Font/);
  const f = fields(doc.text);
  assert.equal(f.name, 'Ananya Rao');
  assert.equal(f.email, 'ananya.rao.test@example.com');
  assert.equal(f.qualification.startsWith('B.Tech'), true);
});

test('a damaged .doc is reported, never returned as parsed', async () => {
  const junk = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.from('Default Paragraph Font '.repeat(100), 'utf16le')]);
  await assert.rejects(extract(junk, 'cv.doc'), { code: 'RESUME_DOC_FAILED' });
});

test('password-protected Word files say to remove the password', async () => {
  for (const name of ['resume-locked.doc', 'resume-locked.docx']) {
    await assert.rejects(extract(fixture(name), name), /remove the password/i);
  }
  assert.throws(() => validateResume(fixture('resume-locked.docx'), 'cv.docx'), /remove the password/i);
});

test('"Preferred Location" is not the current location', () => {
  const f = fields('RAVI KUMAR\nravi@example.com | Hyderabad\nSKILLS\nSQL\nPreferred Location: Pune');
  assert.equal(f.location, 'Hyderabad');
  assert.equal(f.preferredLocation, 'Pune');
  assert.equal(fields('RAVI KUMAR\nravi@example.com\nPreferred Location\nPune').location, undefined);
});

test('a skill in a sidebar is not the name', () => {
  assert.equal(fields('CONTACT\n9812345670\nSKILLS\nPython\nREST APIs\nRavi Kumar').name, 'Ravi Kumar');
  assert.equal(fields('SKILLS\nJava\nSpring Boot\nCONTACT\n9812345670\nmeera.das@example.com\nKochi\n2018\tMeera Das').name, 'Meera Das');
});

test('qualification is read, and ordinary words are not degrees', () => {
  assert.equal(fields('RAVI KUMAR\nEDUCATION\nB.Tech, JNTU, 2019').qualification, 'B.Tech');
  assert.equal(fields('RAVI KUMAR\nQualification: B.E Mechanical').qualification, 'B.E Mechanical');
  assert.equal(fields('RAVI KUMAR\nSUMMARY\nHappy to be part of a team, give me a chance. MS Excel.').qualification, undefined);
});

test('stacked designation / company / dates lines give the jobs and the experience', () => {
  const f = fields('RAVI KUMAR\nEXPERIENCE\nBackend Developer\nOrchid Software Pvt Ltd\nJul 2021 - Present\nBuilt APIs.\n'
    + 'Junior Developer\nLotus Systems Pvt Ltd\nAug 2018 - Jun 2021\nMaintained jobs.');
  assert.equal(f.currentCompany, 'Orchid Software Pvt Ltd');
  assert.equal(f.title, 'Backend Developer');
  assert.deepEqual(f.previousCompanies, ['Lotus Systems Pvt Ltd']);
  assert.ok(f.expYears > 6);
});

test('a table row out of a PDF is saved without its label, and is not a certification', () => {
  const f = fields('RAVI KUMAR\nCurrent Designation Staff Nurse\nPreferred Location Hyderabad\nNotice Period 15 days\n'
    + 'CERTIFICATIONS\nBasic Life Support\nPreferred Location Hyderabad');
  assert.equal(f.title, 'Staff Nurse');
  assert.equal(f.preferredLocation, 'Hyderabad');
  assert.equal(f.noticePeriod, '15 days');
  assert.deepEqual(f.certifications, ['Basic Life Support']);
});

test('an application with a CV attached is not ignored; other mail with a file still is', () => {
  const mail = (subject, text, filename) => ({ from: 'a@gmail.com', subject, text, attachments: [{ filename }] });
  assert.equal(classify(mail('Application for DevOps Engineer', 'Please find my resume attached.', 'x.pdf')).isApplication, true);
  assert.equal(classify(mail('Application for leave', 'Please find my resume attached.', 'x.pdf')).isApplication, false);
  assert.equal(classify(mail('Minutes of the meeting', 'Please find the file attached.', 'minutes.pdf')).isApplication, false);
});

const deliver = async (id, from, subject, text, filename, file) => {
  await q(`insert into email_messages (id,mailbox_id,message_id,from_address,subject,snippet,status) values ($1,'mb_t',$1,$2,$3,$4,'new')`, [id, from, subject, text]);
  return processMessage({ userId: '', role: 'admin' }, {
    mailbox: { id: 'mb_t', address: 'inbox@tl-sink.local', recruiter_id: 'r_t', rules: {} }, rowId: id,
    message: { messageId: id, from, subject, text, raw: `From: ${from}\r\nSubject: ${subject}\r\n\r\n${text}`, receivedAt: new Date(),
      attachments: [{ filename, buffer: file }] },
  });
};

test('mail intake takes the email and phone from the CV before the sender, and does not duplicate', async () => {
  await q(`insert into companies (id,name) values ('co_t','Test Co')`);
  const { hashPassword } = await import('../src/auth.js');
  const user = (await q(`insert into users (email,password_hash,role) values ('rec@tl-sink.local',$1,'recruiter') returning id`,
    [await hashPassword('Test12345pw')])).rows[0].id;
  await q(`insert into recruiters (id,user_id,name,email,company_id) values ('r_t',$1,'Test Recruiter','rec@tl-sink.local','co_t')`, [user]);
  await q(`insert into email_mailboxes (id,address,provider,recruiter_id) values ('mb_t','inbox@tl-sink.local','imap','r_t')`);
  await q(`insert into jobs (id,title,company_id,status,recruiter_id) values ('j_t','DevOps Engineer','co_t','open','r_t')`);
  const cv = Buffer.from('Rohit Testman\nrohit.testman@example.com | 9701200001 | Pune\nSKILLS\nLinux, AWS, Terraform');

  const first = await deliver('t1', 'Somebody <second.address@gmail.com>', 'Application for DevOps Engineer',
    'Please find my resume attached.', 'resume.txt', cv);
  assert.ok(first.candidateId, `not imported: ${first.status} ${first.reason}`);
  assert.ok(first.applicationId, `no application: ${first.reason}`);
  const row = (await q(`select name,email,phone from candidates where id=$1`, [first.candidateId])).rows[0];
  assert.deepEqual([row.name, row.email], ['Rohit Testman', 'rohit.testman@example.com']);
  assert.match(row.phone, /9701200001/);

  const again = await deliver('t2', 'Agency <agency@example.org>', 'Application for DevOps Engineer',
    'Candidate Name: Rohit Testman\nPlease find the resume attached.', 'resume.txt', cv);
  assert.equal(again.candidateId, first.candidateId);
  assert.equal((await q(`select count(*)::int n from candidates`)).rows[0].n, 1);
});

test('bulk resume import does not replace a resume already on file', async () => {
  const { createApp } = await import('../src/app.js');
  await new Promise((r) => { server = createApp({ logger: { error() {}, log() {} } }).listen(5702, r); });
  const before = (await q(`select resume_file, resume_storage_path from candidates`)).rows[0];
  assert.ok(before.resume_storage_path);

  const client = makeClient(BASE);
  await client.get('/api/health');
  await client.post('/api/auth/login', { email: 'rec@tl-sink.local', password: 'Test12345pw', role: 'recruiter' });
  const form = new FormData();
  form.append('resumes', new Blob([Buffer.from('Rohit Testman\nrohit.testman@example.com\nSKILLS\nAn older version of the resume')]), 'old.txt');
  const res = await client.post('/api/candidates/resumes/match', form);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.matched, 0);
  assert.match(res.body.detail.refused[0].reason, /already has a resume on file/);
  assert.deepEqual((await q(`select resume_file, resume_storage_path from candidates`)).rows[0], before);
});

test('a recruiter attaches a resume to a colleague\'s candidate who has none; the owner stays', async () => {
  await q(`insert into recruiters (id, name, email) values ('r_colleague', 'Colleague Recruiter', 'colleague.rec@tl-sink.local') on conflict do nothing`);
  const other = { id: 'r_colleague' };
  await q(`insert into candidates (id, name, email, owner_recruiter_id)
           values ('c_colleague', 'Colleague Person', 'colleague.person@example.com', $1)`, [other.id]);
  const client = makeClient(BASE);
  await client.get('/api/health');
  await client.post('/api/auth/login', { email: 'rec@tl-sink.local', password: 'Test12345pw', role: 'recruiter' });
  const form = new FormData();
  form.append('resumes', new Blob(['Colleague Person\ncolleague.person@example.com\n9848012345\nSkills: React, Node\n']), 'colleague.txt');
  const res = await client.post('/api/candidates/resumes/match', form);
  assert.equal(res.status, 201);
  assert.equal(res.body.matched, 1, JSON.stringify(res.body.detail));
  const [c] = (await q(`select resume_file, owner_recruiter_id from candidates where id = 'c_colleague'`)).rows;
  assert.equal(c.owner_recruiter_id, other.id);
  assert.ok(c.resume_file);
  assert.equal((await q(`select 1 from candidate_activity where candidate_id = 'c_colleague' and kind = 'resume_imported'`)).rows.length, 1);
});

test('shutdown', async () => {
  if (server) await new Promise((r) => server.close(r));
  const { closePool } = await import('../src/db.js'); await closePool();
  await dbh.stop?.();
});
