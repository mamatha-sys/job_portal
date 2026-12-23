/*
 * The Talent Pool's search box.
 *
 *   staff nurse ICU      every word, anywhere in the profile or the resume
 *   "staff nurse"        the phrase as written
 *   nurse -fresher       without that word
 *   react OR angular     either one
 *
 * A word of three letters or fewer ("C", "HR", "ICU") is matched as a whole word, so "HR" does not find "Christopher".
 * Only the values go into SQL parameters; the column names here are fixed.
 */
const MAX_TERMS = 8;

export function parseKeywords(input) {
  const groups = [], exclude = [];
  let either = false;
  const rx = /(-)?"([^"]*)"|(\S+)/g;
  let m;
  while ((m = rx.exec(String(input || '').slice(0, 200)))) {
    let negate = !!m[1];
    let term = m[2];
    if (term === undefined) {
      term = m[3];
      if (term === 'OR' || term === '|') { either = groups.length > 0; continue; }
      if (term === 'AND') continue;
      if (term.length > 1 && term.startsWith('-')) { negate = true; term = term.slice(1); }
      term = term.replace(/^[,;]+|[,;]+$/g, '');
    }
    term = term.trim();
    if (!term || term === '-') continue;
    if (negate) exclude.push(term);
    else if (either) groups[groups.length - 1].push(term);
    else groups.push([term]);
    either = false;
  }
  return { groups: groups.slice(0, MAX_TERMS), exclude: exclude.slice(0, MAX_TERMS) };
}

const reEscape = (t) => t.replace(/[.^$*+?()[\]{}|\\-]/g, '\\$&');
const likeEscape = (t) => t.replace(/[\\%_]/g, '\\$&');
const wholeWord = (t) => t.length <= 3;

const SKILLS = "array_to_string(coalesce(candidates.skills, '{}'::text[]) || coalesce(candidates.technical_skills, '{}'::text[]), ' | ')";
/* what a match is worth more in: the role and the skills, then the person and where they are, then the rest of the profile */
const HEADLINE = ['candidates.title', 'candidates.preferred_role', SKILLS];
const PERSON = ['candidates.name', 'candidates.current_company', 'candidates.location', 'candidates.preferred_location',
  "array_to_string(coalesce(candidates.previous_companies, '{}'::text[]), ' | ')"];
const PROFILE = ['candidates.education', 'candidates.summary', 'candidates.email', 'candidates.alt_email'];

/**
 * Adds one term's parameter and returns { match, score } SQL for it.
 * deep = also the resume's text and every education row (staff only).
 */
function termSql(term, params, deep) {
  const word = wholeWord(term);
  params.push(word ? `(^|[^[:alnum:]])${reEscape(term)}($|[^[:alnum:]])` : `%${likeEscape(term)}%`);
  const i = params.length;
  const op = word ? '~*' : 'ilike';
  const any = (cols) => cols.map((c) => `coalesce(${c}, '') ${op} $${i}`).join(' or ');
  const match = [any(HEADLINE), any(PERSON), any(PROFILE)];
  if (deep) {
    /* collate "C": folding the case of a whole resume under the database's own locale costs more than twice as much */
    match.push(`coalesce(candidates.resume_text, '') collate "C" ${op} $${i}`,
      /* asked once for the whole search, not once per candidate */
      `candidates.id in (select ce.candidate_id from candidate_education ce
                where ce.institution ${op} $${i} or ce.qualification ${op} $${i} or ce.specialization ${op} $${i})`,
      /* the job they applied for, by its title */
      `candidates.id in (select a.candidate_id from applications a join jobs j on j.id = a.job_id where j.title ${op} $${i})`);
  }
  return {
    match: `(${match.join(' or ')})`,
    score: `case when ${any(HEADLINE)} then 3 when ${any(PERSON)} then 2 when ${any(PROFILE)} then 1 else 0 end`,
  };
}

/** WHERE fragments for the box, and the best-match expression to order by (null when there is nothing to rank). */
export function keywordSql(parsed, params, { deep }) {
  const where = [], scores = [];
  for (const group of parsed.groups) {
    const alts = group.map((t) => termSql(t, params, deep));
    where.push(`(${alts.map((a) => a.match).join(' or ')})`);
    scores.push(alts.length > 1 ? `greatest(${alts.map((a) => a.score).join(', ')})` : alts[0].score);
  }
  for (const t of parsed.exclude) where.push(`not ${termSql(t, params, deep).match}`);
  return { where, score: scores.length ? scores.join(' + ') : null, parts: scores };
}

/** The line of the resume that shows why a row came up, for a word the rest of the row does not show. */
export function resumeSnippet(row, parsed) {
  const text = String(row.resume_text || '').replace(/\s+/g, ' ');
  if (!text) return '';
  const shown = [row.name, row.title, row.current_company, row.location, ...(row.skills || [])].join(' ').toLowerCase();
  for (const term of parsed.groups.flat()) {
    if (shown.includes(term.toLowerCase())) continue;
    const at = text.search(new RegExp(wholeWord(term) ? `(?<![A-Za-z0-9])${reEscape(term)}(?![A-Za-z0-9])` : reEscape(term), 'i'));
    if (at < 0) continue;
    const from = Math.max(0, at - 60), to = Math.min(text.length, at + term.length + 80);
    return `${from > 0 ? '…' : ''}${text.slice(from, to).trim()}${to < text.length ? '…' : ''}`;
  }
  return '';
}

/*
 * The match score shown on Find Candidates: each word (or OR group) is worth full marks when it is in the job title or the
 * skills, less when it is only in the name / company / location, less again in the rest of the profile, and least when only
 * the resume, education or applied job has it. The score is the average; the reasons say the same thing in words.
 */
const WORTH = { 3: [100, 'job title or skills'], 2: [70, 'name, company or location'], 1: [50, 'profile'], 0: [40, 'resume, education or applied job'] };

export function explainMatch(parsed, parts) {
  if (!parsed.groups.length) return { pct: null, why: [] };
  let sum = 0;
  const why = parsed.groups.map((group, i) => {
    const [pct, where] = WORTH[Number(parts[i]) || 0];
    sum += pct;
    return `${group.join(' or ')}: in ${where}`;
  });
  return { pct: Math.round(sum / parsed.groups.length), why };
}
