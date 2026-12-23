/**
 * The client resume document: built from stored fields only, checked, and rendered. Pure functions.
 *
 * NOTHING IS WRITTEN FOR THE CANDIDATE. An empty field stays empty, its section is left out of the page and it
 * appears in the missing-information list. No sentence is composed from other fields.
 */
import { createHash } from 'node:crypto';

export const TEMPLATES = [
  { id: 'classic', name: 'Classic' },
  { id: 'modern', name: 'Modern' },
  { id: 'compact', name: 'Compact' },
];
export const DEFAULT_HIDE = { phone: true, email: true, salary: true, address: true };

const s = (v) => (v == null ? '' : String(v).trim());
const list = (v) => (Array.isArray(v) ? v : []).map(s).filter(Boolean);
const uniq = (v, seen = new Set()) => list(v).filter((x) => {
  const k = x.toLowerCase();
  if (seen.has(k)) return false;
  seen.add(k);
  return true;
});
const num = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
/* projects / internships / achievements are jsonb: strings or small objects. */
const lines = (v) => (Array.isArray(v) ? v : []).map((x) => (typeof x === 'string' ? s(x)
  : [x?.role, x?.title, x?.name, x?.company, x?.organisation, x?.duration, x?.description, x?.desc]
    .map(s).filter(Boolean).join(' - '))).filter(Boolean);

/** candidates row + candidate_education rows + candidate_experience rows (dates as YYYY-MM-DD text) -> content. */
export function buildContent(row, education = [], experience = []) {
  const jobs = experience.map((x) => ({
    title: s(x.job_title), company: s(x.company), start: s(x.start_date), end: s(x.end_date),
    current: !!x.currently_working, location: s(x.location), description: s(x.responsibilities),
  })).filter((x) => x.title || x.company);
  if (!jobs.length && s(row.current_company)) {
    jobs.push({ title: '', company: s(row.current_company), start: '', end: '', current: true, location: '', description: '' });
  }
  jobs.sort((a, b) => (b.current - a.current) || b.start.localeCompare(a.start));
  const employers = new Set(jobs.map((j) => j.company.toLowerCase()));
  const seen = new Set();
  return {
    name: s(row.name),
    headline: s(row.title),
    summary: s(row.summary),
    totalExperienceYears: num(row.exp_years),
    experienceLabel: s(row.exp),
    fresher: s(row.candidate_type).toLowerCase() === 'fresher',
    contact: {
      phone: s(row.phone), email: s(row.email), address: s(row.address), pincode: s(row.pincode),
      linkedin: s(row.linkedin), github: s(row.github), portfolio: s(row.portfolio),
    },
    location: s(row.location),
    preferredLocation: s(row.preferred_location),
    noticePeriod: s(row.notice_period),
    currentCtc: s(row.ctc),
    expectedCtc: num(row.expected_ctc),
    technicalSkills: uniq(row.technical_skills, seen),
    skills: uniq(row.skills, seen),
    tools: uniq(row.tools, seen),
    softSkills: uniq(row.soft_skills, seen),
    experience: jobs,
    earlierEmployers: uniq(row.previous_companies).filter((c) => !employers.has(c.toLowerCase())),
    education: education.map((e) => ({
      qualification: s(e.qualification), specialization: s(e.specialization), institution: s(e.institution),
      year: s(e.passing_year), score: s(e.score),
    })).filter((e) => e.qualification || e.institution),
    educationNote: s(row.education),
    certifications: uniq(row.certifications),
    languages: uniq(row.languages),
    projects: lines(row.projects),
    internships: lines(row.internships),
    achievements: lines(row.achievements),
  };
}

const stable = (v) => (Array.isArray(v) ? `[${v.map(stable).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`
    : JSON.stringify(v ?? null));
export const hashOf = (v) => createHash('sha256').update(stable(v)).digest('hex');

const allSkills = (c) => [...c.technicalSkills, ...c.skills, ...c.tools];

