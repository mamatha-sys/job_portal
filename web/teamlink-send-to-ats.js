/* =====================================================================
   TEAMLINK - Talent Pool: "Send to ATS"

   Puts candidates into a job's hiring pipeline at Shortlisted - one
   candidate from their row, or everyone ticked from the selection bar.
   The box asks for the job (open TeamLink regular jobs only) and whether
   to tell the candidates; the server does the rest
   (POST /api/ats/send-to-pipeline, api/src/routes/send-to-ats.js) and
   says, per candidate, what happened: added, moved up, already further
   along, or refused - and why.

   Messages are off unless "Let the candidates know" is ticked: then each
   candidate moved gets one "your application is now Shortlisted".
   ===================================================================== */
(function () {
  'use strict';
  if (window.tlSendAts) return;

  function h(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function say(m, i) { if (typeof window.toast === 'function') window.toast(m, i || 'ℹ️'); }
  function jobs() {
    var all = (window.DATA && DATA.jobs) || [];
    return all.filter(function (j) {
      return j && j.status === 'open' && !j.paused && !j.archived && j.sourceType !== 'EXTERNAL'
        && j.postingKind !== 'walkin' && j.type !== 'Walk-in';
    }).sort(function (a, b) { return String(a.title).localeCompare(String(b.title)); });
  }
  var IDS = [];

  /* the jobs this recruiter already has on screen, plus EVERY other open TeamLink job role (any department), from the same list the import uses;
     if that list cannot be read the dialog still opens with the first part */
  function loadAllJobs(cb) {
    var base = jobs();
    var done = false;
    var finish = function (list) { if (done) return; done = true; cb(list); };
    try {
      /* the requirements of the person's own department (the server decides; admin: all), open AND closed. Open ones first, closed ones
         underneath and marked; the ATS takes nobody for a closed one */
      window.TL.api.get('/candidates/import/jobs').then(function (r) {
        var mine = ((r && r.jobs) || []).filter(Boolean)
          .map(function (j) { return { id: j.id, title: j.title, location: j.location, client: j.client || '', closed: j.status !== 'open' }; });
        mine.sort(function (a, b) { return (a.closed ? 1 : 0) - (b.closed ? 1 : 0) || String(a.title).localeCompare(String(b.title)); });
        finish(mine.length ? mine : base);
      }, function () { finish(base); });
    } catch (e) { finish(base); }
  }

  var LIST = [];
  function label(j) { return (j.client ? j.client + ' · ' : '') + String(j.title || '') + (j.location ? ' — ' + j.location : '') + (j.closed ? ' (closed)' : ''); }
  /* the colleges / clients that have a role in the list, those with an open one first */
  function clientsOf(list) {
    var open = {};
    list.forEach(function (j) { if (j.client) open[j.client] = (open[j.client] || 0) + (j.closed ? 0 : 1); });
    return Object.keys(open).sort(function (a, b) { return (open[b] ? 1 : 0) - (open[a] ? 1 : 0) || a.localeCompare(b); })
      .map(function (name) { return { name: name, open: open[name] }; });
  }
  function clientBox(list) {
    var names = clientsOf(list);
    if (!names.length) return '';
    return '<label style="display:block;font-size:12px;font-weight:700;margin:0 0 4px" for="tlsaClient">College / Client the candidate is interested in</label>'
      + '<select id="tlsaClient" onchange="tlSendAtsClient()" style="width:100%;border:1px solid var(--line);border-radius:8px;padding:8px 10px;font:inherit;margin-bottom:10px">'
      + '<option value="">All colleges / clients</option>'
      + names.map(function (c) { return '<option value="' + h(c.name) + '">' + h(c.name) + ' (' + (c.open ? c.open + ' open' : 'closed') + ')</option>'; }).join('')
      + '</select>';
  }
  window.tlSendAtsClient = function () {
    var box = document.getElementById('tlsaFind');
    window.tlSendAtsFind(box ? box.value : '');
    /* one college picked and it has exactly one open role: that is the one */
    var sel = document.getElementById('tlsaJob'), who = (document.getElementById('tlsaClient') || {}).value;
    if (!sel || !who || sel.value) return;
    var open = LIST.filter(function (j) { return j.client === who && !j.closed; });
    if (open.length === 1) sel.value = open[0].id;
  };
  function countWords(list) {
    var c = list.filter(function (j) { return j.closed; }).length;
    return (list.length - c) + ' open, ' + c + ' closed';
  }
  function optionsHtml(list) {
    return list.map(function (j) { return '<option value="' + h(j.id) + '">' + h(label(j)) + '</option>'; }).join('');
  }
  /* the roles whose title / place contain every word typed, in any order */
  window.tlSendAtsFind = function (text) {
    var sel = document.getElementById('tlsaJob');
    if (!sel) return;
    var words = String(text || '').toLowerCase().split(/\s+/).filter(Boolean);
    var who = (document.getElementById('tlsaClient') || {}).value || '';
    var hits = LIST.filter(function (j) { var l = label(j).toLowerCase(); return (!who || j.client === who) && words.every(function (w) { return l.indexOf(w) >= 0; }); });
    var chosen = sel.value;
    sel.innerHTML = optionsHtml(hits);
    if (hits.some(function (j) { return j.id === chosen; })) sel.value = chosen;
    else if (hits.length === 1) sel.value = hits[0].id;
    var n = document.getElementById('tlsaCount');
    if (n) n.textContent = hits.length ? hits.length + ' of ' + LIST.length + ' job roles · ' + countWords(hits) : 'No job role matches "' + text + '"';
  };

  /* the keyboard in the search box: up / down move through the list, Enter chooses the first match when nothing is chosen yet */
  window.tlSendAtsKey = function (ev) {
    var sel = document.getElementById('tlsaJob');
    if (!sel || !sel.options.length) return;
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      var i = sel.selectedIndex + (ev.key === 'ArrowDown' ? 1 : -1);
      sel.selectedIndex = Math.max(0, Math.min(sel.options.length - 1, i));
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      if (sel.selectedIndex < 0) sel.selectedIndex = 0;
      else window.tlSendAtsGo();
    }
  };

  var PRE = '';
  window.tlSendAts = function (ids, opts) {
    IDS = (ids || []).filter(Boolean);
    PRE = (opts && opts.jobId) || '';
    if (!IDS.length) { say('Select at least one candidate first', '⚠️'); return; }
    if (typeof window.fcrModal !== 'function') return;
    loadAllJobs(function (list) {
      LIST = list;
      openSendModal(list);
      var sel = document.getElementById('tlsaJob');
      if (sel && PRE && list.some(function (j) { return j.id === PRE; })) sel.value = PRE;
    });
  };

  function openSendModal(list) {
    var n = IDS.length;
    window.fcrModal('<div class="fcr-jd-head"><h3>Send to ATS</h3>'
      + '<button class="fcr-jd-x" onclick="fcrCloseModal()">✕</button></div>'
      + '<div class="fcr-jd-body" id="tlsaBody">'
      + '<p style="font-size:12.5px;color:var(--text-soft);margin:0 0 12px">'
      +   (n === 1 ? 'This candidate' : n + ' candidates') + ' will be put into the job\'s hiring pipeline at <b>Shortlisted</b>. '
      +   'Anyone already further along for this job is left where they are; nobody is duplicated.</p>'
      + (list.length
        ? clientBox(list) + '<label style="display:block;font-size:12px;font-weight:700;margin:0 0 4px" for="tlsaFind">Job</label>'
          + '<input id="tlsaFind" type="search" autocomplete="off" placeholder="Search: role, client, code, location, department…" oninput="tlSendAtsFind(this.value)" onkeydown="tlSendAtsKey(event)" '
          + 'style="width:100%;border:1px solid var(--line);border-radius:8px;padding:8px 10px;font:inherit;margin-bottom:6px">'
          + '<select id="tlsaJob" size="8" style="width:100%;border:1px solid var(--line);border-radius:8px;padding:4px;font:inherit">'
          + optionsHtml(list)
          + '</select><div id="tlsaCount" style="font-size:12px;color:var(--text-soft);margin-top:4px">' + countWords(list) + '</div>'
          + '<label style="display:flex;gap:8px;align-items:flex-start;margin:12px 0 0;font-size:13px">'
          + '<input type="checkbox" id="tlsaNotify" style="margin-top:3px"> <span>Let the candidates know <span style="color:var(--text-soft)">'
          + '(one “your application is now Shortlisted” message each, on their email / SMS / WhatsApp)</span></span></label>'
          + '<div id="tlsaErr" style="color:var(--bad-600);font-size:12.5px;margin-top:10px"></div>'
          + '<div class="iw-bar"><button class="btn btn-ghost" onclick="fcrCloseModal()">Cancel</button>'
          + '<div class="sp"><button class="btn btn-primary" id="tlsaGo" onclick="tlSendAtsGo()">Send to ATS</button></div></div>'
        : '<div class="empty-note">There is no open regular job to send candidates to. Post a job first (walk-ins and external jobs cannot take candidates from here).</div>'
          + '<div class="iw-bar"><div class="sp"><button class="btn btn-ghost" onclick="fcrCloseModal()">Close</button></div></div>')
      + '</div>');
    var sel = document.getElementById('tlsaJob'), win = sel && sel.closest('.fcr-modal');
    if (win) { win.style.maxWidth = 'min(1000px,96vw)'; win.style.maxHeight = '96vh'; sel.size = 14; }
  };

  window.tlSendAtsGo = function () {
    var sel = document.getElementById('tlsaJob');
    var err = document.getElementById('tlsaErr');
    var btn = document.getElementById('tlsaGo');
    if (!sel || !sel.value) { if (err) err.textContent = 'Choose the job first.'; return; }
    if (LIST.some(function (j) { return j.id === sel.value && j.closed; })) {
      if (err) err.textContent = 'That requirement is closed in the ATS, so nobody can be added to it. Reopen it in the ATS first, or choose an open one.';
      return;
    }
    var notify = !!(document.getElementById('tlsaNotify') || {}).checked;
    if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }
    if (err) err.textContent = '';
    window.TL.api.post('/ats/send-to-pipeline', { jobId: sel.value, candidateIds: IDS, notify: notify }).then(function (r) {
      var rows = (r.results || []).map(function (x) {
        var what = x.outcome === 'added' ? '<span class="badge badge-ok">Added · Shortlisted</span>'
          : x.outcome === 'moved' ? '<span class="badge badge-ok">Moved up · Shortlisted</span>'
          : x.outcome === 'already' ? '<span class="badge badge-neutral">Already in the pipeline</span>'
          : '<span class="badge badge-bad">Not added</span>';
        return '<tr><td>' + h(x.name || x.candidateId) + '</td><td>' + what
          + (x.reason ? ' <span style="color:var(--text-soft);font-size:12px">' + h(x.reason) + '</span>' : '')
          + '</td><td style="font-size:12px">' + h(x.reference || '') + '</td></tr>';
      }).join('');
      var body = document.getElementById('tlsaBody');
      if (body) body.innerHTML = '<p style="margin:0 0 10px"><b>' + h(r.job && r.job.title) + '</b>: '
        + (r.added || 0) + ' added, ' + (r.moved || 0) + ' moved up, ' + (r.already || 0) + ' already in the pipeline'
        + (r.refused ? ', ' + r.refused + ' not added' : '') + '.'
        + (notify ? ' ' + (r.notified || 0) + ' told.' : ' Nobody was messaged.') + '</p>'
        + '<div class="tbl-wrap"><table class="data"><thead><tr><th>Candidate</th><th>Result</th><th>Application ID</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
        + '<div class="iw-bar"><button class="btn btn-ghost" onclick="fcrCloseModal()">Close</button>'
        + '<div class="sp"><button class="btn btn-primary" onclick="fcrCloseModal();navigate(\'/recruiter/applications\')">Open Applications</button></div></div>';
      say(((r.added || 0) + (r.moved || 0)) + ' sent to ATS', '✅');
      try { if (typeof window.tpUnpick === 'function') window.tpUnpick(); } catch (e) { /* */ }
      try { if (typeof window.tpLoad === 'function') window.tpLoad(); } catch (e) { /* */ }
      try { if (window.TL && typeof TL.refresh === 'function') TL.refresh(); } catch (e) { /* */ }
    }, function (e) {
      if (btn) { btn.disabled = false; btn.textContent = 'Send to ATS'; }
      if (err) err.textContent = (e && e.message) || 'Could not send - please try again.';
    });
  };

  /* ------------------------------------------------------------------ *
   * Recruiter -> Applications: the same button, on every row that can
   * still be moved and beside "Send screening questions" for the ticked
   * ones. POST /api/ats/send-applications - to Shortlisted; anything
   * already there or further along is left where it is.
   * ------------------------------------------------------------------ */
  var MOVABLE = ['applied', 'ai_screening', 'ai_interview_pending', 'ai_interview_in_progress', 'ai_interview_done'];
  var APP_IDS = [];

  window.tlSendAtsApps = function (ids) {
    var wanted = (ids || []).filter(Boolean);
    var apps = ((window.DATA && window.DATA.applications) || []).filter(function (a) { return a && wanted.indexOf(a.id) >= 0; });
    var cands = [], jobsOf = [];
    apps.forEach(function (a) {
      if (a.candidateId && cands.indexOf(a.candidateId) < 0) cands.push(a.candidateId);
      if (a.jobId && jobsOf.indexOf(a.jobId) < 0) jobsOf.push(a.jobId);
    });
    if (!cands.length) { window.tlSendAtsAppsDirect(ids); return; }   // nothing to ask about: the old box
    window.tlSendAts(cands, { jobId: jobsOf.length === 1 ? jobsOf[0] : '' });
  };

  /* the earlier box: the applications as they are, to Shortlisted, with no question about the requirement */
  window.tlSendAtsAppsDirect = function (ids) {
    APP_IDS = (ids || []).filter(Boolean);
    if (!APP_IDS.length) { say('Tick at least one application first', '☑️'); return; }
    if (typeof window.fcrModal !== 'function') return;
    var n = APP_IDS.length;
    window.fcrModal('<div class="fcr-jd-head"><h3>Send to ATS</h3>'
      + '<button class="fcr-jd-x" onclick="fcrCloseModal()">✕</button></div>'
      + '<div class="fcr-jd-body" id="tlsaBody">'
      + '<p style="font-size:12.5px;color:var(--text-soft);margin:0 0 12px">'
      +   (n === 1 ? 'This application' : n + ' applications') + ' will move to <b>Shortlisted</b> in the ATS. '
      +   'Anything already Shortlisted or further along is left where it is; walk-in registrations are skipped.</p>'
      + '<label style="display:flex;gap:8px;align-items:flex-start;margin:0;font-size:13px">'
      + '<input type="checkbox" id="tlsaNotify" style="margin-top:3px"> <span>Let the candidates know <span style="color:var(--text-soft)">'
      + '(one “your application is now Shortlisted” message each)</span></span></label>'
      + '<div id="tlsaErr" style="color:var(--bad-600);font-size:12.5px;margin-top:10px"></div>'
      + '<div class="iw-bar"><button class="btn btn-ghost" onclick="fcrCloseModal()">Cancel</button>'
      + '<div class="sp"><button class="btn btn-primary" id="tlsaGo" onclick="tlSendAtsAppsGo()">Send to ATS</button></div></div>'
      + '</div>');
  };

  window.tlSendAtsAppsGo = function () {
    var err = document.getElementById('tlsaErr');
    var btn = document.getElementById('tlsaGo');
    var notify = !!(document.getElementById('tlsaNotify') || {}).checked;
    if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }
    window.TL.api.post('/ats/send-applications', { applicationIds: APP_IDS, notify: notify }).then(function (r) {
      var rows = (r.results || []).map(function (x) {
        var what = x.outcome === 'moved' ? '<span class="badge badge-ok">Moved · Shortlisted</span>'
          : x.outcome === 'already' ? '<span class="badge badge-neutral">Already in the pipeline</span>'
          : '<span class="badge badge-bad">Not moved</span>';
        return '<tr><td>' + h(x.name || x.applicationId) + '<div style="font-size:11.5px;color:var(--text-soft)">' + h(x.job || '') + '</div></td><td>' + what
          + (x.reason ? ' <span style="color:var(--text-soft);font-size:12px">' + h(x.reason) + '</span>' : '')
          + '</td><td style="font-size:12px">' + h(x.reference || '') + '</td></tr>';
      }).join('');
      var body = document.getElementById('tlsaBody');
      if (body) body.innerHTML = '<p style="margin:0 0 10px"><b>' + (r.moved || 0) + '</b> moved to Shortlisted, ' + (r.already || 0) + ' already in the pipeline'
        + (r.refused ? ', ' + r.refused + ' not moved' : '') + '.' + (notify ? ' ' + (r.notified || 0) + ' told.' : ' Nobody was messaged.') + '</p>'
        + '<div class="tbl-wrap"><table class="data"><thead><tr><th>Candidate</th><th>Result</th><th>Application ID</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
        + '<div class="iw-bar"><div class="sp"><button class="btn btn-primary" onclick="fcrCloseModal()">Close</button></div></div>';
      say((r.moved || 0) + ' sent to ATS', '✅');
      try { if (window.TLAppSelection && TLAppSelection.clear) TLAppSelection.clear(); } catch (e) { /* */ }
      try { if (window.TL && typeof TL.refresh === 'function') TL.refresh(); } catch (e) { /* */ }
    }, function (e) {
      if (btn) { btn.disabled = false; btn.textContent = 'Send to ATS'; }
      if (err) err.textContent = (e && e.message) || 'Could not send - please try again.';
    });
  };

  function appsById() {
    var by = {};
    ((window.DATA && DATA.applications) || []).forEach(function (a) { by[a.id] = a; });
    return by;
  }
  function bulkIds() {
    var sel = window.TLAppSelection;
    if (sel && typeof sel.active === 'function' && sel.active() && typeof sel.get === 'function') return sel.get();
    var ids = [];
    [].forEach.call(document.querySelectorAll('.tl-apps-wrap tbody tr[data-app-id]'), function (tr) {
      var cb = tr.querySelector('input[type=checkbox]');
      if (cb && cb.checked && tr.style.display !== 'none') ids.push(tr.getAttribute('data-app-id'));
    });
    return ids;
  }

  var painting = false;
  function paintApplications() {
    if (painting) return;
    if (!/^#\/recruiter\/applications/.test(location.hash || '')) return;
    var table = document.querySelector('.tl-apps-wrap table');
    if (!table) return;
    painting = true;
    try {
      /* the bulk button: beside "Send screening questions" when that bar is there */
      var bar = document.querySelector('.tlsq-bar');
      if (bar && !bar.querySelector('[data-tlsa-bulk]')) {
        var b = document.createElement('button');
        b.type = 'button'; b.className = 'btn btn-ghost btn-sm'; b.setAttribute('data-tlsa-bulk', '1'); b.textContent = '→ Send to ATS';
        b.addEventListener('click', function () { window.tlSendAtsApps(bulkIds()); });
        var first = bar.querySelector('[data-bulk]');
        if (first) first.parentNode.insertBefore(b, first); else bar.appendChild(b);
      }
      /* the row button: only where the application can still be moved */
      var by = appsById();
      [].forEach.call(table.querySelectorAll('tbody tr[data-app-id]'), function (tr) {
        var id = tr.getAttribute('data-app-id');
        var a = by[id];
        var has = tr.querySelector('[data-tlsa-row]');
        var want = !!(a && MOVABLE.indexOf(a.stage) >= 0 && a.postingType !== 'walkin');
        if (want && !has) {
          var cell = tr.lastElementChild;
          if (!cell) return;
          var x = document.createElement('button');
          x.type = 'button'; x.className = 'btn btn-ghost btn-sm'; x.setAttribute('data-tlsa-row', '1'); x.textContent = 'Send to ATS';
          x.addEventListener('click', function (ev) { ev.stopPropagation(); window.tlSendAtsApps([id]); });
          cell.appendChild(x);
        } else if (!want && has) {
          has.remove();
        }
      });
    } finally { painting = false; }
  }
  var queued = false;
  function soon() { if (queued) return; queued = true; setTimeout(function () { queued = false; try { paintApplications(); } catch (e) { /* cosmetic */ } }, 60); }
  try { new MutationObserver(soon).observe(document.getElementById('app') || document.body, { childList: true, subtree: true }); } catch (e) { /* hashchange covers it */ }
  window.addEventListener('hashchange', soon);
})();
