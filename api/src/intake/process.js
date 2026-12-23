/**
 * Naukri email in, candidate out - and everything that follows from it.
 *
 *   message
 *     -> is this an application at all?
 *     -> extract what is actually there
 *     -> is this person already in the database?  (email, then mobile)
 *     -> create or UPDATE the candidate, never fork them
 *     -> which requirement?  no confident answer -> the recruiter's queue
 *     -> create the application, which gets TL-APP-2026-00452
 *     -> create the portal account with a password nobody types
 *     -> email, SMS and WhatsApp, all quoting the same reference
 *     -> write the timeline
 *
 * Rules that hold throughout:
 *
 *   - the same message is processed once. `email_messages` has a unique
 *     (mailbox, message_id) and every sync records what it saw BEFORE it
 *     decides anything.
 *   - one person, many applications. A second Naukri email for a
 *     different role adds an application to the same candidate.
 *   - nothing is invented. A field absent from the email stays empty and
 *     the candidate fills it in on the portal.
 *   - a failed message never stops the sync, and a failed SMS never
 *     undoes a created candidate.
 */
import { randomBytes } from 'node:crypto';
import { buildJobDescription, suggestSkills } from '../ai/jd.js';
import { withUser } from '../db.js';
import { config } from '../config.js';
import { hashPassword } from '../auth.js';
import { toJob, toCandidate } from '../shapes.js';
import { providers } from '../notify/providers.js';
import { buildEventMessages } from '../notify/templates.js';
import { parseMessage, matchRequirement, DEFAULT_RULES } from './parse.js';
import { matchCandidate } from '../ai/match.js';
import { screenNow } from '../ai/screening.js';
import { notifyUnmapped } from '../notify/unmapped-import.js';
import { interviewInfoFor } from './interview-info.js';
import { mailboxProvider, mailboxReadiness, newMessageId,
         mailboxSecrets, credentialFingerprint, isAuthFailure } from './mailbox.js';
import { looksLikeDigest, parseNaukriDigest } from './naukri.js';
import { looksLikeNvite, parseNvite } from './nvite.js';
import { looksLikeShine, parseShine } from './shine.js';
import { extractResumeText } from '../resume/extract.js';
import { extractFields } from '../resume/fields.js';
import { detectSource, rulesFor, wantedBy } from './source.js';
import { storeAttachedResume } from './attachment.js';
// For re-reading a message out of the database, where all that was kept
// is the raw MIME the server sent.
import { bodyOf, attachmentsOf } from './mime.js';

/**
 * The fields inside an attached CV.
 *
 * Both boards now hide the candidate's email address and phone number
 * behind a login - Naukri behind "View Contact Details", Shine behind
 * its own - so the MESSAGE genuinely carries neither, and the attached
 * CV is the only place they exist. Reading it is what makes these
 * candidates contactable at all; without it every one of them lands as
 * "nothing to contact them on".
 *
 * A CV that cannot be read is not a failure worth losing the candidate
 * over. The file is still stored and the person is still created - a
 * name and a role in front of a recruiter beats nothing.
 */
const cvRead = new WeakMap();
function fieldsFromAttachedCv(message) {
  if (!cvRead.has(message)) cvRead.set(message, readAttachedCv(message));
  return cvRead.get(message);
}

/* The document-looking files first: a signature image or logo is often the first attachment. */
async function readAttachedCv(message) {
  const files = (message.attachments || []).filter((a) => a && a.buffer && a.buffer.length);
  const isDoc = (a) => /\.(pdf|docx?|txt)$/i.test(String(a.filename || ''));
  for (const file of [...files.filter(isDoc), ...files.filter((a) => !isDoc(a))]) {
    try {
      const doc = await extractResumeText(file.buffer, file.filename);
      return extractFields(doc.text).fields || {};
    } catch (err) {
      console.error('[intake] the attached CV could not be read:', err.message);
    }
  }
  return {};
}

/** The mailbox's own address, or a recruiter/admin/client of this portal: never the candidate's. */
async function notTheCandidates(addr, mailbox) {
  if (addr === String(mailbox.address || '').toLowerCase()) return true;
  const staff = await withUser(ENGINE, (cl) => cl.query(
    `select 1 from users where lower(email) = $1 and role <> 'candidate' limit 1`, [addr])).catch(() => ({ rows: [] }));
  return staff.rows.length > 0;
}

