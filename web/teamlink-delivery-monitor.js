/* =====================================================================
   TEAMLINK - Admin · Delivery Monitor: did the email and SMS arrive?

   Total, Delivered, Failed, Pending and "No report possible", for email
   and for SMS, with date and type filters and the reasons for failures.
   "Delivered" is only what a provider's delivery report said; a provider
   accepting a message is not that. Counted from the day this was switched
   on. Data: GET /api/admin/delivery-monitor (Admin only).
   ===================================================================== */
(function () {
  'use strict';
  if (typeof window === 'undefined' || window.__tlDelivery) return;
  window.__tlDelivery = true;

  var S = { from: '', to: '', type: '', data: null, busy: false, msg: '' };

  function h(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function api() { return window.TL && window.TL.api; }
  function when(v) { return v ? new Date(v).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''; }
  function label(t) { return String(t || 'other').replace(/_/g, ' ').toLowerCase(); }

  var TILES = [['total', 'Total'], ['delivered', 'Delivered'], ['failed', 'Failed'], ['pending', 'Pending'], ['noReport', 'No report possible']];

  function tiles(name, s) {
    return '<h3 style="margin:18px 0 8px">' + name + '</h3>'
      + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px">'
      + TILES.map(function (t) {
        return '<div class="card" style="padding:12px 14px" data-tile="' + name.toLowerCase() + '-' + t[0] + '">'
          + '<div style="font-size:12px;opacity:.7">' + t[1] + '</div>'
          + '<div style="font-size:24px;font-weight:700">' + Number(s[t[0]] || 0) + '</div></div>';
      }).join('') + '</div>';
  }

  function table(head, rows, empty) {
    if (!rows.length) return '<p style="opacity:.7">' + empty + '</p>';
    return '<div class="card" style="overflow-x:auto"><table class="table"><thead><tr>'
      + head.map(function (x) { return '<th>' + x + '</th>'; }).join('') + '</tr></thead><tbody>'
      + rows.map(function (r) { return '<tr>' + r.map(function (x) { return '<td>' + h(x) + '</td>'; }).join('') + '</tr>'; }).join('')
      + '</tbody></table></div>';
  }

  function html() {
    var d = S.data;
    var types = (d && d.types) || [];
    var out = '<div class="card" style="padding:12px 14px;display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end">'
      + '<label>From<br><input type="date" id="tldmFrom" class="input" value="' + h(S.from) + '"></label>'
      + '<label>To<br><input type="date" id="tldmTo" class="input" value="' + h(S.to) + '"></label>'
      + '<label>Type<br><select id="tldmType" class="input"><option value="">All types</option>'
      + types.map(function (t) { return '<option value="' + h(t) + '"' + (t === S.type ? ' selected' : '') + '>' + h(label(t)) + '</option>'; }).join('')
      + '</select></label>'
      + '<button type="button" class="btn btn-primary btn-sm" onclick="tldmApply()">Show</button></div>';
    if (S.msg) out += '<p role="alert">' + h(S.msg) + '</p>';
    if (!d) return out + (S.msg ? '' : '<p>Loading…</p>');
    out += '<p style="opacity:.75">Counted since ' + h(when(d.since)) + '. Delivered means the provider sent a delivery report. '
      + 'Pending means no report yet, or waiting for the limit of ' + h(d.emailHourlyCap) + ' portal emails an hour (' + h(d.waiting) + ' waiting now). '
      + 'No report possible means the message was handed over by a way that never reports back (SMTP mail, for example).</p>';
    out += tiles('Email', d.summary.email) + tiles('SMS', d.summary.sms);
    out += '<h3 style="margin:18px 0 8px">Why messages failed</h3>'
      + table(['Channel', 'Reason', 'Count'], d.reasons.map(function (r) { return [r.channel.toUpperCase(), r.reason, r.n]; }), 'No failures in this period.');
    out += '<h3 style="margin:18px 0 8px">Latest failures</h3>'
      + table(['When', 'Channel', 'Type', 'Recipient', 'Attempt', 'Reason'], d.failures.map(function (f) {
        return [when(f.at), f.channel.toUpperCase(), label(f.type), f.recipient, f.attempt, f.reason];
      }), 'No failures in this period.');
    return out;
  }

  function paint() { var el = document.getElementById('tldm'); if (el) el.innerHTML = html(); }

  function load() {
    if (!api() || S.busy) return;
    S.busy = true; S.msg = '';
    var q = '?from=' + encodeURIComponent(S.from) + '&to=' + encodeURIComponent(S.to) + (S.type ? '&type=' + encodeURIComponent(S.type) : '');
    api().get('/admin/delivery-monitor' + q).then(function (r) { S.busy = false; S.data = r; paint(); }, function (e) {
      S.busy = false; S.msg = (e && e.message) || 'The delivery figures could not be loaded.'; paint();
    });
  }

  window.tldmApply = function () {
    var v = function (id) { var el = document.getElementById(id); return el ? el.value : ''; };
    S.from = v('tldmFrom'); S.to = v('tldmTo'); S.type = v('tldmType');
    load();
  };

  function install() {
    if (typeof window.pageAdminDash !== 'function' || window.pageAdminDash.__tldm) return;
    try {
      var nav = (typeof NAV_CONFIG !== 'undefined' && NAV_CONFIG.admin) || null;
      if (nav && !nav.some(function (n) { return n[0] === 'delivery-monitor'; })) nav.push(['delivery-monitor', 'Delivery Monitor', '📬']);
    } catch (e) { /* reachable by URL */ }
    var prev = window.pageAdminDash;
    var next = function (section) {
      if (section !== 'delivery-monitor') { S.data = null; return prev.apply(this, arguments); }
      if (!S.data) setTimeout(load, 0);
      return window.dashShell('admin', 'delivery-monitor', 'Delivery Monitor', 'Admin · Reports', '<div id="tldm">' + html() + '</div>');
    };
    next.__tldm = true;
    window.pageAdminDash = next;
    if (/^#\/admin\/delivery-monitor/.test(location.hash || '') && typeof window.render === 'function') window.render();
  }

  if (document.readyState === 'complete') setTimeout(install, 0);
  else window.addEventListener('load', function () { setTimeout(install, 0); });
})();
