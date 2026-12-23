/**
 * Client-ready resumes (0176).
 *
 * Recruiter / admin, for a candidate they are allowed to see:
 *   GET   /api/candidates/:id/client-resume   drafts, consent, what the profile is missing
 *   POST  /api/candidates/:id/client-resume   new draft from the stored profile
 *   POST  /api/candidates/:id/share-consent   record the candidate's yes / no
 *   GET   /api/client-resumes/:rid            draft, completeness, checks, history
 *   PATCH /api/client-resumes/:rid            edit the draft (never the profile)
 *   POST  /api/client-resumes/:rid/refresh    rebuild the draft from the profile
 *   POST  /api/client-resumes/:rid/approve    review and approve this revision
 *   GET   /api/client-resumes/:rid/preview    the page, watermarked until approved
 *   POST  /api/client-resumes/:rid/client-copy  approved + consent only; recorded
 *   POST  /api/client-resumes/:rid/share        approved + consent only; recorded. SENDS NOTHING.
 * Candidate, own record:
 *   GET / POST /api/me/resume-sharing
 *
 * The PDF is the browser's "Save as PDF" of the page returned here: no PDF library is installed or added.
 */
import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { withUser } from '../db.js';
import { requireAuth, requireRole } from '../auth.js';
import { wrap, badRequest, notFound, conflict, forbidden } from '../errors.js';
import {
  TEMPLATES, DEFAULT_HIDE, buildContent, hashOf, completeness, qualityChecks, changesFromProfile, renderHtml, fileName,
} from './client-resume-doc.js';

const line = (max = 300) => z.string().trim().max(max);
const many = (max = 80, len = 300) => z.array(line(len)).max(max).transform((v) => v.filter(Boolean));
const date = z.string().regex(/^(\d{4}-\d{2}-\d{2})?$/, 'Use a date as YYYY-MM-DD.');
const contentShape = z.object({
  name: line(200), headline: line(), summary: line(4000),
  totalExperienceYears: z.number().min(0).max(70).nullable(), experienceLabel: line(60), fresher: z.boolean(),
  contact: z.object({
    phone: line(40), email: line(200), address: line(500), pincode: line(12), linkedin: line(), github: line(), portfolio: line(),
  }).strict(),
  location: line(), preferredLocation: line(), noticePeriod: line(60), currentCtc: line(60),
  expectedCtc: z.number().min(0).max(100000).nullable(),
  technicalSkills: many(100, 80), skills: many(100, 80), tools: many(100, 80), softSkills: many(60, 80),
  experience: z.array(z.object({
    title: line(), company: line(), start: date, end: date, current: z.boolean(), location: line(), description: line(4000),
  }).strict()).max(40),
  earlierEmployers: many(40),
  education: z.array(z.object({
    qualification: line(), specialization: line(), institution: line(), year: line(20), score: line(40),
  }).strict()).max(20),
  educationNote: line(2000), certifications: many(), languages: many(30, 60),
  projects: many(40, 2000), internships: many(40, 2000), achievements: many(40, 2000),
}).strict();
const hideShape = z.object({ phone: z.boolean(), email: z.boolean(), salary: z.boolean(), address: z.boolean() }).strict();
const template = z.enum(TEMPLATES.map((t) => t.id));

const parse = (schema, body) => {
  const out = schema.safeParse(body || {});
  if (!out.success) {
    const i = out.error.issues[0];
    throw badRequest(`${i.path.join('.') || 'Request'}: ${i.message}`);
  }
  return out.data;
};

/** The candidate and their records, or null when this caller may not see them (row rules + the BDE limit). */
async function loadProfile(c, candidateId) {
  const ok = (await c.query(`select client_resume_can($1) as ok`, [candidateId])).rows[0].ok;
  if (!ok) return null;
  const row = (await c.query(`select * from candidates where id = $1`, [candidateId])).rows[0];
  if (!row) return null;
  const edu = (await c.query(`select qualification, specialization, institution, passing_year, score
    from candidate_education where candidate_id = $1 order by sort_order, id`, [candidateId])).rows;
  const exp = (await c.query(`select company, job_title, to_char(start_date,'YYYY-MM-DD') as start_date,
      to_char(end_date,'YYYY-MM-DD') as end_date, currently_working, location, responsibilities
    from candidate_experience where candidate_id = $1 order by sort_order, id`, [candidateId])).rows;
  return { row, content: buildContent(row, edu, exp) };
}