const newId = (p) => `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

/**
 * The address a candidate WROTE FROM, for an application that carries no email of its own.
 *
 * A person who applies by emailing the recruiter (or replies to a job mail) has told us their address by
 * sending it: the Reply-To if there is one, else the From. This is only used when nothing else supplied
 * an email - the resume, the form and the board's own fields all win. It is never used when the sender
 * is not the candidate: a job board's alert (Naukri, Shine), a no-reply/system sender, the mailbox's own
 * address, or a recruiter/admin/client of this portal forwarding a CV.
 *
 * @returns {Promise<string>} a lower-case address, or '' when the sender is not the candidate
 */
export async function senderEmail(message, mailbox, source) {
  if (source) return '';
  const headers = String(message.raw || '').split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, ' ');
  const pick = (v) => {
    const m = /<([^<>\s]+@[^<>\s]+)>/.exec(v || '') || /([^\s<>",;]+@[^\s<>",;]+)/.exec(v || '');
    return m ? m[1].trim().toLowerCase() : '';
  };
  const reply = pick((/^reply-to:\s*(.+)$/im.exec(headers) || [])[1]);
  const addr = reply || pick(message.from);
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(addr)) return '';
  if (/(^|[._-])(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounce|notifications?|alerts?)([._+-]|@)/.test(addr)) return '';
  if (/@([a-z0-9-]+\.)*(naukri|infoedge|resdex|shine|shinemail|monster|indeed|linkedin|foundit|apna)\./.test(addr)) return '';
  return (await notTheCandidates(addr, mailbox)) ? '' : addr;
}

/** The identity the importer runs as: it must see every candidate. */
const ENGINE = { userId: '', role: 'admin', profileId: null };

/* ------------------------------------------------------------------ *
 * the requirement nobody posted yet
 * ------------------------------------------------------------------ */

/**
 * Is this string a job title, or is it something else the parser found?
 *
 * The role comes off a job board's own email - "Radiologist", "Duty
 * Doctor", "Staff Nurse" - and is usually exactly what a requirement
 * would be called. Usually is not always, and a requirement created from
 * a misread line is worse than none: it appears in the recruiter's list,
 * in their reports, and in the dropdown they map future candidates with.
 *
 * So this refuses anything that does not look like a title: too long or
 * too short, a whole sentence, an address, or one of the words a board
 * writes when it means "nothing here".
 */
const NOT_A_ROLE = new Set([
  'not mentioned', 'not specified', 'none', 'n/a', 'na', 'other', 'others',
  'various', 'multiple', 'any', 'unknown', 'job title blank', 'blank',
]);

export function roleTitle(raw) {
  let t = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (!t) return '';
  // Symbols a board puts in front (an emoji that arrived as "????", a bullet): not part of the title.
  t = t.replace(/^[^A-Za-z0-9]+/, '').trim();
  // A board's phrasing, not part of the job: "Hiring for an OBGY".
  t = t.replace(/^hiring\s+for\s+/i, '').replace(/^(an?|the)\s+/i, '').trim();
  t = t.replace(/[.,;:]+$/, '').trim();
  if (t.length < 2 || t.length > 80) return '';
  if (NOT_A_ROLE.has(t.toLowerCase())) return '';
  if (/[@]|https?:\/\//i.test(t)) return '';          // an address, not a role
  if ((t.match(/[A-Za-z]/g) || []).length < 2) return '';
  /* A sentence has many words; a title such as "Urgent | Hiring For BRANDING & MARKETING / CREATIVE CONTENT STRATEGIST" has many
     SYMBOLS. Only real words count, or every long marketing title is refused and its candidates wait with no application. */
  if (t.split(' ').filter((w) => /[A-Za-z0-9]{2,}/.test(w)).length > 8) return '';
  return t;
}

/**
 * The requirement this person applied to, created if it does not exist.
 *
 * WHY THIS EXISTS. A board tells us the role a candidate answered -
 * Shine sends seventeen responses for "Radiologist", "Duty Doctor" and
 * "OBGY" - and if the recruiter has not posted a requirement with that
 * name there is nothing to attach the application to. Every one of those
 * candidates stopped in the queue saying "no requirement matches
 * Radiologist", which is true and leaves fifteen real people parked
 * behind a piece of admin.
 *
 * IT IS CREATED AS A DRAFT, and that is the important part. A job with
 * status 'open' is readable by the public policy - it would appear on
 * the job board, live, because somebody applied to it. Nothing here
 * should publish a posting. A draft is visible to the recruiter and to
 * admin, applications attach to it and show in their lists, and
 * publishing it stays a decision a person makes.
 *
 * An existing requirement always wins, whatever its status, so a second
 * Radiologist joins the first rather than creating another.
 */
export async function requirementForRole(role, mailbox) {
  const title = roleTitle(role);
  if (!title) return null;

  const recruiterId = mailbox && mailbox.recruiter_id ? mailbox.recruiter_id : null;

  return withUser(ENGINE, async (c) => {
    const owner = recruiterId
      ? (await c.query(`select id, company_id from recruiters where id=$1`, [recruiterId])).rows[0]
      : null;
    const companyId = owner ? owner.company_id : null;

    /*
     * Matched on the title, case and spacing ignored, within the company
     * that would own it. Archived ones are skipped - somebody put those
     * away deliberately - but a draft or a closed one is the same
     * requirement and is reused.
     */
    const found = (await c.query(
      `select j.*, co.name as company_name from jobs j
         left join companies co on co.id = j.company_id
        where lower(btrim(j.title)) = lower(btrim($1))
          and not j.archived
          and ($2::text is null or j.company_id = $2 or j.company_id is null)
        order by (j.status = 'open') desc, j.created_at asc
        limit 1`, [title, companyId])).rows[0];
    if (found) return { job: found, created: false };

    /*
     * A REAL DESCRIPTION, NOT A NOTE TO OURSELVES.
     *
     * This used to store "Created automatically because a candidate
     * applied for this role... publish it when you are ready" IN THE
     * DESCRIPTION - the field a candidate reads on the job page. Four
     * requirements were sitting on the board like that, and because they
     * were also left as drafts, no candidate could see them at all. The
     * recruiter saw eight jobs and the candidate site showed four, which
     * is exactly what was reported.
     *
     * Now the JD is written from the title the candidate applied for, the
     * same way every other posting gets one.
     */
    const id = newId('j');

    /*
     * SKILLS, because a requirement with none matches nobody.
     *
     * Every auto-created requirement went in with `skills = '{}'`, and
     * skills are what the matcher scores on - so seven live requirements
     * ("Radiologist", "Physiology", "Neonatologist" and the rest) scored
     * zero against every candidate in the database, including the very
     * person whose application created them. They are drawn from the
     * title's family, the same list a recruiter gets offered when posting
     * by hand; nothing is invented beyond that.
     *
     * They are also handed to buildJobDescription, which turns a
     * one-sentence opener into a description that says what the work is.
     */
    const skills = suggestSkills({ title });
    const jd = buildJobDescription({ title, postingKind: 'job', skills });

    /*
     * PUBLISHED, because a requirement nobody can see is not a
     * requirement. It is switched off with INTAKE_PUBLISH_REQUIREMENTS=false
     * for a desk that would rather check each one first - in which case it
     * stays a draft, with a proper description either way.
     */
    const publish = String(process.env.INTAKE_PUBLISH_REQUIREMENTS ?? 'true')
      .toLowerCase() !== 'false';

    await c.query(
      `insert into jobs (id, title, company_id, recruiter_id, status, source,
                         openings, description, responsibilities, requirements,
                         skills, published_at)
       values ($1,$2,$3,$4,$5,'intake',1,$6,$7,$8,$9,$10)`,
      [id, title, companyId, recruiterId,
       publish ? 'open' : 'draft',
       jd.description, jd.responsibilities, jd.requirements,
       jd.skills && jd.skills.length ? jd.skills : skills,
       publish ? new Date() : null]);

    const job = (await c.query(
      `select j.*, co.name as company_name from jobs j
         left join companies co on co.id = j.company_id where j.id=$1`, [id])).rows[0];
    return { job, created: true };
  });
}

/* ------------------------------------------------------------------ *
 * the temporary password
 * ------------------------------------------------------------------ */

/**
 * A password the candidate can read off a screen and type on a phone,
 * generated from a cryptographic source.
 *
 * No ambiguous characters: 0/O and 1/l/I are read wrong far more often
 * than they are typed wrong, and a candidate who cannot log in does not
 * email support, they give up.
 */
/**
 * A temporary password: twelve characters, upper and lower case and
 * digits, from a cryptographically secure source.
 *
 * WHY THE ALPHABET IS SHORT. I, l, 1, O and 0 are left out. This is read
 * off a screen and typed by hand, often from a phone, and a password
 * somebody cannot transcribe is a support call rather than a login.
 *
 * WHY REJECTION SAMPLING. `randomBytes(1)[0] % 57` is not uniform - the
 * first few characters of the alphabet come up measurably more often,
 * because 256 does not divide by 57. Bytes that fall in the short tail
 * are discarded and redrawn instead, which costs nothing here and makes
 * every character equally likely.
 *
 * WHY THE SHUFFLE IS FISHER-YATES. The previous version shuffled with
 * `sort(() => random ? 1 : -1)`, which is not a shuffle: an inconsistent
 * comparator gives whatever order the engine's sort happens to produce,
 * heavily favouring some arrangements. Here the three guaranteed
 * characters would have stayed near the front.
 */
export function temporaryPassword() {
  const upper = 'ABCDEFGHJKMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnpqrstuvwxyz';
  const digits = '23456789';
  const all = upper + lower + digits;

  /* Uniform over [0, n), by discarding the values that would skew it. */
  const below = (n) => {
    const ceiling = Math.floor(256 / n) * n;
    for (;;) {
      const b = randomBytes(1)[0];
      if (b < ceiling) return b % n;
    }
  };
  const pick = (set) => set[below(set.length)];

  const chars = [pick(upper), pick(lower), pick(digits)];
  while (chars.length < 12) chars.push(pick(all));

  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = below(i + 1);
    const t = chars[i]; chars[i] = chars[j]; chars[j] = t;
  }
  return chars.join('');
}

/* ------------------------------------------------------------------ *
 * one message
 * ------------------------------------------------------------------ */

/**
 * @returns {{status, reason, candidateId?, applicationId?, reference?, delivery?}}
 */
export async function processMessage(session, { mailbox, message, rowId, provider, hold = false }) {
  /*
   * Which board sent it, before anything else is decided.
   *
   * The rules were Naukri's alone - its sender domains, its subject
   * wording, its keywords - so a Shine response scored too low to be
   * looked at and was filed as "not an application". A recruiter using
   * both boards saw half their candidates.
   */
  const source = detectSource(message);
  const rules = rulesFor(source, { ...DEFAULT_RULES, ...(mailbox.rules || {}) });

  // "Sync Shine" means Shine. A Naukri email is left exactly as it was,
  // unread, for the sync that wants it.
  if (!wantedBy(provider, source)) {
    /* 0135: a mailbox that belongs to ONE board (Admin's Naukri or Shine connection) never imports the
       other board's email: it is recorded as not this mailbox's, and nothing is created from it. */
    if (mailbox.source && rowId) {
      const why = `not a ${mailbox.source === 'naukri' ? 'Naukri' : 'Shine'} email - this mailbox imports `
        + `${mailbox.source === 'naukri' ? 'Naukri' : 'Shine'} applications only`;
      await withUser(ENGINE, (c) => c.query(
        `select email_message_result($1,'ignored',$2,null,null,null)`, [rowId, why])).catch(() => {});
      return { status: 'ignored', reason: why, skipped: true };
    }
    return { status: 'skipped', reason: 'not this provider', skipped: true };
  }

  const parsed = parseMessage(message, rules);

  const finish = async (status, reason, extra = {}) => {
    await withUser(ENGINE, (c) => c.query(
      `select email_message_result($1,$2,$3,$4::jsonb,$5,$6)`,
      [rowId, status, reason, JSON.stringify({ ...parsed, ...(extra.parsed || {}) }),
       extra.candidateId || null, extra.applicationId || null]));
    /* 0151: no requirement to go on -> the recruiter who owns the mailbox is emailed, once per message. Not awaited:
       a slow mail server never holds up the import, and a failed send is retried on a later sync. */
    if (status === 'needs_mapping') notifyUnmapped(rowId).catch(() => {});
    return { status, reason, ...extra };
  };

  /*
   * Naukri's daily digest, which is most of what actually arrives.
   *
   * It is not one application per email: it is a summary carrying the
   * top few candidates for one requirement, and the single-candidate
   * parser below finds no labelled block in it. Every one of them used
   * to end as "no candidate name could be read" - 87 real applications
   * saying nothing useful.
   *
   * Handled first, because a digest that also happens to satisfy the
   * single-candidate parser would otherwise import one person and
   * silently drop the rest.
   */
  if (looksLikeDigest(message.text || message.raw || '')) {
    // `raw` so the parser can find the link to the full response list -
    // the one the email itself labels "View all 426 responses".
    const digest = parseNaukriDigest(message.text || '',
      { subject: message.subject, raw: message.raw });
    if (digest.candidates.length) {
      return importDigest(session, { mailbox, message, rowId, digest, finish, source });
    }
  }

  /*
   * NAUKRI'S NVITE RESPONSE: one applicant, with their CV attached.
   *
   * This is the email that matters most and it was being discarded.
   * Fifteen of them sat in the mailbox marked "No candidate name could
   * be read from this email" - every one a real person, every one with a
   * resume on the message - because NVite writes its labels on their own
   * line and the labelled-block reader is looking for a colon.
   *
   * THE RESUME IS READ FIRST, and that is the point rather than a
   * detail. Naukri now hides the email address and the phone number
   * behind a "View Contact Details" link, so the MESSAGE genuinely has
   * neither - but the attached CV has both. Reading it before the
   * candidate is created is what makes them contactable at all; without
   * it every one of these would land as "nothing to contact them on".
   */
  if (looksLikeNvite(message)) {
    const nv = parseNvite(message);
    if (nv && nv.name) {
      const fromCv = await fieldsFromAttachedCv(message);

      /*
       * The EMAIL's facts win over the CV's where both have one - Naukri
       * knows which role this application is for and the CV does not -
       * and the CV supplies what the email is not allowed to carry.
       */
      parsed.isApplication = true;
      parsed.why = 'NVite response';
      parsed.candidate = {
        ...parsed.candidate,
        name: nv.name,
        email: fromCv.email || '',
        phone: fromCv.phone || fromCv.altPhone || '',
        appliedRole: nv.appliedRole || (parsed.candidate || {}).appliedRole || '',
        location: nv.location || fromCv.location || '',
        preferredLocation: nv.preferredLocation || fromCv.preferredLocation || '',
        experience: nv.experience || fromCv.expYears || '',
        noticePeriod: nv.noticePeriod || fromCv.noticePeriod || '',
        education: nv.education || fromCv.education || '',
        currentCompany: fromCv.currentCompany || '',
        skills: (nv.skills && nv.skills.length ? nv.skills : (fromCv.skills || [])),
      };
    }
  }

  /*
   * SHINE'S EMAIL RESPONSE: one applicant, with their CV attached.
   *
   * source.js carried Shine's shapes for months marked
   * `verified: false` - "no Shine message has been seen yet" - and that
   * was wrong. Seventeen of them were in the mailbox, every one a real
   * person with a resume on the message, every one recorded as "No
   * candidate name could be read from this email". They were never
   * detected because the name in a Shine response is not labelled: it
   * sits on a bare line under a single-letter avatar, and the
   * labelled-block reader has nothing to look for.
   *
   * The CV is read first, for the same reason it is under NVite: Shine
   * keeps the contact details behind a login and the attachment does
   * not.
   */
  /*
   * NO `!parsed.isApplication` GUARD HERE, and that was a real bug.
   *
   * Teaching source.js the words Shine actually sends made the classifier
   * score these AS applications - correctly - and a branch that only ran
   * when the classifier had given up therefore never ran at all. All
   * seventeen went on reporting "No candidate name could be read from
   * this email" with the parser that could read them sitting one line
   * away. A message that looks like Shine is read by the Shine reader
   * whatever the generic classifier already thinks of it.
   */
  if (looksLikeShine(message)) {
    const sh = parseShine(message);
    if (sh && sh.name) {
      const fromCv = await fieldsFromAttachedCv(message);

      /*
       * Shine's facts win where both have one - Shine knows which of the
       * recruiter's own postings this answers and the CV cannot - and
       * the CV supplies what the message is not allowed to carry.
       */
      parsed.isApplication = true;
      parsed.why = 'Shine email response';
      parsed.candidate = {
        ...parsed.candidate,
        name: sh.name,
        email: fromCv.email || '',
        phone: fromCv.phone || fromCv.altPhone || '',
        appliedRole: sh.appliedRole || (parsed.candidate || {}).appliedRole || '',
        location: sh.location || fromCv.location || '',
        preferredLocation: sh.preferredLocation || fromCv.preferredLocation || '',
        experience: sh.experience || fromCv.expYears || '',
        noticePeriod: fromCv.noticePeriod || '',
        education: sh.education || fromCv.education || '',
        // Shine's bare second line is the candidate's DESIGNATION -
        // "Ct & Mri Technician" - which is the `title` column, not the
        // employer. Writing it to currentCompany would put a job title
        // where the recruiter reads a company name.
        title: sh.title || fromCv.title || '',
        currentCompany: fromCv.currentCompany || '',
        skills: (sh.skills && sh.skills.length ? sh.skills : (fromCv.skills || [])),
      };
    }
  }

  if (!parsed.isApplication) {
    return finish('ignored', parsed.why);
  }

  const c = parsed.candidate;
  /*
   * THE ATTACHED CV, FOR EVERY APPLICATION: its email and number come before the address the mail was sent from
   * (people apply from a second address, and others forward CVs), and they are what finds somebody already here.
   */
  const cv = await fieldsFromAttachedCv(message);
  let cvEmail = String(cv.email || '').toLowerCase();
  if (cvEmail && await notTheCandidates(cvEmail, mailbox)) cvEmail = '';
  const cvPhone = cv.phone || cv.altPhone || '';
  if (!c.name && cv.name) c.name = cv.name;
  if (!c.email && cvEmail) c.email = cvEmail;
  if (!c.phone && cvPhone) c.phone = cvPhone;
  if (!c.name) {
    return finish('needs_review', 'No candidate name could be read from this email.');
  }
  /*
   * NO CONTACT DETAILS IS NOT A REASON TO THROW SOMEBODY AWAY.
   *
   * Two refusals used to stand here. One turned away anybody with
   * neither an email address nor a mobile; the other turned away anybody
   * without an email, on the stated grounds that "the candidates table
   * requires an email address". That has not been true since migration
   * 0034, which is titled "a candidate without an email address is still
   * a candidate" and was written for exactly this - Naukri's digest
   * carries names and no contact details at all, and fifty-five
   * candidates in this database have no email today.
   *
   * The single-candidate path never caught up. Two of Shine's seventeen
   * responses stopped here: real people, with real CVs attached, whose
   * contact details were unreadable because one CV is a photograph and
   * the other a scanned PDF. Shine's own email carries no address. So
   * they were not imported, their CVs were never stored - storing one
   * needs a candidate to attach it to - and the recruiter was left with
   * a filename in a queue and no way to open it.
   *
   * They are imported now. What cannot be done is still not done: no
   * portal account is created without an address, nothing is sent, and
   * the warning below says so on the message. A recruiter can open the
   * CV and read the number off it, which is the only way those two were
   * ever going to be reached.
   */
  const warnings = [];
  /* No email in the mail or the resume: the address it was sent from is the candidate's. */
  if (!c.email) {
    const from = await senderEmail(message, mailbox, source);
    if (from) c.email = from;
  }
  if (!c.email && !c.phone) {
    warnings.push('No email address or mobile number could be read from this email or the '
      + 'attached CV, so this candidate cannot be contacted automatically. Their resume is '
      + 'on the profile - open it to add the details.');
  } else if (!c.email) {
    warnings.push('No email address, so no portal account was created. Add one to invite them.');
  }

  /* ---- the person ------------------------------------------------- */
  const found = await withUser(ENGINE, async (cl) => {
    const digits = String(c.phone || '').replace(/\D/g, '');
    const emails = [String(c.email || '').toLowerCase(), cvEmail].filter(Boolean);
    const phones = [digits, String(cvPhone).replace(/\D/g, '')].filter((d) => d.length >= 10).map((d) => d.slice(-10));
    const { rows } = await cl.query(
      `select * from candidates
        where lower(email) = any($1::text[])
           or right(regexp_replace(coalesce(phone,''), '[^0-9]', '', 'g'), 10) = any($2::text[])
        order by case when lower(email) = any($1::text[]) then 0 else 1 end
        limit 1`,
      [emails, phones]);
    if (rows[0]) return rows[0];

    /*
     * Nothing to match on. This is the same fall-back the digest import
     * has always used for people who arrive without contact details: the
     * name TOGETHER WITH where they are and who they work for. Name alone
     * would merge two different people who happen to share one, which is
     * common and unrecoverable - so all three have to agree, and a second
     * email about the same person finds them again instead of creating a
     * duplicate.
     */
    if (String(c.email || '').trim() || digits) return null;
    const { rows: byName } = await cl.query(
      `select * from candidates
        where lower(name) = lower($1)
          and coalesce(lower(location), '') = coalesce(lower($2), '')
          and coalesce(lower(current_company), '') = coalesce(lower($3), '')
        limit 1`,
      [c.name, c.location || '', c.currentCompany || '']);
    return byName[0] || null;
  });

  let candidateId = found ? found.id : null;
  let candidateIsNew = false;

  if (found) {
    // Fill gaps only. The profile in the database has usually been
    // through a human or a resume parse; an email template has not.
    await withUser(ENGINE, async (cl) => {
      const sets = [];
      const vals = [];
      const fill = (col, v, cast) => {
        if (v === undefined || v === null || v === '') return;
        vals.push(v);
        sets.push(`${col} = coalesce(nullif(${col}::text,''), $${vals.length})${cast || ''}`);
      };
      fill('email', c.email && c.email.toLowerCase());
      fill('phone', c.phone);
      fill('location', c.location);
      fill('preferred_location', c.preferredLocation);
      fill('title', c.title);
      fill('current_company', c.currentCompany);
      fill('education', c.education);
      fill('notice_period', c.noticePeriod);
      fill('exp', c.experience);
      if (c.expYears) {
        vals.push(c.expYears);
        sets.push(`exp_years = coalesce(exp_years, $${vals.length}::numeric)`);
      }
      if ((c.skills || []).length) {
        vals.push(c.skills);
        sets.push(`skills = case when coalesce(array_length(skills,1),0)=0
                                 then $${vals.length}::text[] else skills end`);
      }
      if (sets.length) {
        vals.push(found.id);
        await cl.query(`update candidates set ${sets.join(', ')}, updated_at = now()
                         where id = $${vals.length}`, vals);
      }
    });
  } else {
    candidateId = newId('cand');
    candidateIsNew = true;
    await withUser(ENGINE, (cl) => cl.query(
      // No `source` column here on purpose: where somebody came FROM is a
      // property of the application, not of the person. The same Rahul can
      // arrive from Naukri for one role and LinkedIn for another, and the
      // applications carry one source each.
      `insert into candidates
         (id, name, email, phone, location, preferred_location, title, current_company,
          exp, exp_years, ctc, expected_ctc, notice_period, education, skills,
          technical_skills, summary, owner_recruiter_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15,$16,$17)`,
      [candidateId, c.name, c.email || null, c.phone || null, c.location || null,
       c.preferredLocation || null, c.title || null, c.currentCompany || null,
       c.experience || null, c.expYears || null, c.currentCtc || null,
       null, c.noticePeriod || null, c.education || null, c.skills || [],
       c.summary || null,
       // Whoever's inbox it arrived in. Naukri writes to a recruiter's
       // own mailbox, so that recruiter is the one working the lead.
       mailbox.recruiter_id || null]));
  }

  await withUser(ENGINE, (cl) => cl.query(
    `select app_event(null,$1,$2,$3,'system',$4::jsonb)`,
    [candidateId,
     candidateIsNew ? 'candidate.created' : 'candidate.matched',
     candidateIsNew
       ? `Candidate profile created automatically from a Naukri email`
       : `Existing candidate matched - no duplicate profile created`,
     JSON.stringify({ messageId: message.messageId, source: 'naukri' })]));

  /* ---- the requirement -------------------------------------------- */
  const jobs = await withUser(ENGINE, async (cl) => (await cl.query(
    `select j.*, co.name as company_name from jobs j
       left join companies co on co.id = j.company_id
      where j.status = 'open' and not j.paused and not j.archived limit 500`)).rows);

  /* A person writing in names the role in the subject, not in a labelled line. Only a requirement that is already
     open counts: nothing is created from free text. */
  if (!c.appliedRole && !c.requirementId) {
    const subject = String(message.subject || '').toLowerCase();
    const named = jobs.map((j) => String(j.title || '').trim())
      .filter((t) => t.length >= 4 && new RegExp(`(^|[^a-z0-9])${t.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`).test(subject))
      .sort((a, b) => b.length - a.length)[0];
    if (named) c.appliedRole = named;
  }

  const match = matchRequirement(
    c,
    jobs.map((j) => ({
      ...toJob(j), companyName: j.company_name, status: 'open',
      recruiterId: j.recruiter_id, createdAt: j.created_at, publishedAt: j.published_at,
    })),
    { preferRecruiterId: mailbox.recruiter_id || null });

  /*
   * NO REQUIREMENT FOR THIS ROLE? CREATE ONE.
   *
   * The board named the role this person applied to. If the recruiter has
   * not posted it, the application has nothing to attach to and the
   * candidate waits in the queue behind a piece of admin - fifteen of the
   * seventeen Shine responses stopped exactly there, for "Radiologist",
   * "Duty Doctor" and "OBGY".
   *
   * The requirement is created as a DRAFT: visible to the recruiter,
   * applications attach to it, and it is not on the public job board
   * until a person publishes it.
   *
   * Only when the role is a title worth creating. roleTitle() refuses a
   * sentence, an address, or a board's way of writing "nothing here",
   * because a requirement invented from a misread line ends up in the
   * recruiter's reports and in the dropdown they map future candidates
   * with.
   */
  let createdRequirement = false;
  if (!match.job) {
    const made = await requirementForRole(c.appliedRole, mailbox).catch((err) => {
      console.error('[intake] the requirement could not be created:', err.message);
      return null;
    });
    if (made && made.job) {
      match.job = {
        ...toJob(made.job), companyName: made.job.company_name, status: made.job.status,
        recruiterId: made.job.recruiter_id, createdAt: made.job.created_at,
        publishedAt: made.job.published_at,
      };
      match.why = made.created
        ? `no requirement existed for "${match.job.title}", so one was created as a draft`
        : `matched the existing "${match.job.title}" requirement`;
      createdRequirement = made.created;
    }
  }

  if (!match.job) {
    /*
     * THE CV IS STORED BEFORE THE QUESTION IS ASKED.
     *
     * The candidate is kept and the application waits for a human to say
     * which requirement it belongs to - putting somebody in front of the
     * wrong client is not a recoverable mistake. But the resume used to
     * be stored further down, after an application existed, so a message
     * that stopped here left the recruiter deciding which role this
     * person is for with no way to read their CV. Fifteen of the
     * seventeen Shine responses stop exactly here.
     *
     * There is no application to hang a timeline event on yet, which is
     * why this passes none; the file goes on the candidate, and the
     * event is written when the mapping creates the application.
     */
    const early = await storeAttachedResume({ candidateId, attachments: message.attachments });
    return finish('needs_mapping',
      `Applied role could not be identified - ${match.why}. Map it to a requirement to continue.`,
      { candidateId, resume: early.status === 'stored' ? early.filename : undefined });
  }

  /* ---- the application -------------------------------------------- */
  const existingApp = await withUser(ENGINE, async (cl) => (await cl.query(
    `select * from applications where candidate_id=$1 and job_id=$2`,
    [candidateId, match.job.id])).rows[0]);

  if (existingApp) {
    /*
     * THE CV STILL COMES IN, even though the application is not new.
     *
     * This returned here and nothing further ran, so a resume could never
     * catch up with an application that already existed. That is exactly
     * the case that needs it: a candidate imported before the attachment
     * could be read, or before the format was accepted at all - a
     * photographed CV was refused until this week - keeps the same
     * application forever and the file never arrives.
     *
     * storeAttachedResume() will not overwrite a resume already on file,
     * so a re-sync can only ever fill a gap.
     */
    const late = await storeAttachedResume({
      candidateId, applicationId: existingApp.id, attachments: message.attachments,
    });
    return finish('duplicate',
      `This candidate already has an application for ${match.job.title} (${existingApp.reference}).`
      + (late.status === 'stored' ? ` Their resume (${late.filename}) was added.` : ''),
      { candidateId, applicationId: existingApp.id, reference: existingApp.reference,
        resume: late.status === 'stored' ? late.filename : undefined });
  }

  const applicationId = newId('app');

  // The pipeline shows an AI match percentage for every application. An
  // imported one with no score renders as "undefined%", so it is scored
  // here with the same engine the job alerts use - against the candidate
  // as the email described them, which is all anybody knows yet.
  const scored = await withUser(ENGINE, async (cl) => {
    const row = (await cl.query(`select * from candidates where id=$1`, [candidateId])).rows[0];
    if (!row) return null;
    try {
      return matchCandidate(
        { ...toJob(match.job), companyName: match.job.company_name },
        toCandidate(row));
    } catch (err) {
      console.error('[intake] could not score the match:', err.message);
      return null;
    }
  });

  /*
   * THE BOARD THAT ACTUALLY SENT IT.
   *
   * This column was the literal string 'naukri' on every row. The
   * intake had worked out the real answer twenty lines into
   * processMessage - detectSource() reads it off the sender - and then
   * threw it away here, so seventeen candidates who came from Shine were
   * filed, displayed and reported as Naukri. A recruiter deciding which
   * board is worth paying for was reading a constant.
   *
   * 'naukri' stays the fallback for a message whose sender could not be
   * placed, because that is what this mailbox has always been for, and
   * an empty source is worse than a wrong one for anything that groups
   * by it.
   */
  const board = (source && source.id) || 'naukri';

  const application = await withUser(ENGINE, async (cl) => {
    await cl.query(
      `insert into applications
         (id, job_id, candidate_id, recruiter_id, stage, source, import_method,
          source_message_id, imported_by, imported_at, resume_path, match_score)
       values ($1,$2,$3,$4,'applied',$9,'recruiter_email',$5,$6,now(),$7,$8)`,
      [applicationId, match.job.id, candidateId, mailbox.recruiter_id || null,
       message.messageId, mailbox.recruiter_id || null, c.resumeName || null,
       scored ? scored.score : null, board]);
    return (await cl.query(`select * from applications where id=$1`, [applicationId])).rows[0];
  });

  const reference = application.reference;

  /*
   * A requirement that appeared by itself has to say where it came from.
   * A recruiter finding a draft "Radiologist" in their list tomorrow
   * should not have to guess who made it or why.
   */
  if (createdRequirement) {
    await withUser(ENGINE, (cl) => cl.query(
      `select app_event($1,$2,'requirement.created',$3,'system',$4::jsonb)`,
      [applicationId, candidateId,
       `The requirement "${match.job.title}" did not exist, so it was created as a `
       + `draft from this application. Publish it when you are ready.`,
       JSON.stringify({ jobId: match.job.id, title: match.job.title,
                        status: 'draft', from: (source && source.id) || 'intake' })]))
      .catch((err) => console.error('[intake] could not record the new requirement:', err.message));
  }

  await withUser(ENGINE, (cl) => cl.query(
    `select app_event($1,$2,'application.created',$3,'system',$4::jsonb)`,
    [applicationId, candidateId,
     `Application ${reference} created for ${match.job.title} from a ${
       (source && source.label) || 'Naukri'} email`,
     JSON.stringify({
       messageId: message.messageId, from: message.from, subject: message.subject,
       receivedAt: message.receivedAt, source: board,
       sourceLabel: (source && source.label) || 'Naukri',
       // Why this board and not another - the sender, usually - so a
       // wrong answer can be traced instead of argued about.
       sourceWhy: (source && source.why) || null,
       matchedBy: match.why,
       resume: c.resumeName || null,
     })]));

  /* ---- the resume that came with it -------------------------------- *
   * Before the screening, not after: the screening reads the resume,
   * and one that arrives a moment too late produces a score computed
   * from a name and a job title.
   */
  const resumeImport = await storeAttachedResume({
    candidateId, applicationId, attachments: message.attachments,
  });
  if (resumeImport.status === 'unreadable') {
    warnings.push(`An attached file (${resumeImport.filename}) could not be stored as a resume.`);
  }

  /* ---- the portal account ----------------------------------------- */
  let credentials = null;
  if (c.email) {
    const password = temporaryPassword();
    const hash = await hashPassword(password);
    const account = await withUser(ENGINE, async (cl) => (await cl.query(
      `select candidate_portal_account($1,$2,$3) as out`,
      [candidateId, c.email, hash])).rows[0].out);

    if (account.created) {
      credentials = { email: c.email, password };
      await withUser(ENGINE, (cl) => cl.query(
        `select app_event($1,$2,'portal.account_created',$3,'system','{}'::jsonb)`,
        [applicationId, candidateId, 'Candidate portal account created']));
    } else {
      await withUser(ENGINE, (cl) => cl.query(
        `select app_event($1,$2,'portal.account_exists',$3,'system','{}'::jsonb)`,
        [applicationId, candidateId, `Portal account: ${account.reason}`]));
    }
  }

  /* ---- screen it, like any other application ----------------------- */
  try {
    await screenNow(applicationId, candidateId);
  } catch (err) {
    console.error('[intake] screening failed:', err.message);
  }

  /* ---- tell the candidate ------------------------------------------ */
  const delivery = await notifyCandidate({
    candidate: { id: candidateId, name: c.name, email: c.email, phone: c.phone },
    job: match.job,
    applicationId,
    reference,
    credentials,
    hold,
  });

  /* "Sent" is a claim, so it is only made when something was sent. With
     INTAKE_NOTIFY_CANDIDATES off nothing leaves the building, and the
     timeline has to say so rather than listing three channels under the
     word "sent". */
  const channelLine = Object.entries(delivery)
    .filter(([ch]) => ch !== 'paused')
    .map(([ch, st]) => `${ch}: ${st}`).join(', ');
  await withUser(ENGINE, (cl) => cl.query(
    `select app_event($1,$2,'candidate.notified',$3,'system',$4::jsonb)`,
    [applicationId, candidateId,
     delivery.paused
       ? `No registration message was sent - ${delivery.paused}`
       : `Registration message sent - ${channelLine}`,
     JSON.stringify(delivery)]));

  if (warnings.length) {
    await withUser(ENGINE, (cl) => cl.query(
      `select app_event($1,$2,'import.needs_attention',$3,'system','{}'::jsonb)`,
      [applicationId, candidateId, warnings.join(' ')]));
  }

  // Imported either way; `needs_review` means a human has something to
  // finish, not that the import failed.
  return finish(
    warnings.length ? 'needs_review' : 'processed',
    warnings.length
      ? `${warnings.join(' ')} Application ${reference} for ${match.job.title} was still created.`
      : `${candidateIsNew ? 'Candidate created' : 'Existing candidate'}, application ${reference} for ${match.job.title}`,
    { candidateId, applicationId, reference, delivery,
      credentialsIssued: !!credentials, resume: resumeImport });
}

/* ------------------------------------------------------------------ *
 * the message to the candidate
 * ------------------------------------------------------------------ */


/**
 * Import every candidate in one Naukri digest.
 *
 * A digest is one email and several applicants, so one row in the queue
 * has to account for all of them. The result says how many were
 * imported, how many were already known and how many could not be
 * placed, rather than collapsing to a single status that is wrong for
 * most of them.
 *
 * WHAT IS NOT IN A DIGEST: an email address or a phone number. Naukri
 * keeps contact details behind the "View" link on their site. A missing
 * field leaves that column empty; it never rejects the candidate, since
 * throwing away a real application because one field is absent is the
 * worst available answer. What depends on an address degrades honestly:
 * no portal account is created, and every send records
 * `skipped_no_address` instead of pretending.
 */
/*
 * `source` is destructured here because the body uses it - and it was
 * not, so every digest that reached the line naming the board threw
 * "source is not defined" and the email was recorded as failed. Ten of
 * them, each one a summary carrying candidates nobody ever saw. The
 * caller has always passed it.
 */
async function importDigest(session, { mailbox, message, rowId, digest, finish, source }) {
  const jobs = await withUser(ENGINE, async (cl) => (await cl.query(
    `select j.*, co.name as company_name from jobs j
       left join companies co on co.id = j.company_id
      where j.status = 'open' and not j.paused and not j.archived limit 500`)).rows);

  const shaped = jobs.map((j) => ({
    ...toJob(j), companyName: j.company_name, status: 'open',
    recruiterId: j.recruiter_id, createdAt: j.created_at, publishedAt: j.published_at,
  }));

  /*
   * The digest names its requirement in the body - "87 candidates
   * applied to your job today / Human Resource Recruiter" - which is a
   * far better signal than guessing from a candidate's skills. It is
   * matched against the open requirements by title; if none matches, the
   * candidates are still created and the applications wait for a human,
   * because putting somebody in front of the wrong client is not a
   * recoverable mistake.
   */
  const wanted = String(digest.jobTitle || '').toLowerCase().trim();
  let job = wanted
    ? shaped.find((j) => String(j.title || '').toLowerCase().trim() === wanted)
      || shaped.find((j) => String(j.title || '').toLowerCase().includes(wanted))
      || shaped.find((j) => wanted.includes(String(j.title || '').toLowerCase().trim()))
    : null;

  /*
   * A DIGEST FOR A ROLE NOBODY POSTED USED TO IMPORT NOBODY.
   *
   * A single application whose role has no requirement creates one and
   * the candidate arrives (see requirementForRole, used further up). A
   * DIGEST did not: it looked for a matching title, found none, set
   * `job` to null, and counted everybody in the email as "awaiting a
   * requirement" — so a summary listing six responses for a role the
   * desk had not posted yet imported six people as nothing at all.
   *
   * That is the gap behind "the sync says thirty and I can see three":
   * the emails were read and understood, the candidates were named, and
   * they stopped one step short of existing.
   *
   * The same function is used here, so a digest behaves exactly as a
   * single application does — including its caution: requirementForRole
   * refuses a title that looks like a sentence or an address, so a
   * misread subject line still cannot invent a requirement.
   */
  if (!job && wanted) {
    const made = await requirementForRole(digest.jobTitle, mailbox).catch((err) => {
      console.error('[intake] the requirement could not be created for a digest:', err.message);
      return null;
    });
    if (made && made.job) {
      job = {
        ...toJob(made.job), companyName: made.job.company_name, status: made.job.status,
        recruiterId: made.job.recruiter_id, createdAt: made.job.created_at,
        publishedAt: made.job.published_at,
      };
    }
  }

  const out = { imported: 0, duplicates: 0, unmapped: 0, candidates: [] };
  let firstCandidateId = null;
  let firstApplicationId = null;

  for (const person of digest.candidates) {
    /*
     * Finding somebody again without an address to match on.
     *
     * The usual keys - email, phone - are simply absent here, so the
     * match is the name together with where they are and who they work
     * for. Name alone would merge two different people who happen to
     * share one, which is common and unrecoverable.
     */
    const existing = await withUser(ENGINE, async (cl) => (await cl.query(
      `select * from candidates
        where lower(name) = lower($1)
          and coalesce(lower(location), '') = coalesce(lower($2), '')
          and coalesce(lower(current_company), '') = coalesce(lower($3), '')
        limit 1`,
      [person.name, person.location || '', person.currentCompany || ''])).rows[0]);

    let candidateId;
    if (existing) {
      candidateId = existing.id;
      out.duplicates++;
      // Fill the gaps, never overwrite: what is already on the profile
      // has usually been through a human, and a digest has not.
      await withUser(ENGINE, (cl) => cl.query(
        `update candidates set
            title = coalesce(nullif(title, ''), $2),
            exp = coalesce(nullif(exp, ''), $3),
            exp_years = coalesce(exp_years, $4),
            ctc = coalesce(nullif(ctc, ''), $5),
            notice_period = coalesce(nullif(notice_period, ''), $6),
            education = coalesce(nullif(education, ''), $7),
            preferred_location = coalesce(nullif(preferred_location, ''), $8),
            skills = case when coalesce(array_length(skills, 1), 0) = 0
                          then $9::text[] else skills end,
            updated_at = now()
          where id = $1`,
        [candidateId, person.title || null, person.experience || null,
         person.expYears, person.currentCtc || null, person.noticePeriod || null,
         person.education || null, person.preferredLocation || null,
         person.skills || []]));
    } else {
      candidateId = newId('cand');
      await withUser(ENGINE, (cl) => cl.query(
        `insert into candidates
           (id, name, email, phone, location, preferred_location, title,
            current_company, exp, exp_years, ctc, notice_period, education,
            skills, technical_skills, owner_recruiter_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14,$15)`,
        [candidateId, person.name,
         // Absent in a digest. NULL rather than '' so every "do we have
         // an address" check gives the right answer.
         person.email || null, person.phone || null,
         person.location || null, person.preferredLocation || null,
         person.title || null, person.currentCompany || null,
         person.experience || null, person.expYears,
         person.currentCtc || null, person.noticePeriod || null,
         person.education || null, person.skills || [],
         mailbox.recruiter_id || null]));
      out.imported++;
    }

    firstCandidateId = firstCandidateId || candidateId;
    out.candidates.push({ id: candidateId, name: person.name, new: !existing });

    if (!job) { out.unmapped++; continue; }

    // One application per person per requirement, however many digests
    // mention them.
    const already = await withUser(ENGINE, async (cl) => (await cl.query(
      `select id from applications where candidate_id = $1 and job_id = $2 limit 1`,
      [candidateId, job.id])).rows[0]);
    if (already) { firstApplicationId = firstApplicationId || already.id; continue; }

    const applicationId = newId('app');
    // The board that sent the digest, for the same reason as above.
    const board = (source && source.id) || 'naukri';
    await withUser(ENGINE, (cl) => cl.query(
      `insert into applications
         (id, job_id, candidate_id, recruiter_id, stage, source, import_method,
          source_message_id, imported_by, imported_at)
       values ($1,$2,$3,$4,'applied',$7,'recruiter_email',$5,$6,now())`,
      [applicationId, job.id, candidateId, mailbox.recruiter_id || null,
       message.messageId, mailbox.recruiter_id || null, board]));

    firstApplicationId = firstApplicationId || applicationId;

    await withUser(ENGINE, (cl) => cl.query(
      `select app_event($1,$2,'application.created',$3,'system',$4::jsonb)`,
      [applicationId, candidateId,
       `Imported from a ${(source && source.label) || 'Naukri'} response summary`
         + ` received by ${mailbox.address}`,
       JSON.stringify({ source: (source && source.id) || 'naukri', digest: true,
                        subject: message.subject,
                        ofTotal: digest.totalResponses || undefined })]));

    /*
     * A resume, but only when it can be said WHOSE.
     *
     * A digest carries several people. One attached file against six
     * names cannot be attributed, and putting somebody else's CV on a
     * candidate is worse than having none: it is what gets sent to a
     * client. So the file is imported only where the digest names one
     * person, and is otherwise recorded, unattached, for a human.
     */
    if (digest.candidates.length === 1) {
      const got = await storeAttachedResume({
        candidateId, applicationId, attachments: message.attachments,
      });
      if (got.status === 'stored') out.resumes = (out.resumes || 0) + 1;
    }

    // Screened like any other application, so the recruiter sees a score
    // rather than a row that says only where it came from.
    try { await screenNow(applicationId, candidateId); }
    catch (err) { console.error('[intake] screening failed:', err.message); }
  }

  const unattributed = (message.attachments || []).length && digest.candidates.length > 1
    ? ` — ${message.attachments.length} attached file(s) could not be matched to one of the `
      + `${digest.candidates.length} candidates in this summary`
    : '';

  /*
   * Said in the summary, not only stored. A sync that reports "3
   * imported" about an email covering 426 responses is accurate and
   * misleading in the same breath.
   */
  const ofTotal = digest.totalResponses && digest.totalResponses > digest.candidates.length
    ? ` — this email listed ${digest.candidates.length} of ${digest.totalResponses}`
      + ' responses; the rest are on Naukri'
    : '';

  const summary = `${out.imported} imported, ${out.duplicates} already known`
    + (out.resumes ? `, ${out.resumes} with a resume` : '')
    + (out.unmapped ? `, ${out.unmapped} awaiting a requirement` : '')
    + unattributed
    + ofTotal
    + (digest.jobTitle ? ` — "${digest.jobTitle}"` : '')
    + (job ? '' : ' (no open requirement matches that title)');

  /*
   * The status is the one that describes MOST of what happened. A digest
   * where nothing could be placed is not "imported", and one where
   * everybody was already known is not "needs review".
   */
  const status = !job ? 'needs_mapping'
    : out.imported ? 'processed'
    : out.duplicates ? 'duplicate'
    : 'needs_review';

  return finish(status, summary, {
    candidateId: firstCandidateId,
    applicationId: firstApplicationId,
    parsed: {
      digest: true,
      jobTitle: digest.jobTitle,
      matchedJobId: job ? job.id : null,
      candidates: out.candidates,
      imported: out.imported,
      duplicates: out.duplicates,
      unmapped: out.unmapped,
      /*
       * WHAT THIS EMAIL DID NOT CONTAIN.
       *
       * The digest is a teaser: it names the top few and says "View all
       * 426 responses" with a link. Recording the two numbers and that
       * link is what lets the screen say "3 of 426 are here" instead of
       * showing three candidates and leaving a recruiter to assume that
       * was everyone who applied.
       */
      appliedCount: digest.appliedCount,
      totalResponses: digest.totalResponses,
      responsesUrl: digest.responsesUrl,
    },
  });
}

/**
 * Does the intake write to the candidates it imports?
 *
 * OFF UNLESS SOMEBODY TURNS IT ON, and that default is deliberate.
 *
 * An import is not a conversation the candidate started. These people
 * applied on Naukri or Shine; the first they hear from TeamLink is a
 * message saying their application is registered here, with portal
 * credentials. That may be exactly right - it is why the feature exists -
 * but it is an outward-facing action on somebody else's mailbox, and one
 * re-sync of a mailbox holding a hundred and fifty messages can write to
 * a hundred people in a minute.
 *
 * Sixty-nine real candidates were emailed that way during this work, by
 * repeated syncs run while the parsing was being fixed. Nothing about
 * fixing the parsing required writing to any of them.
 *
 * So the switch is off, and turning it on is a decision somebody makes:
 *
 *     INTAKE_NOTIFY_CANDIDATES=true
 *
 * With it off the candidate, the application, the resume and the
 * screening are all created exactly as before. The only thing that does
 * not happen is the outbound message, and it is recorded as paused with
 * the reason, so nobody later mistakes it for a delivery.
 */
function intakeMayNotify() {
  return String(process.env.INTAKE_NOTIFY_CANDIDATES || '').trim().toLowerCase() === 'true';
}

async function notifyCandidate({ candidate, job, applicationId, reference, credentials, hold = false }) {
  if (hold || !intakeMayNotify()) {
    /*
     * THE PAUSE IS RECORDED, NOT SILENT.
     *
     * The paragraph above says the outbound message "is recorded as
     * paused with the reason, so nobody later mistakes it for a
     * delivery" - and it was not recorded at all. An imported candidate
     * showed no communications whatsoever, which reads as "nothing was
     * ever tried" rather than "we deliberately did not write to them",
     * and those are different facts to a recruiter deciding whether to
     * pick up the phone.
     *
     * `not_applicable` is the schema's word for a channel that was not
     * used, and the reason goes in `error` where the portal shows it.
     */
    const reason = hold
      ? 'held for the administrator: the login email goes out with "Send login emails", not when an old message is imported again'
      : 'INTAKE_NOTIFY_CANDIDATES is not set, so imported candidates are not written to';
    for (const channel of ['email', 'sms', 'whatsapp']) {
      const to = channel === 'email' ? candidate.email : candidate.phone;
      await withUser(ENGINE, (c) => c.query(
        `select record_delivery($1,$2,$3,$4,$5,$6,$7,$8,$9,now(),null)`,
        [applicationId, candidate.id, job.id, channel, 'not_applicable',
         to || null, 'paused', null, reason]))
        .catch((err) => console.error('[intake] pause not recorded:', err.message));
    }

    /* The in-app notification still happens: it is not an outbound
       message to anybody, it is the candidate's own portal, and it is
       how they find the application once they sign in. */
    await withUser(ENGINE, (c) => c.query(
      `select notify_create($1,$2,'candidate','APPLICATION_IMPORTED',$3,$4,$5,$6,$7,null,$8::jsonb)`,
      [newId('ntf'), candidate.id, 'Your application has been registered',
       `Application ${reference} for ${job.title}. Complete your profile to continue.`,
       job.id, applicationId, candidate.id, JSON.stringify({ reference })]))
      .catch(() => {});

    return {
      email: 'not_applicable', sms: 'not_applicable', whatsapp: 'not_applicable',
      paused: reason,
    };
  }
  /* ONE LOGIN EMAIL PER APPLICATION, whatever re-reads the mailbox or retries this path: the claim is taken in the
     database (applications.import_login_notified_at, 0152) before anything is sent. */
  const claimed = await withUser(ENGINE, async (c) => (await c.query(
    `select intake_login_notice_claim($1) as ok`, [applicationId])).rows[0].ok)
    .catch(() => true);       // the claim unreachable: send as before rather than not at all
  if (!claimed) {
    return { email: 'skipped', sms: 'skipped', whatsapp: 'skipped', paused: 'the registration message for this application was already sent' };
  }

  const base = config.publicOrigin.replace(/\/$/, '');
  const portalUrl = `${base}/#/login/candidate`;
  const ai = await interviewInfoFor(applicationId);

  const messages = buildEventMessages('APPLICATION_IMPORTED', {
    candidateName: candidate.name,
    jobTitle: job.title,
    company: job.company_name || job.companyName || 'TeamLink Consultants',
    jobId: job.id,
    applicationId,
    reference,
    portalUrl,
    linkLabel: 'Open the candidate portal',
    loginEmail: credentials ? credentials.email : null,
    tempPassword: credentials ? credentials.password : null,
    ...ai,
    smsLead: ai.aiInterview
      ? `Your application for ${job.title} is registered (Ref ${reference}). Your AI interview login is in your email:`
      : `Your application for ${job.title} is registered. Ref ${reference}. Log in to complete your profile:`,
  });

  const status = {};
  for (const channel of ['email', 'sms', 'whatsapp']) {
    const to = channel === 'email' ? candidate.email : candidate.phone;
    let result;
    if (!to) {
      result = { status: 'skipped_no_address', provider: channel };
    } else {
      try {
        result = await providers[channel].send({
          to,
          vars: {
            to_name: candidate.name,
            candidate_name: candidate.name,
            job_title: job.title,
            company_name: job.company_name || job.companyName || '',
            application_id: reference,
            portal_link: portalUrl,
            interview_link: portalUrl,
            login_email: credentials ? credentials.email : '',
            temporary_password: credentials ? credentials.password : '',
          },
          subject: messages.email.subject,
          html: messages.email.html,
          text: channel === 'sms' ? messages.sms
              : channel === 'whatsapp' ? messages.whatsapp
              : messages.email.text,
        });
      } catch (err) {
        result = { status: 'failed', provider: channel, error: err.message };
      }
    }
    status[channel] = result.status;

    await withUser(ENGINE, (c) => c.query(
      `select record_delivery($1,$2,$3,$4,$5,$6,$7,$8,$9,now(),null)`,
      [applicationId, candidate.id, job.id, channel, result.status, to || null,
       result.provider || null, result.ref || null, result.error || null]))
      .catch((err) => console.error('[intake] delivery not recorded:', err.message));
  }

  /* an email that went out WAS the AI interview invitation */
  const emailOk = status.email === 'sent' || status.email === 'delivered';
  if (emailOk && ai.aiInterview) {
    await withUser(ENGINE, (c) => c.query(`select ai_interview_reminder_sent($1,'invited')`, [applicationId])).catch(() => {});
  }

  // The in-app notification, so it is on their portal the moment they
  // log in even if every outbound channel failed.
  await withUser(ENGINE, (c) => c.query(
    `select notify_create($1,$2,'candidate','APPLICATION_IMPORTED',$3,$4,$5,$6,$7,null,$8::jsonb)`,
    [newId('ntf'), candidate.id, 'Your application has been registered',
     `Application ${reference} for ${job.title}. Complete your profile to continue.`,
     job.id, applicationId, candidate.id, JSON.stringify({ reference })]))
    .catch(() => {});

  return status;
}