/** How complete the document is, and what is not there. Weights add to 100. */
export function completeness(c) {
  const exp = c.experience;
  const fresher = c.fresher && !exp.length;
  const items = [
    ['name', 'Full name', 5, !!c.name, 'required'],
    ['phone', 'Mobile number (on file)', 5, !!c.contact.phone, 'required'],
    ['email', 'Email address (on file)', 5, !!c.contact.email, 'required'],
    ['location', 'Location', 5, !!c.location, 'recommended'],
    ['headline', 'Designation / headline', 5, !!c.headline, 'recommended'],
    ['summary', 'Professional summary', 10, !!c.summary, 'recommended'],
    ['skills', 'At least three skills', 15, allSkills(c).length >= 3, 'required'],
    ['experience', 'Work experience', 15, fresher || exp.length > 0, 'required'],
    ['experienceDates', 'Start and end dates for every job', 5, fresher || (exp.length > 0 && exp.every((j) => j.start && (j.current || j.end))), 'recommended'],
    ['experienceDetail', 'Job title and responsibilities for every job', 10, fresher || (exp.length > 0 && exp.every((j) => j.title && j.description)), 'recommended'],
    ['totalExperience', 'Total years of experience', 5, fresher || c.totalExperienceYears != null || !!c.experienceLabel, 'recommended'],
    ['education', 'Education', 10, c.education.length > 0 || !!c.educationNote, 'required'],
    ['noticePeriod', 'Notice period', 3, !!c.noticePeriod, 'recommended'],
    ['languages', 'Languages', 2, c.languages.length > 0, 'recommended'],
  ];
  return {
    percent: items.reduce((n, [, , w, ok]) => n + (ok ? w : 0), 0),
    missing: items.filter(([, , , ok]) => !ok).map(([key, label, , , level]) => ({ key, label, level })),
  };
}

const EMAIL_RX = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE_RX = /(?:\+?\d[\s().-]{0,2}){9,}\d/;
const LINK_RX = /(linkedin\.com|github\.com|wa\.me\/|https?:\/\/)/i;
const SALARY_RX = /(\bctc\b|\bsalary\b|\blpa\b|₹|\brs\.?\s*\d|\binr\s*\d|\d\s*lakhs?\b)/i;
const FILLER_RX = /(lorem ipsum|\btbd\b|\bxxx+\b|\basdf|[[<{]\s*(your|add|insert|enter)\b[^\]>}]{0,40}[\]>}])/i;

/** Every piece of free text a client would read, with the section it is in. */
function freeText(c) {
  const out = [['Name', c.name], ['Headline', c.headline], ['Summary', c.summary], ['Education', c.educationNote], ['Location', c.location]];
  c.experience.forEach((j, i) => out.push([`Experience ${i + 1}`, [j.title, j.company, j.location, j.description].join('\n')]));
  c.education.forEach((e, i) => out.push([`Education ${i + 1}`, [e.qualification, e.specialization, e.institution, e.score].join('\n')]));
  for (const k of ['projects', 'internships', 'achievements', 'certifications', 'languages', 'technicalSkills', 'skills', 'tools', 'softSkills', 'earlierEmployers']) {
    out.push([k, c[k].join('\n')]);
  }
  return out.filter(([, t]) => t);
}

/**
 * level 'blocker' stops approval; 'warning' is for the reviewer to judge.
 * `profile` is the content built from the stored profile now; `resumeText` the uploaded resume's text, if any.
 */
