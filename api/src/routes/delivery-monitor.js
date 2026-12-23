/**
 * Email and SMS delivery (0175).
 *
 *   GET  /api/admin/delivery-monitor?from=&to=&type=            Admin: counts, failures, reasons
 *   POST /api/delivery-reports/sms/:provider?key=<secret>       msg91 | fast2sms | twilio | generic
 *   POST /api/delivery-reports/email/resend                     signed by the provider (svix headers)
 *
 * The report addresses take no session: the secret (DELIVERY_REPORT_SECRET) or the signature (RESEND_WEBHOOK_SECRET)
 * is the authority, and with neither set they refuse everything.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { wrap, badRequest } from '../errors.js';
import { requireAuth, requireRole } from '../auth.js';
import { applyReport, monitorReport } from '../notify/ledger.js';

const same = (a, b) => {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
};

const DELIVERED = ['delivered', 'delivrd'];
const FAILED = ['failed', 'undelivered', 'undeliv', 'rejected', 'rejectd', 'expired', 'blocked'];
const word = (w) => {
  const s = String(w || '').toLowerCase().replace(/[^a-z]/g, '');
  return DELIVERED.includes(s) ? 'delivered' : FAILED.includes(s) ? 'failed' : null;
};
const MSG91_FAILED = ['2', '9', '16', '17', '20', '25'];

/** One provider report item -> { ref, state, reason, at }. state null = not final. */
export function readSmsReport(provider, it) {
  if (provider === 'msg91') {
    const ev = String(it.event || it.eventName || '').toLowerCase();
    const code = String(it.status ?? '');
    const state = /deliver/.test(ev) && !/undeliver/.test(ev) ? 'delivered'
      : /undeliver|fail|reject|block|ndnc/.test(ev) ? 'failed'
      : code === '1' ? 'delivered' : MSG91_FAILED.includes(code) ? 'failed' : null;
    return { ref: it.requestId || it.request_id, state, reason: it.failureReason, at: it.deliveryTime };
  }
  if (provider === 'fast2sms') {
    return { ref: it.request_id, state: word(it.status), reason: it.failure_reason || it.description, at: it.delivery_timestamp };
  }
  if (provider === 'twilio') {
    return { ref: it.MessageSid || it.SmsSid, state: word(it.MessageStatus || it.SmsStatus),
      reason: it.ErrorCode ? `Twilio error ${it.ErrorCode}` : null };
  }
  return { ref: it.messageId || it.message_id || it.msgid || it.id, state: word(it.status || it.dlrstatus),
    reason: it.reason || it.errordesc || it.error, at: it.deliveredAt || it.delvtime };
}

export function svixOk(headers, raw, secret, now = Date.now()) {
  const id = headers['svix-id'];
  const ts = headers['svix-timestamp'];
  if (!secret || !id || !ts || !raw || Math.abs(now / 1000 - Number(ts)) > 300 || Number.isNaN(Number(ts))) return false;
  const want = createHmac('sha256', Buffer.from(String(secret).replace(/^whsec_/, ''), 'base64'))
    .update(`${id}.${ts}.${raw}`).digest('base64');
  return String(headers['svix-signature'] || '').split(' ').some((s) => same(s.split(',')[1], want));
}

export function deliveryReportPublicRoutes() {
  const r = Router();

  r.post('/delivery-reports/sms/:provider', wrap(async (req, res) => {
    const provider = String(req.params.provider).toLowerCase();
    if (!['msg91', 'fast2sms', 'twilio', 'generic'].includes(provider)) return res.status(404).json({ error: 'Unknown provider' });
    if (!same(req.query.key, process.env.DELIVERY_REPORT_SECRET)) return res.status(403).json({ error: 'Bad key' });
    const items = (Array.isArray(req.body) ? req.body : [req.body]).filter((x) => x && typeof x === 'object').slice(0, 200);
    let matched = 0;
    for (const it of items) {
      const out = await applyReport({ channel: 'sms', ...readSmsReport(provider, it), source: provider });
      matched += out.matched;
    }
    res.json({ ok: true, matched });
  }));

  r.post('/delivery-reports/email/resend', wrap(async (req, res) => {
    if (!svixOk(req.headers, req.rawBody && req.rawBody.toString('utf8'), process.env.RESEND_WEBHOOK_SECRET)) {
      return res.status(403).json({ error: 'Bad signature' });
    }
    const type = String((req.body && req.body.type) || '');
    const data = (req.body && req.body.data) || {};
    const state = type === 'email.delivered' ? 'delivered' : ['email.bounced', 'email.failed'].includes(type) ? 'failed' : null;
    const out = await applyReport({ channel: 'email', ref: data.email_id, state, at: req.body && req.body.created_at,
      reason: (data.bounce && data.bounce.message) || (data.failed && data.failed.reason) || (state === 'failed' ? type : null), source: 'resend' });
    res.json({ ok: true, matched: out.matched });
  }));

  return r;
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional();

export default function deliveryMonitorRoutes() {
  const r = Router();
  r.get('/admin/delivery-monitor', requireAuth(), requireRole('admin'), wrap(async (req, res) => {
    const p = z.object({ from: day.or(z.literal('')), to: day.or(z.literal('')), type: z.string().max(60).optional() }).safeParse(req.query);
    if (!p.success) throw badRequest('Choose a valid date.');
    res.json(await monitorReport(req.session, { from: p.data.from || null, to: p.data.to || null, type: p.data.type || null }));
  }));
  return r;
}