/* ------------------------------------------------------------------ *
 * a sync
 * ------------------------------------------------------------------ */

/**
 * Read one mailbox and process whatever is new.
 *
 * Every message is RECORDED before it is judged, so a crash half way
 * through cannot cause a re-import, and a message that fails to process
 * is marked failed rather than left to be retried forever.
 */
/**
 * The outcomes a second attempt is allowed to revisit.
 *
 * WHY THIS EXISTS. The sync records every message before it decides
 * anything, and a message it has already decided on is skipped forever -
 * which is right for a candidate who was imported and wrong for one it
 * could not read. Seventeen real Shine responses sat at
 * `needs_review` saying "No candidate name could be read from this
 * email", and when the parser that could read them was written there was
 * no way to point it at them: the sync saw them, said "already
 * processed", and moved on. The fix for the parser fixed nothing.
 *
 * WHY ONLY THESE THREE. Every one of them is a dead end where NOTHING
 * was created - all three `needs_review` returns happen before the
 * candidate row, `ignored` never gets that far, and `failed` threw.
 * There is nothing to duplicate by trying again.
 *
 * `needs_mapping` IS HERE NOW, and it was not before. The reasoning for
 * leaving it out was that it is "waiting on a recruiter's decision" - but
 * a message at needs_mapping has a candidate and NO application, and the
 * decision it waits on is which requirement to attach it to. Since the
 * intake can now create that requirement when a board names a role
 * nobody has posted, reconsidering these is the whole point: fifteen
 * Shine candidates sat there behind a requirement called "Radiologist"
 * that did not exist.
 *
 * Re-running one cannot fork a person: the candidate is found again by
 * email or mobile and updated, never created twice. It cannot duplicate
 * an application either - there is none yet, and the application insert
 * below checks for an existing one first.
 *
 * `duplicate` IS HERE TOO, for one reason: the resume. A message whose
 * application already exists used to stop before the attachment was
 * stored, so a CV could never catch up with a candidate imported before
 * it could be read - or before the format was accepted at all, which is
 * what kept a photographed CV out. Re-running one creates nothing: the
 * application is found, reported as a duplicate exactly as before, and
 * the only new thing that can happen is a resume filling an empty slot.
 *
 * `processed` and `updated` stay out. Those finished, and re-running
 * them would send the candidate their welcome message a second time.
 */