export function qualityChecks(c, hide, { profile = null, resumeText = '' } = {}) {
  const out = [];
  const add = (level, code, message) => out.push({ level, code, message });
  if (!c.name) add('blocker', 'no_name', 'The name is empty.');
  if (!allSkills(c).length && !c.experience.length && !c.education.length && !c.educationNote) {
    add('blocker', 'nothing_to_show', 'There are no skills, experience or education. Collect these before making a client copy.');
  }
  const phoneDigits = c.contact.phone.replace(/\D/g, '').slice(-10);
  const address = c.contact.address.toLowerCase();
  for (const [where, text] of freeText(c)) {
    if (hide.email && (EMAIL_RX.test(text) || LINK_RX.test(text))) add('blocker', 'email_in_text', `${where} contains an email address or link, but contact details are hidden.`);
    const digits = text.replace(/\D/g, '');
    if (hide.phone && (PHONE_RX.test(text) || (phoneDigits.length === 10 && digits.includes(phoneDigits)))) add('blocker', 'phone_in_text', `${where} contains a phone number, but the phone is hidden.`);
    if (hide.salary && SALARY_RX.test(text)) add('blocker', 'salary_in_text', `${where} mentions salary, but salary is hidden.`);
    if (hide.address && ((address.length >= 8 && text.toLowerCase().includes(address)) || (c.contact.pincode.length >= 6 && text.includes(c.contact.pincode)))) {
      add('blocker', 'address_in_text', `${where} contains the home address or PIN code, but the address is hidden.`);
    }
    if (FILLER_RX.test(text)) add('blocker', 'placeholder', `${where} contains placeholder text.`);
  }
  const today = new Date().toISOString().slice(0, 10);
  c.experience.forEach((j, i) => {
    if (j.start && j.end && j.end < j.start) add('blocker', 'dates_reversed', `Experience ${i + 1} ends before it starts.`);
    if (j.start > today || j.end > today) add('warning', 'future_date', `Experience ${i + 1} has a date in the future.`);
    if (j.current && j.end) add('warning', 'current_with_end', `Experience ${i + 1} is marked current but has an end date.`);
  });
  const names = allSkills(c).map((x) => x.toLowerCase());
  if (new Set(names).size !== names.length) add('warning', 'duplicate_skill', 'A skill is listed more than once.');
  if (c.summary && c.summary.length < 60) add('warning', 'short_summary', 'The summary is very short.');
  if (c.summary.length > 1200) add('warning', 'long_summary', 'The summary is very long.');

  if (profile) {
    const known = `${allSkills(profile).concat(profile.softSkills).join('\n')}\n${resumeText}`.toLowerCase();
    const extra = allSkills(c).concat(c.softSkills).filter((x) => !known.includes(x.toLowerCase()));
    if (extra.length) add('warning', 'skill_not_on_record', `Not found in the profile or the uploaded resume - confirm with the candidate: ${extra.join(', ')}.`);
    const employers = `${profile.experience.map((j) => j.company).concat(profile.earlierEmployers).join('\n')}\n${resumeText}`.toLowerCase();
    const newEmployers = c.experience.map((j) => j.company).concat(c.earlierEmployers).filter((x) => x && !employers.includes(x.toLowerCase()));
    if (newEmployers.length) add('warning', 'employer_not_on_record', `Employer not found in the profile or the uploaded resume: ${newEmployers.join(', ')}.`);
  }
  return out;
}

const LABELS = {
  name: 'Name', headline: 'Headline', summary: 'Summary', totalExperienceYears: 'Total experience', experienceLabel: 'Experience label',
  fresher: 'Fresher', contact: 'Contact details', location: 'Location', preferredLocation: 'Preferred location', noticePeriod: 'Notice period',
  currentCtc: 'Current CTC', expectedCtc: 'Expected CTC', technicalSkills: 'Technical skills', skills: 'Skills', tools: 'Tools',
  softSkills: 'Soft skills', experience: 'Experience', earlierEmployers: 'Earlier employers', education: 'Education',
  educationNote: 'Education note', certifications: 'Certifications', languages: 'Languages', projects: 'Projects',
  internships: 'Internships', achievements: 'Achievements',
};
/** Sections of the draft that differ from the stored profile: what the reviewer is signing for. */
export const changesFromProfile = (c, profile) => Object.keys(LABELS)
  .filter((k) => stable(c[k]) !== stable(profile[k])).map((k) => ({ key: k, label: LABELS[k] }));

/* ---------------------------------------------------------------- *
 * rendering
 * ---------------------------------------------------------------- */
const h = (v) => s(v).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
const month = (d) => (/^\d{4}-\d{2}/.test(d) ? `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}` : d);
const period = (j) => {
  const to = j.current ? 'Present' : month(j.end);
  return j.start ? `${month(j.start)}${to ? ` - ${to}` : ''}` : (j.current ? 'Current' : to);
};

/** What the client sees: hidden fields are removed from the data, not styled away. */
export function redact(c, hide) {
  const out = JSON.parse(JSON.stringify(c));
  if (hide.phone) out.contact.phone = '';
  if (hide.email) out.contact.email = '';
  if (hide.phone || hide.email) { out.contact.linkedin = ''; out.contact.github = ''; out.contact.portfolio = ''; }
  if (hide.address) { out.contact.address = ''; out.contact.pincode = ''; }
  if (hide.salary) { out.currentCtc = ''; out.expectedCtc = null; }
  return out;
}

const CSS = {
  classic: 'body{font-family:Georgia,"Times New Roman",serif}header{text-align:center;border-bottom:2px solid #222;padding-bottom:10px}h2{border-bottom:1px solid #999}',
  modern: 'body{font-family:Arial,Helvetica,sans-serif}header{background:#14375e;color:#fff;padding:18px 20px;border-radius:4px}h2{color:#14375e;border-bottom:2px solid #14375e}',
  compact: 'body{font-family:Arial,Helvetica,sans-serif;font-size:11.5px}header{border-left:6px solid #0f7a5a;padding-left:12px}h2{color:#0f7a5a;margin:10px 0 4px}',
};

