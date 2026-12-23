/*
 * Find Candidates: the keyword boxes are answered by the server (GET /api/candidates/find-match), which also reads resume
 * text, education, the applied job and the mobile number, understands AND / OR / NOT / "exact phrase", and says why each
 * person matched. Every other filter stays where it was. With "Search in" set to title or skills only, nothing changes.
 */
(function () {
  'use strict';
  var prev = window.getFilteredCandidates;
  if (typeof prev !== 'function') return;
  var cache = {};          /* query -> { id: match } once it has arrived; null while on the way */

  function quote(t) { return /\s/.test(t) ? '"' + t.replace(/"/g, '') + '"' : t; }
  function list(v) { return String(v || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean); }

  /* one query out of the boxes: the main box as typed, "all" words one by one, "any" words as OR, excluded ones as -word */
  function queryOf(b, a) {
    var out = [];
    if (String(b.keyword || '').trim()) out.push(String(b.keyword).trim());
    list(b.allKeywords).forEach(function (t) { out.push(quote(t)); });
    if (list(b.anyKeywords).length) out.push(list(b.anyKeywords).map(quote).join(' OR '));
    list(a.resumeKeywords).forEach(function (t) { out.push(quote(t)); });
    list(b.excludeKeywords).forEach(function (t) { out.push('-' + quote(t)); });
    return out.join(' ');
  }

  function redraw() {
    var el = document.activeElement;
    if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) { if (typeof window.renderCandidateSearchResults === 'function') window.renderCandidateSearchResults(); return; }
    if (typeof window.render === 'function') window.render();
  }

  window.getFilteredCandidates = function (cands) {
    var s = typeof STATE !== 'undefined' && STATE.candidateSearch;
    var b = s && s.basic, a = (s && s.additional) || {};
    cands.forEach(function (c) {
      c.searchScore = 0; c.searchWhy = null;
      if (!c.previousCompany && c.previousCompanies) c.previousCompany = c.previousCompanies.join(' ');
    });
    var q = b && (!b.searchIn || b.searchIn === 'full') ? queryOf(b, a) : '';
    if (!q) return prev(cands);

    var saved = { keyword: b.keyword, allKeywords: b.allKeywords, anyKeywords: b.anyKeywords, excludeKeywords: b.excludeKeywords };
    var savedResume = a.resumeKeywords;
    b.keyword = ''; b.allKeywords = ''; b.anyKeywords = ''; b.excludeKeywords = ''; a.resumeKeywords = '';
    var rest;
    try { rest = prev(cands); } finally {
      Object.keys(saved).forEach(function (k) { b[k] = saved[k]; });
      a.resumeKeywords = savedResume;
    }

    if (cache[q] === undefined) {
      cache[q] = null;
      TL.api.get('/candidates/find-match?q=' + encodeURIComponent(q)).then(function (r) {
        var byId = {};
        (r.matches || []).forEach(function (m) { byId[m.id] = m; });
        cache[q] = byId;
        redraw();
      }, function () { delete cache[q]; });
    }
    var hit = cache[q];
    if (!hit) return [];
    return rest.filter(function (c) {
      var m = hit[c.id];
      if (!m) return false;
      c.searchScore = m.pct || 0;
      c.searchWhy = m;
      return true;
    });
  };
}());