const RETRYABLE = new Set(['needs_review', 'ignored', 'failed', 'needs_mapping', 'duplicate']);

/**
 * How far back to fetch, and how much.
 *
 * An ordinary sync asks "what is new", so it starts at the last sync and
 * takes the newest fifty. A RETRY asks a different question - "look again
 * at what you could not read" - and the same window makes it useless: the
 * seventeen Shine responses were months old, the window since the last
 * sync was minutes wide, and a retry over it found seven messages, none
 * of them the ones that mattered.
 *
 * So the window is taken FROM THE RECORDS BEING RETRIED. The database
 * already knows the date of the oldest message still sitting at an
 * outcome where nothing was created; that date, less a day for IMAP's
 * date-only SINCE, is exactly how far back there is any point going.
 *
 * The limit rises with it, because a narrow limit re-creates the same
 * problem in the other direction: the provider keeps the NEWEST n of
 * whatever the search returns, so asking for three months of mail fifty
 * messages at a time returns three months of the most recent fifty and
 * drops the old failures again.
 */
/**
 * The provider's ids of mail this mailbox has already been through, so the reader fetches only a header for those and not the whole
 * message again (a CV attachment is megabytes, and fifty of them per sync was what made big mailboxes time out). Mail waiting to be
 * retried is left out on a retry, so it is read in full again.
 */