async function consentOf(c, candidateId) {
  const x = (await c.query(`select status, method, note, recorded_by_role, created_at from resume_share_consents
    where candidate_id = $1 order by id desc limit 1`, [candidateId])).rows[0];
  return x ? { status: x.status, method: x.method, note: x.note, by: x.recorded_by_role, at: x.created_at } : { status: 'none' };
}

/* The registration consent to process the resume, withdrawn, also stops sharing. */
async function processingWithdrawn(c, candidateId) {
  return (await c.query(`select status from candidate_consents where candidate_id = $1 and kind = 'resume_processing'
    order by created_at desc, id desc limit 1`, [candidateId])).rows[0]?.status === 'withdrawn';
}

async function actorName(c, session) {
  const table = session.role === 'recruiter' ? 'recruiters' : null;
  const r = table ? (await c.query(`select name from recruiters where user_id = $1`, [session.userId])).rows[0] : null;
  return r?.name || (await c.query(`select email from users where id = $1`, [session.userId])).rows[0]?.email || session.role;
}

async function record(c, session, resume, action, detail = {}) {
  await c.query(`insert into client_resume_events (resume_id, candidate_id, action, revision, actor_user_id, actor_role, actor_name, detail)
    values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
  [resume.id, resume.candidate_id, action, resume.revision, session.userId, session.role, await actorName(c, session), JSON.stringify(detail)]);
  await c.query(`select audit_write($1, 'candidate', $2, $3::jsonb)`,
    [`client_resume.${action}`, resume.candidate_id, JSON.stringify({ resumeId: resume.id, revision: resume.revision })]);
}

const summary = (r) => ({
  id: r.id, candidateId: r.candidate_id, clientName: r.client_name || '', template: r.template, hide: r.hide,
  revision: r.revision, status: r.status, approvedBy: r.approved_by_name || null, approvedAt: r.approved_at || null, updatedAt: r.updated_at,
});

async function load(c, rid) {
  const resume = (await c.query(`select * from client_resumes where id = $1`, [rid])).rows[0];
  const profile = resume && await loadProfile(c, resume.candidate_id);
  if (!profile) throw notFound('That resume could not be found.');
  return { resume, profile };
}

async function detail(c, rid) {
  const { resume, profile } = await load(c, rid);
  const checks = qualityChecks(resume.content, resume.hide, { profile: profile.content, resumeText: profile.row.resume_text || '' });
  const consent = await consentOf(c, resume.candidate_id);
  const events = (await c.query(`select action, revision, actor_name, actor_role, created_at, detail - 'content' as detail
    from client_resume_events where resume_id = $1 order by id`, [rid])).rows;
  const approved = resume.status === 'approved';
  return {
    resume: { ...summary(resume), content: resume.content },
    templates: TEMPLATES,
    completeness: completeness(resume.content),
    checks,
    changesFromProfile: changesFromProfile(resume.content, profile.content),
    profileChanged: hashOf(profile.content) !== resume.source_hash,
    consent,
    canApprove: !approved && !checks.some((x) => x.level === 'blocker'),
    canShare: approved && consent.status === 'granted' && !(await processingWithdrawn(c, resume.candidate_id)),
    events: events.map((e) => ({ action: e.action, revision: e.revision, by: e.actor_name, role: e.actor_role, at: e.created_at, detail: e.detail })),
  };
}

/** The gate every client copy goes through. */
async function clientReady(c, rid) {
  const { resume } = await load(c, rid);
  if (resume.status !== 'approved' || resume.approved_revision !== resume.revision) {
    throw conflict('RESUME_NOT_APPROVED', 'Review and approve this version before making a client copy.');
  }
  if ((await consentOf(c, resume.candidate_id)).status !== 'granted' || await processingWithdrawn(c, resume.candidate_id)) {
    throw conflict('CONSENT_REQUIRED', "Record the candidate's consent to share their resume first.");
  }
  return resume;
}

const document = (resume) => ({
  html: renderHtml(resume.content, { template: resume.template, hide: resume.hide }),
  fileName: fileName(resume.content, resume.revision),
});

export default function clientResumeRoutes() {
  const r = Router();
  const staff = [requireAuth(), requireRole('recruiter', 'admin')];
  const candidate = [requireAuth(), requireRole('candidate')];
  const run = (req, fn) => withUser(req.session, fn);

  r.get('/candidates/:id/client-resume', ...staff, wrap(async (req, res) => {
    res.json(await run(req, async (c) => {
      const p = await loadProfile(c, req.params.id);
      if (!p) throw notFound('That candidate could not be found.');
      const rows = (await c.query(`select * from client_resumes where candidate_id = $1 order by updated_at desc`, [req.params.id])).rows;
      return {
        candidate: { id: p.row.id, name: p.row.name, hasUploadedResume: !!p.row.resume_storage_path },
        templates: TEMPLATES, drafts: rows.map(summary), consent: await consentOf(c, req.params.id),
        profile: completeness(p.content),
      };
    }));
  }));

  r.post('/candidates/:id/client-resume', ...staff, wrap(async (req, res) => {
    const b = parse(z.object({ template: template.optional(), clientName: line(200).optional(), hide: hideShape.optional() }).strict(), req.body);
    res.status(201).json(await run(req, async (c) => {
      const p = await loadProfile(c, req.params.id);
      if (!p) throw notFound('That candidate could not be found.');
      const resume = (await c.query(`insert into client_resumes (id, candidate_id, client_name, template, hide, content, source_hash, created_by)
        values ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8) returning *`,
      [`cr_${randomUUID()}`, req.params.id, b.clientName || null, b.template || 'classic', JSON.stringify(b.hide || DEFAULT_HIDE),
        JSON.stringify(p.content), hashOf(p.content), req.session.userId])).rows[0];
      await record(c, req.session, resume, 'created');
      return detail(c, resume.id);
    }));
  }));

  r.post('/candidates/:id/share-consent', ...staff, wrap(async (req, res) => {
    const b = parse(z.object({
      status: z.enum(['granted', 'withdrawn']),
      method: z.enum(['phone', 'email', 'whatsapp', 'in_person', 'written']),
      note: line(500).min(5, 'Write when and how the candidate told you.'),
    }).strict(), req.body);
    res.json(await run(req, async (c) => {
      if (!(await loadProfile(c, req.params.id))) throw notFound('That candidate could not be found.');
      const last = await consentOf(c, req.params.id);
      /* A refusal the candidate made themselves is only undone by the candidate. */
      if (b.status === 'granted' && last.status === 'withdrawn' && last.by === 'candidate') {
        throw forbidden('The candidate withdrew consent from their own account. Only they can give it again.');
      }
      await c.query(`insert into resume_share_consents (candidate_id, status, method, note, recorded_by, recorded_by_role)
        values ($1,$2,$3,$4,$5,$6)`, [req.params.id, b.status, b.method, b.note, req.session.userId, req.session.role]);
      await c.query(`select audit_write($1, 'candidate', $2, $3::jsonb)`,
        [`resume_share_consent.${b.status}`, req.params.id, JSON.stringify({ method: b.method })]);
      return { consent: await consentOf(c, req.params.id) };
    }));
  }));

  r.get('/client-resumes/:rid', ...staff, wrap(async (req, res) => {
    res.json(await run(req, (c) => detail(c, req.params.rid)));
  }));

  r.patch('/client-resumes/:rid', ...staff, wrap(async (req, res) => {
    const b = parse(z.object({
      revision: z.number().int(), content: contentShape.optional(), template: template.optional(),
      hide: hideShape.optional(), clientName: line(200).optional(),
    }).strict(), req.body);
    res.json(await run(req, async (c) => {
      const { resume } = await load(c, req.params.rid);
      if (resume.revision !== b.revision) throw conflict('STALE_REVISION', 'Someone else changed this resume. Open it again.');
      const next = (await c.query(`update client_resumes set content = $2::jsonb, template = $3, hide = $4::jsonb, client_name = $5
        where id = $1 returning *`,
      [resume.id, JSON.stringify(b.content || resume.content), b.template || resume.template, JSON.stringify(b.hide || resume.hide),
        b.clientName === undefined ? resume.client_name : (b.clientName || null)])).rows[0];
      if (next.revision !== resume.revision) {
        await record(c, req.session, next, 'edited', {
          changed: ['content', 'template', 'hide', 'client_name'].filter((k) => hashOf(next[k]) !== hashOf(resume[k])),
          wasApproved: resume.status === 'approved',
        });
      }
      return detail(c, resume.id);
    }));
  }));

  r.post('/client-resumes/:rid/refresh', ...staff, wrap(async (req, res) => {
    res.json(await run(req, async (c) => {
      const { resume, profile } = await load(c, req.params.rid);
      const next = (await c.query(`update client_resumes set content = $2::jsonb, source_hash = $3 where id = $1 returning *`,
        [resume.id, JSON.stringify(profile.content), hashOf(profile.content)])).rows[0];
      await record(c, req.session, next, 'refreshed');
      return detail(c, resume.id);
    }));
  }));

  r.post('/client-resumes/:rid/approve', ...staff, wrap(async (req, res) => {
    const b = parse(z.object({ revision: z.number().int(), reviewed: z.literal(true) }).strict(), req.body);
    res.json(await run(req, async (c) => {
      const { resume, profile } = await load(c, req.params.rid);
      if (resume.revision !== b.revision) throw conflict('STALE_REVISION', 'This resume changed after you reviewed it. Review it again.');
      const checks = qualityChecks(resume.content, resume.hide, { profile: profile.content, resumeText: profile.row.resume_text || '' });
      const blockers = checks.filter((x) => x.level === 'blocker');
      if (blockers.length) throw conflict('RESUME_HAS_PROBLEMS', blockers.map((x) => x.message).join(' '));
      if (resume.status === 'approved') return detail(c, resume.id);
      const next = (await c.query(`update client_resumes set status = 'approved', approved_revision = revision, approved_by = $2,
          approved_by_name = $3, approved_at = now() where id = $1 and revision = $4 returning *`,
      [resume.id, req.session.userId, await actorName(c, req.session), b.revision])).rows[0];
      if (!next) throw conflict('STALE_REVISION', 'This resume changed after you reviewed it. Review it again.');
      /* Exactly what was approved is kept with the approval. */
      await record(c, req.session, next, 'approved', {
        content: next.content, template: next.template, hide: next.hide,
        warnings: checks.map((x) => x.code), changedFromProfile: changesFromProfile(next.content, profile.content).map((x) => x.key),
      });
      return detail(c, resume.id);
    }));
  }));

  r.get('/client-resumes/:rid/preview', ...staff, wrap(async (req, res) => {
    res.json(await run(req, async (c) => {
      const { resume } = await load(c, req.params.rid);
      return { html: renderHtml(resume.content, { template: resume.template, hide: resume.hide, draft: resume.status !== 'approved' }) };
    }));
  }));

  r.post('/client-resumes/:rid/client-copy', ...staff, wrap(async (req, res) => {
    res.json(await run(req, async (c) => {
      const resume = await clientReady(c, req.params.rid);
      await record(c, req.session, resume, 'downloaded');
      return document(resume);
    }));
  }));

  r.post('/client-resumes/:rid/share', ...staff, wrap(async (req, res) => {
    const b = parse(z.object({ clientName: line(200).min(2, 'Name the client.'), note: line(500).optional() }).strict(), req.body);
    res.json(await run(req, async (c) => {
      const resume = await clientReady(c, req.params.rid);
      if (resume.client_name && resume.client_name.toLowerCase() !== b.clientName.toLowerCase()) {
        throw conflict('CLIENT_MISMATCH', `This version was approved for ${resume.client_name}.`);
      }
      await record(c, req.session, resume, 'shared', { clientName: b.clientName, note: b.note || '' });
      return { ...document(resume), sent: false };
    }));
  }));

  r.get('/me/resume-sharing', ...candidate, wrap(async (req, res) => {
    res.json(await run(req, async (c) => ({ consent: await consentOf(c, req.session.profileId) })));
  }));

  r.post('/me/resume-sharing', ...candidate, wrap(async (req, res) => {
    const b = parse(z.object({ status: z.enum(['granted', 'withdrawn']) }).strict(), req.body);
    res.json(await run(req, async (c) => {
      await c.query(`insert into resume_share_consents (candidate_id, status, method, recorded_by, recorded_by_role)
        values ($1,$2,'self',$3,'candidate')`, [req.session.profileId, b.status, req.session.userId]);
      return { consent: await consentOf(c, req.session.profileId) };
    }));
  }));

  return r;
}
