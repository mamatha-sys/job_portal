/*
 * TeamLink - client-ready resumes (api/src/routes/client-resume.js).
 *
 * Recruiter / admin, on a candidate's profile: "Client resume" opens consent, the draft editor, the completeness and
 * quality lists, a preview, approval, and the PDF (the browser's Print -> Save as PDF) of the approved version.
 * Candidate, on Resume / Profile: allow or stop sharing their resume with clients.
 * Nothing here sends anything to anybody.
 */
(function () {
  'use strict';
  if (window.TLClientResume) return;

  var api = function () { return window.TL && TL.api; };
  var role = function () { return window.STATE && STATE.session ? STATE.session.role : null; };
  var h = function (v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (m) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m];
    });
  };
  var say = function (m) { if (typeof window.toast === 'function') toast(m, '📄'); };
  var S = null;   /* the open window: { cid, list, d, dirty, busy, err } */

  var css = '.tlcr-ov{position:fixed;inset:0;z-index:9500;background:rgba(12,22,38,.55);display:flex;align-items:flex-start;justify-content:center;padding:18px;overflow:auto}'
    + '.tlcr-box{background:#fff;color:#16202c;border-radius:14px;width:100%;max-width:1180px;padding:18px;font-size:13px}'
    + '.tlcr-cols{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:18px}@media(max-width:900px){.tlcr-cols{grid-template-columns:1fr}}'
    + '.tlcr-box h3{margin:0 0 8px}.tlcr-box h4{margin:14px 0 6px;font-size:13px}'
    + '.tlcr-box label{display:block;font-size:11.5px;font-weight:700;color:#5a6675;margin-top:8px}'
    + '.tlcr-box input[type=text],.tlcr-box input[type=date],.tlcr-box input[type=number],.tlcr-box textarea,.tlcr-box select{width:100%;box-sizing:border-box;border:1px solid #d5dde8;border-radius:8px;padding:7px 9px;font:inherit;margin-top:3px}'
    + '.tlcr-box textarea{min-height:64px;resize:vertical}.tlcr-two{display:grid;grid-template-columns:1fr 1fr;gap:0 10px}'
    + '.tlcr-item{border:1px solid #e6ebf2;border-radius:10px;padding:8px 10px;margin-top:8px}'
    + '.tlcr-bar{height:8px;background:#eef1f5;border-radius:6px;overflow:hidden}.tlcr-bar i{display:block;height:100%;background:#1d6ff2}'
    + '.tlcr-msg{border-radius:10px;padding:8px 11px;margin:6px 0}.tlcr-msg.blocker{background:#fdecee;color:#8f1f20}.tlcr-msg.warning{background:#fff4e5;color:#8a4b06}.tlcr-msg.good{background:#e8f6ee;color:#0f5f37}'
    + '.tlcr-acts{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;align-items:center}'
    + '.tlcr-box iframe{width:100%;height:72vh;border:1px solid #d5dde8;border-radius:10px;background:#fff}';
  function addCss() {
    if (document.getElementById('tlcrCss')) return;
    var st = document.createElement('style'); st.id = 'tlcrCss'; st.textContent = css; document.head.appendChild(st);
  }

  function fail(e) {
    var m = (e && (e.message || (e.error && e.error.message))) || 'That did not work. Please try again.';
    if (S) { S.err = m; S.busy = false; paint(); } else say(m);
  }
  function call(p, then) {
    if (S.busy) return;
    S.busy = true; S.err = '';
    p.then(function (out) { if (!S) return; S.busy = false; then(out); }).catch(fail);
  }

  function open(cid) {
    addCss(); close();
    S = { cid: cid, list: null, d: null, dirty: false, busy: false, err: '', preview: '' };
    var ov = document.createElement('div'); ov.className = 'tlcr-ov'; ov.id = 'tlcrOv';
    ov.addEventListener('click', onClick);
    ov.addEventListener('input', onInput);
    ov.addEventListener('change', onInput);
    document.body.appendChild(ov);
    paint();
    loadList(true);
  }
  function close() { var o = document.getElementById('tlcrOv'); if (o) o.remove(); S = null; }
  function loadList(openLatest) {
    call(api().get('/candidates/' + encodeURIComponent(S.cid) + '/client-resume'), function (out) {
      S.list = out;
      if (openLatest && out.drafts.length) openDraft(out.drafts[0].id); else paint();
    });
  }
  function openDraft(id) { call(api().get('/client-resumes/' + encodeURIComponent(id)), show); }
  function show(d) {
    S.d = d; S.dirty = false; S.preview = '';
    if (S.list) S.list.consent = d.consent;
    paint();
    api().get('/client-resumes/' + encodeURIComponent(d.resume.id) + '/preview').then(function (out) {
      if (!S || S.d !== d) return;
      S.preview = out.html;
      var f = document.getElementById('tlcrFrame'); if (f) f.srcdoc = out.html;
    }).catch(fail);
  }

  /* ---- drawing --------------------------------------------------------- */
  function field(label, key, value, type) {
    return '<label>' + label + (type === 'area'
      ? '<textarea data-k="' + key + '">' + h(value) + '</textarea>'
      : '<input type="' + (type || 'text') + '" data-k="' + key + '" value="' + h(value) + '">') + '</label>';
  }
  var LISTS = [['technicalSkills', 'Technical skills'], ['skills', 'Other skills'], ['tools', 'Tools'], ['softSkills', 'Soft skills'],
    ['earlierEmployers', 'Earlier employers'], ['certifications', 'Certifications'], ['languages', 'Languages'],
    ['projects', 'Projects'], ['internships', 'Internships and training'], ['achievements', 'Achievements']];

  function consentHtml() {
    var c = (S.d && S.d.consent) || (S.list && S.list.consent) || { status: 'none' };
    var state = c.status === 'granted' ? '<div class="tlcr-msg good">Candidate agreed to sharing (' + h(c.method === 'self' ? 'from their own account' : c.method.replace('_', ' ')) + ', ' + h(String(c.at).slice(0, 10)) + ').</div>'
      : '<div class="tlcr-msg warning">' + (c.status === 'withdrawn' ? 'Consent was withdrawn.' : 'No consent recorded.') + ' A client copy cannot be made.</div>';
    return state + '<details><summary>Record the candidate’s answer</summary><div class="tlcr-two">'
      + '<label>Answer<select id="tlcrCs"><option value="granted">Agrees</option><option value="withdrawn">Does not agree / withdraws</option></select></label>'
      + '<label>How you were told<select id="tlcrCm"><option value="phone">Phone</option><option value="email">Email</option><option value="whatsapp">WhatsApp</option><option value="in_person">In person</option><option value="written">Written</option></select></label></div>'
      + '<label>Note (when, what was said)<input type="text" id="tlcrCn" maxlength="500"></label>'
      + '<div class="tlcr-acts"><button class="btn btn-ghost btn-sm" data-act="consent">Save answer</button></div></details>';
  }

  function missingHtml(c) {
    return '<h4>Completeness: ' + c.percent + '%</h4><div class="tlcr-bar"><i style="width:' + c.percent + '%"></i></div>'
      + (c.missing.length ? '<p><b>Missing:</b> ' + c.missing.map(function (m) { return h(m.label) + (m.level === 'required' ? ' *' : ''); }).join(', ') + '</p>' : '<p>Nothing is missing.</p>');
  }

  function editor() {
    var d = S.d, r = d.resume, c = r.content;
    var out = missingHtml(d.completeness)
      + d.checks.map(function (x) { return '<div class="tlcr-msg ' + x.level + '">' + h(x.message) + '</div>'; }).join('')
      + (d.changesFromProfile.length ? '<div class="tlcr-msg warning">Differs from the stored profile: ' + d.changesFromProfile.map(function (x) { return h(x.label); }).join(', ') + '</div>' : '')
      + (d.profileChanged ? '<div class="tlcr-msg warning">The profile has changed since this draft was built. <button class="btn btn-ghost btn-sm" data-act="refresh">Rebuild from profile</button> (your edits are replaced)</div>' : '')
      + '<h4>Layout and privacy</h4><div class="tlcr-two"><label>Template<select data-top="template">' + d.templates.map(function (t) { return '<option value="' + t.id + '"' + (t.id === r.template ? ' selected' : '') + '>' + h(t.name) + '</option>'; }).join('') + '</select></label>'
      + '<label>Client (optional)<input type="text" data-top="clientName" value="' + h(r.clientName) + '"></label></div>'
      + '<div class="tlcr-acts">' + [['phone', 'phone'], ['email', 'email'], ['salary', 'salary'], ['address', 'home address']].map(function (x) {
        return '<span><input type="checkbox" data-hide="' + x[0] + '"' + (r.hide[x[0]] ? ' checked' : '') + '> Hide ' + x[1] + '</span>';
      }).join('') + '</div>'
      + '<h4>Draft (the candidate’s profile is not changed)</h4>'
      + '<div class="tlcr-two">' + field('Name', 'name', c.name) + field('Headline', 'headline', c.headline)
      + field('Location', 'location', c.location) + field('Preferred location', 'preferredLocation', c.preferredLocation)
      + field('Total experience (years)', 'totalExperienceYears', c.totalExperienceYears == null ? '' : c.totalExperienceYears, 'number') + field('Notice period', 'noticePeriod', c.noticePeriod)
      + field('Phone', 'contact.phone', c.contact.phone) + field('Email', 'contact.email', c.contact.email)
      + field('Home address', 'contact.address', c.contact.address) + field('PIN code', 'contact.pincode', c.contact.pincode)
      + field('Current CTC', 'currentCtc', c.currentCtc) + field('Expected CTC (LPA)', 'expectedCtc', c.expectedCtc == null ? '' : c.expectedCtc, 'number') + '</div>'
      + field('Professional summary', 'summary', c.summary, 'area')
      + LISTS.map(function (x) { return field(x[1] + ' (one per line)', x[0], c[x[0]].join('\n'), 'area'); }).join('')
      + '<h4>Experience</h4>' + c.experience.map(function (j, i) {
        var k = 'experience.' + i + '.';
        return '<div class="tlcr-item"><div class="tlcr-two">' + field('Job title', k + 'title', j.title) + field('Company', k + 'company', j.company)
          + field('Start', k + 'start', j.start, 'date') + field('End', k + 'end', j.end, 'date') + field('Location', k + 'location', j.location)
          + '<label>Current job<br><input type="checkbox" data-k="' + k + 'current"' + (j.current ? ' checked' : '') + '></label></div>'
          + field('Responsibilities', k + 'description', j.description, 'area') + '<button class="btn btn-ghost btn-sm" data-act="del" data-list="experience" data-i="' + i + '">Remove</button></div>';
      }).join('') + '<div class="tlcr-acts"><button class="btn btn-ghost btn-sm" data-act="add" data-list="experience">+ Add job</button></div>'
      + '<h4>Education</h4>' + c.education.map(function (e, i) {
        var k = 'education.' + i + '.';
        return '<div class="tlcr-item"><div class="tlcr-two">' + field('Qualification', k + 'qualification', e.qualification) + field('Specialisation', k + 'specialization', e.specialization)
          + field('Institution', k + 'institution', e.institution) + field('Year', k + 'year', e.year) + field('Score', k + 'score', e.score) + '</div>'
          + '<button class="btn btn-ghost btn-sm" data-act="del" data-list="education" data-i="' + i + '">Remove</button></div>';
      }).join('') + '<div class="tlcr-acts"><button class="btn btn-ghost btn-sm" data-act="add" data-list="education">+ Add education</button></div>'
      + field('Education (free text, used when no rows above)', 'educationNote', c.educationNote, 'area');
    return out;
  }

  function side() {
    var d = S.d, r = d.resume, ok = r.status === 'approved';
    return '<div class="tlcr-msg ' + (ok ? 'good' : 'warning') + '">' + (ok ? 'Version ' + r.revision + ' approved by ' + h(r.approvedBy) + ' on ' + h(String(r.approvedAt).slice(0, 10)) + '.' : 'Version ' + r.revision + ' is a draft.') + '</div>'
      + consentHtml()
      + '<h4>Preview (what the client sees)</h4><iframe id="tlcrFrame" title="Resume preview" sandbox="allow-same-origin allow-modals"></iframe>'
      + (!ok ? '<div class="tlcr-acts"><span><input type="checkbox" id="tlcrRead"> I have reviewed this version</span><button class="btn btn-primary btn-sm" data-act="approve"' + (d.canApprove ? '' : ' disabled') + '>Approve</button></div>' : '')
      + '<div class="tlcr-acts"><button class="btn btn-primary btn-sm" data-act="pdf"' + (d.canShare && !S.dirty ? '' : ' disabled') + '>Download PDF (client copy)</button></div>'
      + '<div class="tlcr-acts"><input type="text" id="tlcrClient" placeholder="Client name" style="max-width:220px" value="' + h(r.clientName) + '"><button class="btn btn-ghost btn-sm" data-act="share"' + (d.canShare && !S.dirty ? '' : ' disabled') + '>Record as shared</button></div>'
      + '<div style="font-size:11.5px;color:#8a94a6">“Record as shared” keeps who was given this resume. Nothing is sent from here.</div>'
      + '<h4>History</h4>' + d.events.slice().reverse().map(function (e) {
        return '<div>' + h(String(e.at).slice(0, 16).replace('T', ' ')) + ' · ' + h(e.action) + ' v' + e.revision + ' · ' + h(e.by) + (e.detail && e.detail.clientName ? ' → ' + h(e.detail.clientName) : '') + '</div>';
      }).join('');
  }

  function paint() {
    var ov = document.getElementById('tlcrOv'); if (!ov || !S) return;
    var keep = ov.scrollTop, l = S.list, d = S.d;
    var head = '<div class="tlcr-acts" style="justify-content:space-between;margin:0"><h3>Client resume' + (l ? ' · ' + h(l.candidate.name) : '') + '</h3><button class="btn btn-ghost btn-sm" data-act="close">Close</button></div>'
      + (S.err ? '<div class="tlcr-msg blocker">' + h(S.err) + '</div>' : '');
    var body = '';
    if (l) {
      head += '<div class="tlcr-acts">' + (l.drafts.length ? '<select id="tlcrPick" style="width:auto">' + l.drafts.map(function (x) {
        return '<option value="' + h(x.id) + '"' + (d && d.resume.id === x.id ? ' selected' : '') + '>' + h((x.clientName || 'General') + ' · ' + x.template + ' · ' + String(x.updatedAt).slice(0, 10)) + '</option>';
      }).join('') + '</select>' : '') + '<button class="btn btn-ghost btn-sm" data-act="new">+ New draft from profile</button>'
        + (d ? '<button class="btn btn-primary btn-sm" data-act="save"' + (S.dirty ? '' : ' disabled') + ' id="tlcrSave">Save draft</button>' : '') + '</div>';
      body = d ? '<div class="tlcr-cols"><div>' + editor() + '</div><div>' + side() + '</div></div>'
        : (!l.drafts.length ? '<p>The draft is built only from what is stored for this candidate' + (l.candidate.hasUploadedResume ? '' : ' (no resume file has been uploaded)') + '. Anything missing stays blank.</p>' + missingHtml(l.profile) + consentHtml() : '<p>Loading…</p>');
    } else body = '<p>Loading…</p>';
    ov.innerHTML = '<div class="tlcr-box">' + head + body + '</div>';
    ov.scrollTop = keep;
    var f = document.getElementById('tlcrFrame'); if (f && S.preview) f.srcdoc = S.preview;
  }

  /* ---- editing --------------------------------------------------------- */
  function markDirty() {
    S.dirty = true;
    var b = document.getElementById('tlcrSave'); if (b) b.disabled = false;
    /* an unsaved edit is not the approved document */
    Array.prototype.forEach.call(document.querySelectorAll('#tlcrOv [data-act="pdf"],#tlcrOv [data-act="share"],#tlcrOv [data-act="approve"]'), function (x) { x.disabled = true; });
  }
  function onInput(ev) {
    var t = ev.target;
    if (!S) return;
    if (t.id === 'tlcrPick') { if (ev.type === 'change') { S.d = null; paint(); openDraft(t.value); } return; }
    if (!S.d) return;
    var r = S.d.resume;
    if (t.getAttribute('data-top')) { r[t.getAttribute('data-top')] = t.value; markDirty(); return; }
    if (t.getAttribute('data-hide')) { r.hide[t.getAttribute('data-hide')] = t.checked; markDirty(); return; }
    var k = t.getAttribute('data-k'); if (!k) return;
    var parts = k.split('.'), o = r.content;
    while (parts.length > 1) o = o[parts.shift()];
    var key = parts[0];
    if (t.type === 'checkbox') o[key] = t.checked;
    else if (t.type === 'number') o[key] = t.value === '' ? null : Number(t.value);
    else if (LISTS.some(function (x) { return x[0] === k; })) o[key] = t.value.split('\n');
    else o[key] = t.value;
    markDirty();
  }

  /* Printed from a hidden frame: no pop-up to block. The document title becomes the suggested file name. */
  function printPdf(out) {
    var f = document.createElement('iframe');
    f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
    var title = document.title;
    f.onload = function () {
      document.title = out.fileName.replace(/\.pdf$/, '');
      f.contentWindow.focus(); f.contentWindow.print();
      setTimeout(function () { document.title = title; f.remove(); }, 1500);
    };
    f.srcdoc = out.html;
    document.body.appendChild(f);
    say('Choose “Save as PDF” in the print window');
  }

  function onClick(ev) {
    var b = ev.target.closest ? ev.target.closest('[data-act]') : null;
    if (!b || b.disabled || !S) return;
    var act = b.getAttribute('data-act'), d = S.d, rid = d && encodeURIComponent(d.resume.id), cid = encodeURIComponent(S.cid);
    var unsaved = function () { return S.dirty && !window.confirm('Discard the unsaved changes?'); };
    if (act === 'close') { if (!unsaved()) close(); return; }
    if (act === 'add' || act === 'del') {
      var list = d.resume.content[b.getAttribute('data-list')];
      if (act === 'del') list.splice(Number(b.getAttribute('data-i')), 1);
      else if (b.getAttribute('data-list') === 'experience') list.push({ title: '', company: '', start: '', end: '', current: false, location: '', description: '' });
      else list.push({ qualification: '', specialization: '', institution: '', year: '', score: '' });
      S.dirty = true; paint(); markDirty(); return;
    }
    if (act === 'new') { if (!unsaved()) call(api().post('/candidates/' + cid + '/client-resume', {}), function (out) { show(out); loadList(false); }); return; }
    if (act === 'save') {
      var clean = JSON.parse(JSON.stringify(d.resume.content));
      LISTS.forEach(function (x) { clean[x[0]] = clean[x[0]].map(function (v) { return v.trim(); }).filter(Boolean); });
      call(api().patch('/client-resumes/' + rid, { revision: d.resume.revision, content: clean, template: d.resume.template, hide: d.resume.hide, clientName: d.resume.clientName }),
        function (out) { show(out); say('Draft saved'); });
      return;
    }
    if (act === 'refresh') { if (window.confirm('Replace this draft with the current profile?')) call(api().post('/client-resumes/' + rid + '/refresh', {}), show); return; }
    if (act === 'consent') {
      var body = { status: document.getElementById('tlcrCs').value, method: document.getElementById('tlcrCm').value, note: document.getElementById('tlcrCn').value };
      call(api().post('/candidates/' + cid + '/share-consent', body), function (out) {
        S.list.consent = out.consent;
        if (d) openDraft(d.resume.id); else paint();
      });
      return;
    }
    if (act === 'approve') {
      if (!document.getElementById('tlcrRead').checked) { S.err = 'Review the preview and tick “I have reviewed this version”.'; paint(); return; }
      call(api().post('/client-resumes/' + rid + '/approve', { revision: d.resume.revision, reviewed: true }), function (out) { show(out); say('Approved'); });
      return;
    }
    if (act === 'pdf') { call(api().post('/client-resumes/' + rid + '/client-copy', {}), function (out) { printPdf(out); openDraft(d.resume.id); }); return; }
    if (act === 'share') {
      call(api().post('/client-resumes/' + rid + '/share', { clientName: document.getElementById('tlcrClient').value }), function () { say('Recorded. Nothing was sent.'); openDraft(d.resume.id); });
    }
  }

  /* ---- the buttons on the pages ---------------------------------------- */
  var mine = null;   /* the signed-in candidate's answer */
  function candidateCard(host) {
    if (document.getElementById('tlcrMine')) return;
    var el = document.createElement('div'); el.id = 'tlcrMine'; el.className = 'panel'; el.style.marginBottom = '16px';
    var draw = function () {
      var on = mine && mine.status === 'granted';
      el.innerHTML = '<div class="panel-body"><b>Sharing your resume with employers</b><p style="font-size:12.5px;margin:6px 0">'
        + (on ? 'You allow TeamLink recruiters to share your resume with client companies.' : 'You have not allowed TeamLink recruiters to share your resume with client companies.')
        + '</p><button class="btn btn-sm ' + (on ? 'btn-ghost' : 'btn-primary') + '">' + (on ? 'Stop sharing' : 'Allow sharing') + '</button></div>';
      el.querySelector('button').onclick = function () {
        api().post('/me/resume-sharing', { status: on ? 'withdrawn' : 'granted' }).then(function (o) { mine = o.consent; draw(); }).catch(function (e) { say(e.message || 'Could not save'); });
      };
    };
    host.insertBefore(el, host.firstChild);
    api().get('/me/resume-sharing').then(function (o) { mine = o.consent; draw(); }).catch(function () { el.remove(); });
  }

  function decorate() {
    if (!api()) return;
    var hash = location.hash || '';
    var m = /^#\/(recruiter|admin)\/candidate-profile\?(?:.*&)?id=([^&]+)/.exec(hash);
    if (m && (role() === 'recruiter' || role() === 'admin')) {
      if (document.getElementById('tlcrBtn')) return;
      var id = decodeURIComponent(m[2]);
      var c = window.DATA && DATA.candidateById ? DATA.candidateById(id) : null;
      if (!c) return;
      var h2 = Array.prototype.filter.call(document.querySelectorAll('.panel h2'), function (x) { return x.textContent.indexOf(c.name) === 0; })[0];
      if (!h2) return;
      var b = document.createElement('button');
      b.id = 'tlcrBtn'; b.type = 'button'; b.className = 'btn btn-primary btn-sm'; b.style.margin = '4px 6px 4px 0';
      b.textContent = '📄 Client resume';
      b.onclick = function () { open(id); };
      h2.parentNode.insertBefore(b, h2.nextSibling);
    } else if (role() === 'candidate' && /^#\/candidate\/(resume|profile)(\?|$)/.test(hash)) {
      var panel = document.querySelector('.panel');
      if (panel) candidateCard(panel.parentNode);
    } else if (role() !== 'candidate') mine = null;
  }

  var timer = null;
  function soon() { if (!timer) timer = setTimeout(function () { timer = null; decorate(); }, 120); }
  window.addEventListener('hashchange', function () { close(); soon(); });
  new MutationObserver(soon).observe(document.documentElement, { childList: true, subtree: true });
  soon();

  window.TLClientResume = { open: open, close: close };
})();