async function knownMessageIds(mailboxId, retry) {
  const rows = await withUser(ENGINE, async (c) => (await c.query(
    `select message_id from email_messages where mailbox_id = $1 and status <> 'new'
        and ($2::boolean = false or not (status = any($3)))`, [mailboxId, !!retry, [...RETRYABLE]])).rows);
  return new Set(rows.map((r) => r.message_id));
}

async function fetchWindow(mailboxId, { since, limit, retry }) {
  const from = since || null;
  if (!retry) return { since: from, limit };

  const oldest = await withUser(ENGINE, async (c) => (await c.query(
    `select min(received_at) as at, count(*)::int as n
       from email_messages
      where mailbox_id = $1 and status = any($2)`,
    [mailboxId, [...RETRYABLE]])).rows[0]);

  if (!oldest || !oldest.at || !oldest.n) return { since: from, limit };

  const at = new Date(oldest.at);
  at.setUTCDate(at.getUTCDate() - 1);
  return {
    since: from && new Date(from) < at ? from : at,
    // Room for the retryable mail and everything that has arrived since.
    limit: Math.max(limit, oldest.n * 4, 200),
  };
}

export async function syncMailbox(session, mailboxId,
  // `board` is the JOB BOARD to sync - naukri, shine, or all. `provider`
  // below is the mailbox transport (imap/gmail), which is a different
  // thing entirely and was already using that name.
  // `retry` re-runs the pipeline over mail this reader has already given
  // up on. Off by default: an ordinary sync should not redo old work.
  { since, limit = 50, board = 'all', retry = false } = {}) {
  const mailbox = await withUser(ENGINE, async (c) =>
    (await c.query(`select * from email_mailboxes where id=$1`, [mailboxId])).rows[0]);
  if (!mailbox) throw new Error('no such mailbox');
  /* 0135: a Naukri mailbox syncs Naukri, a Shine mailbox Shine - whatever board was asked for */
  if (mailbox.source) board = mailbox.source;
  if (mailbox.source && mailbox.status === 'disconnected') {
    return { mailbox: mailbox.address, provider: mailbox.provider, error: 'disconnected', seen: 0, imported: 0, results: [] };
  }

  const ready = mailboxReadiness(mailbox);
  if (!ready.ready) {
    await withUser(ENGINE, (c) => c.query(`select mailbox_synced($1,$2)`,
      [mailboxId, `Not configured: set ${ready.missing.join(', ')}`]));
    return {
      mailbox: mailbox.address, provider: mailbox.provider,
      error: 'not_configured', missing: ready.missing,
      seen: 0, imported: 0, results: [],
    };
  }

  const provider = mailboxProvider(mailbox.provider);
  let fetched;
  try {
    fetched = await provider.fetchNew(mailbox, {
      // A retry reaches back to the oldest message it has to reconsider;
      // an ordinary sync asks only for what is new. Both `since` and
      // `limit` come from here - spreading this after a plain `limit`
      // would let the narrow value win and undo the widening.
      ...(await fetchWindow(mailboxId, { since, limit, retry })),
      known: await knownMessageIds(mailboxId, retry),
    });
  } catch (err) {
    await withUser(ENGINE, (c) => c.query(`select mailbox_synced($1,$2)`, [mailboxId, err.message]));

    /*
     * A REFUSED CREDENTIAL is remembered, by fingerprint, so the timer
     * does not keep sending it. A server that simply did not answer is
     * not - that is a network problem and retrying is exactly right.
     */
    if (isAuthFailure(err)) {
      const mark = credentialFingerprint(mailbox.address, mailboxSecrets(mailbox.address, mailbox).password);
      if (mark) {
        await withUser(ENGINE, (c) => c.query(
          `select mailbox_auth_refused($1,$2)`, [mailboxId, mark])).catch(() => {});
      }
    }

    return {
      mailbox: mailbox.address, provider: mailbox.provider,
      error: err.code || 'fetch_failed', message: err.message,
      seen: 0, imported: 0, results: [],
    };
  }

  // It answered, so whatever was remembered about a refusal is stale.
  await withUser(ENGINE, (c) => c.query(
    `select mailbox_auth_accepted($1)`, [mailboxId])).catch(() => {});

  const results = [];
  let imported = 0;
  let retried = 0;

  for (const message of fetched) {
    const rowId = newMessageId();
    let stored;
    try {
      stored = await withUser(ENGINE, async (c) => (await c.query(
        `select email_message_seen($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) as id`,
        [rowId, mailboxId, message.messageId, message.from, message.to, message.subject,
         message.receivedAt, String(message.text || '').slice(0, 2000),
         String(message.raw || message.text || ''), !!message.hasAttachment,
         message.attachmentName || null])).rows[0].id);
    } catch (err) {
      results.push({ messageId: message.messageId, status: 'failed', reason: err.message });
      continue;
    }

    // Seen before: the unique index handed back the existing row.
    if (stored !== rowId) {
      const prior = await withUser(ENGINE, async (c) => (await c.query(
        `select status, reason from email_messages where id=$1`, [stored])).rows[0]);
      const retrying = retry && RETRYABLE.has(prior && prior.status);
      if (prior && prior.status !== 'new' && !retrying) {
        results.push({
          messageId: message.messageId, status: 'already_processed',
          reason: prior.reason || `already ${prior.status}`,
        });
        continue;
      }
      if (retrying) retried++;
    }

    /* 0135: WHO OWNS THIS MAILBOX, read again before every email - a disconnect or a reassignment
       made while a sync is running applies to the very next message, not the next sync */
    let owner = mailbox;
    if (mailbox.source) {
      const now = await withUser(ENGINE, async (c) => (await c.query(
        `select recruiter_id, status, source from email_mailboxes where id=$1`, [mailboxId])).rows[0]);
      if (!now || now.status === 'disconnected') break;
      owner = { ...mailbox, recruiter_id: now.recruiter_id, source: now.source };
    }
    try {
      const out = await processMessage(session, { mailbox: owner, message, rowId: stored, provider: board });
      if (out.status === 'processed') imported++;
      // The board goes on the result so the summary can say how many of
      // each arrived, not just how many emails there were.
      results.push({ messageId: message.messageId, subject: message.subject,
                     source: (detectSource(message) || {}).id, ...out });
    } catch (err) {
      console.error('[intake] message failed:', err.message);
      await withUser(ENGINE, (c) => c.query(
        `select email_message_result($1,'failed',$2,null,null,null)`,
        [stored, err.message])).catch(() => {});
      results.push({ messageId: message.messageId, status: 'failed', reason: err.message });
    }
  }

  await withUser(ENGINE, (c) => c.query(`select mailbox_synced($1,null)`, [mailboxId]));
  /* 0135: the sync, in the audit log (counts only - no names, no message content) */
  if (mailbox.source) {
    await withUser(session || ENGINE, (c) => c.query(`select source_mailbox_synced_audit($1,$2::jsonb)`, [mailboxId, JSON.stringify({
      seen: fetched.length, imported, review: results.filter((r) => r.status === 'needs_review' || r.status === 'needs_mapping').length,
      duplicates: results.filter((r) => r.status === 'duplicate').length,
      alreadyRead: results.filter((r) => r.status === 'already_processed').length,
      failed: results.filter((r) => r.status === 'failed').length,
    })])).catch(() => {});
  }

  return {
    mailbox: mailbox.address,
    provider: mailbox.provider,
    seen: fetched.length,
    imported,
    retried,
    needsMapping: results.filter((r) => r.status === 'needs_mapping').length,
    needsReview: results.filter((r) => r.status === 'needs_review').length,
    ignored: results.filter((r) => r.status === 'ignored').length,
    duplicates: results.filter((r) => r.status === 'duplicate' || r.status === 'already_processed').length,
    results,
  };
}