export function renderHtml(content, { template = 'classic', hide = DEFAULT_HIDE, draft = false } = {}) {
  const c = redact(content, hide);
  const k = c.contact;
  const section = (title, body) => (body ? `<section><h2>${title}</h2>${body}</section>` : '');
  const bullets = (v) => (v.length ? `<ul>${v.map((x) => `<li>${h(x)}</li>`).join('')}</ul>` : '');
  const joined = (label, v) => (v.length ? `<p><b>${label}:</b> ${v.map(h).join(', ')}</p>` : '');
  const contact = [c.location, k.phone, k.email, [k.address, k.pincode].filter(Boolean).join(' - '), k.linkedin, k.github, k.portfolio].filter(Boolean);
  const facts = [
    c.totalExperienceYears != null ? ['Total experience', `${c.totalExperienceYears} year${c.totalExperienceYears === 1 ? '' : 's'}`] : ['Experience', c.experienceLabel],
    ['Notice period', c.noticePeriod], ['Preferred location', c.preferredLocation],
    ['Current CTC', c.currentCtc], ['Expected CTC', c.expectedCtc != null ? `${c.expectedCtc} LPA` : ''],
  ].filter(([, v]) => v);
  const jobs = c.experience.map((j) => `<div class="item"><div class="row"><b>${h([j.title, j.company].filter(Boolean).join(', '))}</b><span>${h(period(j))}</span></div>${
    j.location ? `<div class="sub">${h(j.location)}</div>` : ''}${j.description ? `<p class="pre">${h(j.description)}</p>` : ''}</div>`).join('')
    + (c.earlierEmployers.length ? joined('Earlier employers', c.earlierEmployers) : '');
  const edu = c.education.length
    ? c.education.map((e) => `<div class="item"><div class="row"><b>${h([e.qualification, e.specialization].filter(Boolean).join(', '))}</b><span>${h(e.year)}</span></div><div class="sub">${h([e.institution, e.score].filter(Boolean).join(' - '))}</div></div>`).join('')
    : (c.educationNote ? `<p class="pre">${h(c.educationNote)}</p>` : '');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${h(c.name)} - Resume</title><style>
@page{size:A4;margin:14mm}
body{margin:0;padding:18px;color:#1c2430;font-size:13px;line-height:1.45;-webkit-print-color-adjust:exact;print-color-adjust:exact}
h1{margin:0;font-size:24px}h2{font-size:13px;text-transform:uppercase;letter-spacing:.06em;margin:16px 0 8px;padding-bottom:3px}
p{margin:4px 0}ul{margin:4px 0;padding-left:18px}.item{margin-bottom:8px;break-inside:avoid}
.row{display:flex;justify-content:space-between;gap:12px}.row span{white-space:nowrap}.sub{color:#5a6675}.pre{white-space:pre-line}
.mark{position:fixed;top:40%;left:0;right:0;text-align:center;font:800 46px Arial;color:rgba(200,30,30,.16);transform:rotate(-24deg);pointer-events:none}
@media print{body{padding:0}}
${CSS[template] || CSS.classic}
</style></head><body class="tpl-${h(template)}">${draft ? '<div class="mark">DRAFT - NOT APPROVED</div>' : ''}
<header><h1>${h(c.name)}</h1>${c.headline ? `<div>${h(c.headline)}</div>` : ''}${contact.length ? `<div>${contact.map(h).join(' &nbsp;|&nbsp; ')}</div>` : ''}</header>
${facts.length ? `<p>${facts.map(([a, b]) => `<b>${a}:</b> ${h(b)}`).join(' &nbsp;&middot;&nbsp; ')}</p>` : ''}
${section('Professional summary', c.summary ? `<p class="pre">${h(c.summary)}</p>` : '')}
${section('Skills', joined('Technical', c.technicalSkills) + joined(c.technicalSkills.length ? 'Other' : 'Key skills', c.skills) + joined('Tools', c.tools) + joined('Soft skills', c.softSkills))}
${section('Experience', jobs)}
${section('Education', edu)}
${section('Certifications', bullets(c.certifications))}
${section('Projects', bullets(c.projects))}
${section('Internships and training', bullets(c.internships))}
${section('Achievements', bullets(c.achievements))}
${section('Languages', c.languages.length ? `<p>${c.languages.map(h).join(', ')}</p>` : '')}
</body></html>`;
}

export const fileName = (c, revision) => `${(c.name || 'candidate').replace(/[^\p{L}\p{M}\p{N}]+/gu, '_').replace(/^_|_$/g, '') || 'candidate'}_Resume_v${revision}.pdf`;
