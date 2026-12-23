/* The TL Dashboard (founder 2026-12-22): a full-screen page over the portal, for team leads and Admins, opened from the
   sidebar or at #tl-dashboard. Figures: GET /api/teamlink/analytics. Nothing here decides who may see it - the server does. */
(function () {
  'use strict';
  var allowed = {};          // session key -> true | false
  var data = null, period = 'day', filters = {}, asked = 0;

  function sess() { try { return (typeof STATE !== 'undefined' && STATE.session) || null; } catch (e) { return null; } }
  function staff(s) { return s && (s.role === 'recruiter' || s.role === 'admin'); }
  function E(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function N(v) { return v == null ? '—' : Number(v).toLocaleString('en-IN'); }

  /* the sidebar is redrawn on every navigation: the link is put back whenever it is missing */
  function place() {
    var s = sess();
    if (!staff(s) || typeof TL === 'undefined' || !TL.api) { var old = document.getElementById('tlDashLink'); if (old) old.remove(); return; }
    var key = s.role + ':' + (s.id || '');
    if (allowed[key] === undefined) {
      allowed[key] = false;
      TL.api.get('/teamlink/analytics?check=1').then(function (r) { allowed[key] = !!(r && r.allowed); place(); }, function () {});
      return;
    }
    if (!allowed[key]) return;
    /* a recruiter lead reads it inside AI Copilot (founder 2026-12-23: not as a separate page); only the Admin, who has no
       Copilot, keeps a link */
    if (s.role === 'recruiter') { inline(); return; }
    if (document.getElementById('tlDashLink')) return;
    var links = [].slice.call(document.querySelectorAll('a,button,[onclick]'));
    var after = links.filter(function (el) { return /^\W*Reports\s*$/.test(el.textContent || '') && el.offsetParent; })[0];
    if (!after || !after.parentNode) return;
    var a = after.cloneNode(false);
    a.id = 'tlDashLink';
    a.removeAttribute('onclick'); a.removeAttribute('href');
    a.classList.remove('active');
    a.style.cursor = 'pointer';
    a.innerHTML = '<span>📈</span> <span>TL Dashboard</span>';
    a.addEventListener('click', open);
    after.parentNode.insertBefore(a, after.nextSibling);
  }

  function inline() {
    var slot = document.getElementById('tlDashSlot');
    if (!slot || slot.firstChild) return;
    var h = document.createElement('div');
    h.id = 'tlDash';
    h.style.cssText = 'margin-bottom:18px';
    slot.appendChild(h);
    if (data) { paint(); wire(h); } else load(false);
  }

  function close() { var h = document.getElementById('tlDash'); if (h) h.remove(); if (location.hash === '#tl-dashboard') history.back(); }

  function open() {
    var h = document.getElementById('tlDash');
    if (!h) {
      h = document.createElement('div');
      h.id = 'tlDash';
      h.style.cssText = 'position:fixed;inset:0;z-index:9000;background:var(--bg-soft,#f4f6f8);overflow:auto;padding:18px 20px 40px';
      document.body.appendChild(h);
    }
    load(false);
  }

  function load(fresh) {
    var h = document.getElementById('tlDash');
    if (!h) return;
    if (!data) h.innerHTML = head('') + '<div class="empty-note">Counting…</div>';
    else { var n = h.querySelector('[data-note]'); if (n) n.textContent = 'Counting…'; }
    wire(h);
    var qs = Object.keys(filters).filter(function (k) { return filters[k]; }).map(function (k) { return k + '=' + encodeURIComponent(filters[k]); });
    if (fresh) qs.push('fresh=1');
    var mine = (asked += 1);       /* the answer to the last question, not the last answer to arrive */
    TL.api.get('/teamlink/analytics' + (qs.length ? '?' + qs.join('&') : '')).then(function (r) { if (mine !== asked) return; data = r; paint(); }, function (e) {
      if (mine !== asked) return;
      data = null;
      h.innerHTML = head('') + '<div class="empty-note">' + E((e && e.message) || 'The dashboard could not be loaded.') + '</div>';
      wire(h);
    });
  }

  function filterBar() {
    var box = 'display:block;margin-top:3px;padding:6px 8px;border:1px solid var(--line);border-radius:8px;font:13px system-ui;min-width:140px';
    var lab = 'font-size:11.5px;color:var(--text-soft)';
    var date = function (k, label) { return '<label style="' + lab + '">' + label + '<input type="date" data-filter="' + k + '" value="' + E(filters[k] || '') + '" style="' + box + '"></label>'; };
    var pick = function (k, label, items) {
      return '<label style="' + lab + '">' + label + '<select data-filter="' + k + '" style="' + box + '"><option value="">All</option>'
        + items.map(function (x) { var v = x.id || x, t = x.name || x; return '<option value="' + E(v) + '"' + (filters[k] === v ? ' selected' : '') + '>' + E(t) + '</option>'; }).join('') + '</select></label>';
    };
    var o = data.options;
    return '<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end;background:#fff;border:1px solid var(--line);border-radius:12px;padding:10px 12px;margin-bottom:14px">'
      + date('from', 'From') + date('to', 'To') + pick('recruiter', 'Recruiter', o.recruiters) + (data.scope === 'department' ? '' : pick('department', 'Department', o.departments))
      + pick('source', 'Source', o.sources) + pick('category', 'Job category', o.categories)
      + '<button class="btn btn-ghost btn-sm" data-do="clear">Clear filters</button></div>';
  }

  function head(note) {
    return '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:14px"><h2 style="margin:0">TL Dashboard</h2>'
      + '<span data-note style="font-size:12.5px;color:var(--text-soft)">' + E(note) + '</span><span style="flex:1"></span>'
      + '<button class="btn btn-ghost btn-sm" data-do="refresh">Refresh</button>'
      + (document.getElementById('tlDashSlot') ? '' : '<button class="btn btn-ghost btn-sm" data-do="close">✕ Close</button>') + '</div>';
  }

  function wire(h) {
    h.onclick = function (ev) {
      var b = ev.target.closest('[data-do]');
      if (!b) return;
      var what = b.getAttribute('data-do');
      if (what === 'close') close();
      else if (what === 'refresh') load(true);
      else if (what === 'csv') csv();
      else if (what === 'clear') { filters = {}; load(false); }
      else { period = what; paint(); }
    };
    h.onchange = function (ev) {
      var k = ev.target.getAttribute('data-filter');
      if (!k) return;
      filters[k] = ev.target.value;
      load(false);
    };
  }

  function tile(label, value, sub) {
    return '<div style="background:#fff;border:1px solid var(--line);border-radius:12px;padding:12px 14px">'
      + '<div style="font-size:12px;color:var(--text-soft)">' + E(label) + '</div><div style="font-size:24px;font-weight:800">' + N(value) + '</div>'
      + (sub ? '<div style="font-size:11.5px;color:var(--text-soft)">' + E(sub) + '</div>' : '') + '</div>';
  }
  function grid(tiles) { return '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(165px,1fr));gap:10px;margin-bottom:14px">' + tiles.join('') + '</div>'; }
  function panel(title, body) { return '<div class="panel" style="margin-bottom:14px"><div class="panel-head"><h2>' + title + '</h2></div><div class="panel-body pad0"><div class="tbl-wrap">' + body + '</div></div></div>'; }
  function table(heads, rows) {
    return '<table class="data"><thead><tr>' + heads.map(function (x) { return '<th>' + E(x) + '</th>'; }).join('') + '</tr></thead><tbody>'
      + (rows.length ? rows.map(function (r) { return '<tr>' + r.map(function (c, i) { return '<td>' + (i && typeof c !== 'string' ? N(c) : E(c)) + '</td>'; }).join('') + '</tr>'; }).join('')
        : '<tr><td colspan="' + heads.length + '">Nothing yet.</td></tr>') + '</tbody></table>';
  }

  var COLS = [['candidates', 'New candidates'], ['shine', 'Shine'], ['naukri', 'Naukri'], ['registered', 'Registered'], ['chatbot', 'Chatbot'],
    ['omniReg', 'Form registrations'], ['interviews', 'Interviews'], ['joined', 'Joined']];
  var TEAM = [['name', 'Recruiter'], ['position', 'Position'], ['department', 'Department'], ['candidates', 'Candidates'], ['new7', 'New (7 days)'], ['files', 'Files imported'], ['rows', 'Rows imported'], ['resumes', 'Resumes imported'], ['shine', 'Shine'],
    ['naukri', 'Naukri'], ['applications', 'Applications'], ['interviews', 'Interviews'], ['completed', 'Completed'], ['noShow', 'No show'], ['selected', 'Selected'], ['joined', 'Joined']];

  /* the server counts by India day; a week is Monday to Sunday */
  function periods() {
    var now = new Date(Date.now() + 330 * 60000);
    var out = [], count = period === 'day' ? 14 : period === 'week' ? 8 : 6;
    for (var i = 0; i < count; i++) {
      var a, b;
      if (period === 'day') { a = new Date(now.getTime() - i * 86400000); b = a; }
      else if (period === 'week') {
        var mon = new Date(now.getTime() - ((now.getUTCDay() + 6) % 7) * 86400000 - i * 7 * 86400000);
        a = mon; b = new Date(mon.getTime() + 6 * 86400000);
      } else { a = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)); b = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i + 1, 0)); }
      var from = a.toISOString().slice(0, 10), to = b.toISOString().slice(0, 10), sum = {};
      Object.keys(data.days).forEach(function (d) {
        if (d < from || d > to) return;
        COLS.forEach(function (c) { sum[c[0]] = (sum[c[0]] || 0) + (data.days[d][c[0]] || 0); });
      });
      var label = period === 'month' ? a.toLocaleString('en-IN', { month: 'short', year: 'numeric', timeZone: 'UTC' })
        : a.toLocaleString('en-IN', { day: '2-digit', month: 'short', timeZone: 'UTC' }) + (period === 'week' ? ' – ' + b.toLocaleString('en-IN', { day: '2-digit', month: 'short', timeZone: 'UTC' }) : '');
      out.push([label].concat(COLS.map(function (c) { return (data.ats || ['chatbot', 'omniReg', 'interviews', 'joined'].indexOf(c[0]) < 0) && !(data.scope === 'department' && (c[0] === 'chatbot' || c[0] === 'omniReg')) ? (sum[c[0]] || 0) : null; })));
    }
    return out;
  }

  function teamRows() { return data.team.map(function (p) { return TEAM.map(function (c, i) { return i < 3 ? (p[c[0]] || '—') : p[c[0]]; }); }); }

  function paint() {
    var h = document.getElementById('tlDash');
    if (!h || !data) return;
    var t = data.totals, a = data.ats, iv = a && a.interviews, f = a && a.funnel;
    var pct = function (x, y) { return y ? Math.round((x / y) * 1000) / 10 + '%' : ''; };
    var dept = data.scope === 'department';
    var note = (data.scope === 'bde' ? 'BDE department candidates.'
      : dept ? (data.department ? data.department + ' department only.' : 'Your team only.') : 'Whole company. The recruiter table is everyone.')
      + ' Counted ' + new Date(data.at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })
      + (!a && data.scope !== 'bde' ? ' · TeamLink did not answer: interested, chatbot and interview figures are missing. Press Refresh.' : '')
      + (a && data.filtered && !dept ? ' · Interested, form and chatbot figures follow the dates only; interviews and joinings follow the dates, recruiter and department. Job figures are not filtered.' : '');
    var teamTable = '<table class="data"><thead><tr>' + TEAM.map(function (c) { return '<th>' + E(c[1]) + '</th>'; }).join('') + '</tr></thead><tbody>'
      + teamRows().map(function (r) { return '<tr>' + r.map(function (c, i) { return '<td>' + (i < 3 ? E(c) : N(c)) + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table>';
    var btn = function (k, label) { return '<button class="btn btn-sm ' + (period === k ? 'btn-primary' : 'btn-ghost') + '" data-do="' + k + '">' + label + '</button> '; };
    var i0 = (a && a.interested) || {};
    h.innerHTML = head(note) + filterBar()
      + grid([tile('Total candidates', t.total, N(t.new7) + ' new in 7 days'), tile('Active candidates', t.active, 'not "not looking" or placed'),
        tile('Registered on the portal', t.registered), tile('Shine', t.shine), tile('Naukri', t.naukri), tile('Other sources', data.others)])
      + (a ? grid((dept ? [] : [tile('Interested on WhatsApp', i0.total, a.interested ? 'Omni-channel ' + N(i0.omni) + ' · Green Start ' + N(i0.greenStart) : 'not counted per recruiter'),
        tile('Registered through Omni links', a.omniRegistrations), tile('Registered by chatbot', a.chatbot)]).concat([
        tile('Interviews', iv.scheduled, N(iv.upcoming) + ' coming up'), tile('Interviews completed', iv.completed, N(iv.noShow) + ' no show · ' + N(iv.cancelled) + ' cancelled'), tile('Joined', f.joined)])) : '')
      + grid([tile('Active jobs', data.jobs.active), tile('Closed jobs', data.jobs.closed), tile('Open in ATS, not published', data.jobs.unpublished),
        tile('Recruiters', data.people.recruiters, N(data.people.leads) + ' team leads'), tile(data.scope === 'all' ? 'In this table' : 'In your team', data.people.team)])
      + (f ? panel('Candidate conversion', table(['Step', 'Count', 'Of all applications'], [['Applications', f.applications, pct(f.applications, f.applications)],
        ['Reached interview', f.interview, pct(f.interview, f.applications)], ['Selected', f.selected, pct(f.selected, f.applications)], ['Joined', f.joined, pct(f.joined, f.applications)]])) : '')
      + panel('Recruiter-wise candidates and interviews <button class="btn btn-ghost btn-sm" data-do="csv" style="float:right">Download CSV</button>', teamTable)
      + panel('Report ' + btn('day', 'Daily') + btn('week', 'Weekly') + btn('month', 'Monthly'), table(['Period'].concat(COLS.map(function (c) { return c[1]; })), periods()))
      + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px">'
      + panel('Candidates by source', table(['Source', 'Candidates'], data.sources.map(function (x) { return [x.name, x.n]; })))
      + (dept ? '' : panel('Candidates by department', table(['Department', 'Candidates'], data.departments.map(function (x) { return [x.name, x.n]; }))))
      + panel('By job category', table(['Job department', 'Candidates', 'Applications'], data.categories.map(function (x) { return [x.name, x.candidates, x.applications]; })))
      + '</div><div id="tlDashRecent"></div>';
    wire(h);
    (data.recent ? Promise.resolve({ recent: data.recent }) : TL.api.get('/teamlink/home-counts')).then(function (r) {
      var box = document.getElementById('tlDashRecent');
      if (!box || !r || !r.recent) return;
      box.innerHTML = panel('Recent registrations', '<table class="data"><thead><tr><th>Name</th><th>Location</th><th>Came by</th><th>When</th></tr></thead><tbody>'
        + r.recent.map(function (x) { return '<tr><td>' + E(x.name) + '</td><td>' + E(x.location || '—') + '</td><td>' + E(x.how) + '</td><td>' + E(new Date(x.at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })) + '</td></tr>'; }).join('') + '</tbody></table>');
    }, function () {});
  }

  function csv() {
    var line = function (r) { return r.map(function (v) { var s = String(v == null ? '' : v); if (/^[=+\-@]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; }).join(','); };
    var text = [line(TEAM.map(function (c) { return c[1]; }))].concat(teamRows().map(line))
      .concat(['', line(['Period'].concat(COLS.map(function (c) { return c[1]; })))]).concat(periods().map(line)).join('\r\n');
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['﻿' + text], { type: 'text/csv' }));
    a.download = 'tl-dashboard-' + new Date().toISOString().slice(0, 10) + '.csv';
    document.body.appendChild(a); a.click(); a.remove();
  }

  /* a lead: the direct address goes to AI Copilot, where the figures are */
  window.tlDashboard = function () { var s = sess(); if (s && s.role === 'recruiter') { window.location.hash = '#/recruiter/copilot'; return; } open(); };
  window.addEventListener('hashchange', function () { if (location.hash === '#tl-dashboard') open(); else { var h = document.getElementById('tlDash'); if (h) h.remove(); } });
  setInterval(place, 1000);
})();