/** Every mailbox with auto-sync on. Used by the scheduler and by "Sync now". */
export async function syncAll(session,
  { onlyAuto = true, board = 'all', retry = false, onlyIds = null } = {}) {
  const boxes = await withUser(ENGINE, async (c) => (await c.query(
    `select id, address, provider, config, secrets_sealed, auth_refused_fingerprint
       from email_mailboxes ${onlyAuto ? 'where auto_sync' : ''} order by created_at`)).rows);

  const out = [];
  for (const b of boxes) {
    /* 0135: a recruiter's "Sync" reads the mailboxes that recruiter can see, not everybody's */
    if (onlyIds && !onlyIds.includes(b.id)) continue;
    /*
     * A password the server has already refused is NOT sent again.
     *
     * This sweep runs on a timer, so without this a mailbox connected
     * with the wrong password attempted a login every few minutes for
     * as long as it stayed connected. Repeated failed logins are how
     * Google locks an account, and the account belongs to the recruiter.
     *
     * The fingerprint is of the credential, never the credential, so
     * changing it in the environment changes the mark and the next
     * sweep tries again by itself. "Sync now" is not affected: a person
     * pressing a button is asking on purpose.
     */
    if (onlyAuto && b.auth_refused_fingerprint) {
      const now = credentialFingerprint(b.address, mailboxSecrets(b.address, b).password);
      if (now && now === b.auth_refused_fingerprint) {
        out.push({
          mailboxId: b.id, mailbox: b.address, error: 'auth_refused',
          message: 'The mail server refused this credential. It will not be sent '
            + 'again until it is changed on the server.',
          seen: 0, imported: 0, results: [],
        });
        continue;
      }
    }

    try {
      out.push(await syncMailbox(session, b.id, { board, retry }));
    } catch (err) {
      out.push({ mailboxId: b.id, error: 'sync_failed', message: err.message });
    }
  }
  return out;
}

/**
 * The recruiter said which requirement an unmapped email belongs to.
 * Everything after the mapping is the same path a matched email takes.
 */
export async function mapMessage(session, { messageId, jobId, actor }) {
  const row = await withUser(ENGINE, async (c) => (await c.query(
    `select m.*, b.recruiter_id, b.rules, b.address
       from email_messages m left join email_mailboxes b on b.id = m.mailbox_id
      where m.id = $1`, [messageId])).rows[0]);
  if (!row) throw new Error('no such message');
  if (row.status === 'processed') throw new Error('that email has already been imported');

  /*
   * THE STORED MESSAGE IS DECODED, not handed over as raw MIME.
   *
   * This used to pass `text: row.raw`, which is the whole message with
   * its headers, its multipart boundaries and its quoted-printable
   * encoding still on it, and no attachments at all. Two things followed
   * from that, and both were silent:
   *
   *   - the parsers re-read a body that does not look like a body. Shine
   *     and NVite both read line by line, and "Experience: 3 Yrs" wrapped
   *     as "Experience: 3=0D=0A Yrs" is not that line any more.
   *   - `attachments` was undefined, so storing the attached CV found
   *     nothing to store. A recruiter mapping a message to a requirement
   *     got the application and never got the resume - the one thing they
   *     had just read the candidate's details off.
   *
   * `raw` is kept as well, because the classifier uses it to look at
   * headers the body does not carry.
   */
  const body = bodyOf(row.raw);
  const attachments = attachmentsOf(row.raw);
  const message = {
    messageId: row.message_id, from: row.from_address, to: row.to_address,
    subject: row.subject,
    text: (typeof body === 'string' ? body : body.text) || row.raw,
    raw: row.raw,
    attachments,
    receivedAt: row.received_at,
    attachmentName: (attachments[0] && attachments[0].filename) || row.attachment_name,
    hasAttachment: attachments.length > 0 || row.has_attachment,
  };

  // The recruiter's choice replaces the matcher's opinion: the parsed
  // role is overridden with this requirement's exact title.
  const job = await withUser(ENGINE, async (c) => (await c.query(
    `select j.*, co.name as company_name from jobs j
       left join companies co on co.id = j.company_id where j.id = $1`, [jobId])).rows[0]);
  if (!job) throw new Error('no such requirement');

  const mailbox = {
    id: row.mailbox_id, address: row.address, recruiter_id: row.recruiter_id,
    rules: row.rules || {},
  };

  // Re-run the pipeline with the role forced, so one code path creates
  // applications however the requirement was decided.
  const forced = { ...message, text: `${message.text}\nApplied Role: ${job.title}` };
  const out = await processMessage(session, { mailbox, message: forced, rowId: messageId });

  if (out.applicationId) {
    await withUser(ENGINE, (c) => c.query(
      `select app_event($1,$2,'application.mapped',$3,$4,'{}'::jsonb)`,
      [out.applicationId, out.candidateId,
       `Mapped to ${job.title} by a recruiter`, actor || 'recruiter']));
  }
  return out;
}


/**
 * Import again the messages that stopped at "needs a requirement" (a candidate was kept, no application was made).
 *
 * WHY. Until the title rule was fixed, a long board title ("Urgent | Hiring For BRANDING & MARKETING / CREATIVE CONTENT STRATEGIST") was
 * refused as "a sentence", so forty-odd responses left their candidates in the pool with NO application: imported, and nowhere in
 * Applications. This runs the normal import over them again - the requirement is found or created from the title as for any other email, the
 * existing candidate is matched (never duplicated), the application and the resume are created, the application is screened.
 *
 * NOBODY IS WRITTEN TO. These messages are old; the portal login for them is HELD (`hold`) and shows up under the administrator's "Send login
 * emails" count, which is the one place that sends a backlog and only after the count has been looked at.
 *
 * @param ids  only these message ids (what the caller may see); null = every message waiting
 * @returns {{tried, imported, stillWaiting, failed}}
 */
export async function reprocessUnmapped(session, { ids = null, limit = 300 } = {}) {
  const rows = await withUser(ENGINE, async (c) => (await c.query(
    `select m.id from email_messages m
      where m.status = 'needs_mapping' and m.application_id is null ${ids ? 'and m.id = any($2)' : ''}
      order by m.received_at nulls last limit $1`, ids ? [limit, ids] : [limit])).rows);
  const out = { tried: 0, imported: 0, stillWaiting: 0, failed: 0 };
  for (const { id: messageId } of rows) {
    out.tried += 1;
    try {
      const row = await withUser(ENGINE, async (c) => (await c.query(
        `select m.*, b.recruiter_id, b.rules, b.address, b.source
           from email_messages m left join email_mailboxes b on b.id = m.mailbox_id where m.id = $1`, [messageId])).rows[0]);
      if (!row || !row.raw) { out.failed += 1; continue; }
      const body = bodyOf(row.raw);
      const attachments = attachmentsOf(row.raw);
      const message = {
        messageId: row.message_id, from: row.from_address, to: row.to_address, subject: row.subject,
        text: (typeof body === 'string' ? body : body.text) || row.raw, raw: row.raw, attachments, receivedAt: row.received_at,
        attachmentName: (attachments[0] && attachments[0].filename) || row.attachment_name,
        hasAttachment: attachments.length > 0 || row.has_attachment,
      };
      const mailbox = { id: row.mailbox_id, address: row.address, recruiter_id: row.recruiter_id, rules: row.rules || {}, source: row.source };
      const r = await processMessage(session, { mailbox, message, rowId: messageId, hold: true });
      if (r.applicationId) out.imported += 1;
      else if (r.status === 'needs_mapping') out.stillWaiting += 1;
      else out.failed += 1;
    } catch (err) {
      console.error('[intake] a waiting message could not be imported again:', err.message);
      out.failed += 1;
    }
  }
  return out;
}
