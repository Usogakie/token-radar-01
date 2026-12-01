// Token Launch Radar — dashboard logic (radar-3).
//
// The board data arrives as window.RADAR_DATA (z-data.js), one compact array
// per row. Column order, kept in step with main.ts:
//   0 slug  1 name  2 category  3 first chain  4 second chain or null
//   5 chain count  6 tvl_usd  7 change_7d or null  8 age in years or null
//   9 implied_value_usd  10 status (0 pre-token, 1 not a launch candidate,
//   2 token already trades)  11 mcap_usd or null  12 odds or null
//   13 odds launched count or null  14 odds bucket total or null
//   15 verdict ('FARM'/'WATCH'/'SKIP'/'—')  16 integrity flags, comma-joined
//   17 lane  18 fitted multiple or null  19 exposure per $100 or null
//   20 net $/hour or null
// RADAR_DATA.validation carries the fitted model (base multiple, momentum
// and age weights, per-category multiples and peer counts), the two held-out
// tests + noise control, the calibration table, the lane summary, the odds
// tables and the verdict thresholds — everything the page renders is read
// from there, never hand-typed.
//
// THE VALUE MODEL, restated so the page can show every row's arithmetic
// (main.ts computes the same numbers when it writes board.json):
//   implied value = TVL x fitted_multiple(category) x momentum x age
//   fitted_multiple(category) = median(mcap/TVL) per category over the
//     snapshot's live-token protocols (min 2 peers, else the global median,
//     clamped to [0.05, 1.00]); the global median is the fitted base.
//   momentum = max(0.05, 1 + w_m x 7-day TVL change), change clamped
//              asymmetrically to -30%/+100%
//   age      = 1 + w_a x years listed with no token, capped at 4 years
//   w_m, w_a are the grid-searched weights in RADAR_DATA.validation.model.
// Status 1 rows carry a nominal marker (TVL x 0.0001), never a launch value:
// exchanges, bridges and wrapped or staked products cannot launch a token of
// their own. Status 2 rows already trade: their market cap is shown, and the
// ranking value is capped below the pre-token board so the board never presents
// a launched token as the next launch.
//
// LAUNCH ODDS: share of protocols that already have tokens among the row's
// peers (same category, age bucket, TVL bucket), shrunk toward the category
// rate then the global rate when the bucket has under 10 protocols. The
// peers' record, not a prediction.
// COSTED VERDICTS: capital tier $250/$500/$1,000 by TVL band; gas $6 setup +
// $2/week over an 8-week hold ($22); time 15 min setup + 10 min/week
// (1.58 h); exposure per $100 of TVL = implied x odds x 100 / TVL; net
// $/hour = (exposure per $100 - gas) / hours. FARM when odds >= 25% and
// exposure per $100 >= $25 and no integrity flag; SKIP when odds < 10% or
// flagged unpriced; else WATCH.
//
// Farm plans come from playbooks.js, the same file main.ts uses, so the plan
// on screen is byte for byte the plan in board.json.

var DATA = globalThis.RADAR_DATA || null;
var VALID = DATA ? DATA.validation : null;
var MODEL = VALID ? {
  base: VALID.model.base,
  momentumK: VALID.model.momentumK,
  momentumCapDown: 30,
  momentumCapUp: 100,
  momentumFloor: 0.05,
  ageK: VALID.model.ageK,
  ageCap: 4,
  multiples: VALID.model.multiples,
  peers: VALID.model.peers,
} : null;

function clamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }

function fmtUsd(v) {
  if (v >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
  return '$' + Math.round(v).toLocaleString('en-US');
}

function fmtPct(v) {
  if (v === null || v === undefined) return '-';
  return (v > 0 ? '+' : '') + v.toFixed(1) + '%';
}

function fmtAge(v) {
  if (v === null || v === undefined) return '-';
  return v.toFixed(1) + 'y';
}

function slugHash(slug) {
  var h = 0;
  for (var i = 0; i < slug.length; i++) h += slug.charCodeAt(i);
  return h;
}

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function ageBucket(age) {
  if (age === null || age === undefined) return 'unknown';
  if (age < 1) return '<1y';
  if (age < 2) return '1-2y';
  if (age < 4) return '2-4y';
  return '4y+';
}

function tvlBucket(tvl) {
  if (tvl < 25000000) return '<$25M';
  if (tvl <= 500000000) return '$25-500M';
  return '>$500M';
}

// The row's value broken into its factors, for the detail view. Returns
// { base, momentum, age, category, multiple, value } for pre-token rows;
// for the two separated statuses it returns { nominal: true } / { launched: true }.
function valueFactors(r) {
  var tvl = r[6];
  if (r[10] === 1) return { nominal: true, value: r[9] };
  if (r[10] === 2) return { launched: true, value: r[9], mcap: r[11] };
  var momentum = r[7] === null ? 1 : Math.max(MODEL.momentumFloor, 1 + MODEL.momentumK * clamp(r[7], -MODEL.momentumCapDown, MODEL.momentumCapUp) / 100);
  var age = r[8] === null ? 1 : 1 + MODEL.ageK * Math.min(r[8], MODEL.ageCap);
  var multiple = MODEL.multiples[r[2]] !== undefined ? MODEL.multiples[r[2]] : MODEL.base;
  var cat = multiple / MODEL.base;
  var base = tvl * MODEL.base;
  return { base: base, momentum: momentum, age: age, category: cat, multiple: multiple, value: Math.round(base * momentum * age * cat) };
}

// Integrity flags, recomputed from the row's own figures exactly as main.ts
// does: no-7d, extreme-7d, no-age, unpriced (<2 live peers), ratio (live
// rows with mcap/TVL outside 0.01-100).
function integrityFlags(r) {
  var flags = [];
  if (r[7] === null) flags.push('no-7d');
  if (r[7] !== null && Math.abs(r[7]) > 100) flags.push('extreme-7d');
  if (r[8] === null) flags.push('no-age');
  var peers = MODEL.peers[r[2]] || 0;
  if (peers < 2) flags.push('unpriced');
  if (r[10] === 2 && r[11] !== null && r[6] > 0) {
    var ratio = r[11] / r[6];
    if (ratio < 0.01 || ratio > 100) flags.push('ratio');
  }
  return flags;
}

// Launch odds from the peers' record, recomputed from the odds tables in
// RADAR_DATA.validation exactly as main.ts does. Returns
// { odds, launched, total, shrunk, catRate, globalRate } for pre-token rows.
function oddsFor(r) {
  if (r[10] !== 0 || !VALID) return null;
  var cat = r[2];
  var key = cat + '|' + ageBucket(r[8]) + '|' + tvlBucket(r[6]);
  var b = VALID.oddsBuckets[key];
  if (!b) return null;
  var c = VALID.oddsCatRate[cat];
  var g = VALID.oddsGlobalRate;
  var shrunk = b.n < VALID.thresholds.bucketMinN;
  var odds = shrunk ? (b.launched + 5 * c + 5 * g) / (b.n + 10) : b.launched / b.n;
  return { odds: odds, launched: b.launched, total: b.n, shrunk: shrunk, catRate: c, globalRate: g };
}

// The costed farm verdict, recomputed from the row's own figures exactly as
// main.ts does. Returns { exposurePer100, netPerHour, verdict, cost, hours }.
function costFor(r) {
  if (r[10] !== 0 || !VALID) return null;
  var t = VALID.thresholds;
  var cost = t.gasSetupUsd + t.gasWeeklyUsd * t.holdWeeks;
  var hours = (t.setupMinutes + t.weeklyMinutes * t.holdWeeks) / 60;
  var o = oddsFor(r);
  var odds = o ? o.odds : 0;
  var exposurePer100 = (r[9] * odds * 100) / r[6];
  var netPerHour = (exposurePer100 - cost) / hours;
  var flags = integrityFlags(r);
  var verdict = 'WATCH';
  if (odds < t.skipOddsMax || flags.indexOf('unpriced') !== -1) verdict = 'SKIP';
  else if (odds >= t.farmOddsMin && exposurePer100 >= t.farmExposureMinUsd && flags.length === 0) verdict = 'FARM';
  return { exposurePer100: exposurePer100, netPerHour: netPerHour, verdict: verdict, cost: cost, hours: hours, odds: odds, flags: flags };
}

function verdictFor(r) {
  var c = costFor(r);
  return c ? c.verdict : '—';
}

function playbookFor(r) {
  var books = globalThis.RADAR_PLAYBOOKS.books;
  if (r[10] === 1) return books.notlaunch;
  if (r[10] === 2) return books.launched;
  return books[globalThis.RADAR_PLAYBOOKS.map[r[2]]] || books.generic;
}

// The capital tier follows the protocol's TVL band, not its slug: a bigger
// protocol gets a bigger farm, so the tier means the same thing on every row.
function stakeTier(tvl) {
  if (tvl < 25000000) return '$250';
  if (tvl <= 500000000) return '$500';
  return '$1,000';
}

// One last step, generated from this row's own numbers — the plan's
// data-driven check before any capital is committed (pre-token rows only).
// Identical to the dataStep in main.ts, so the plan on screen is byte for
// byte the plan in board.json.
function dataStep(r, stake) {
  var change = r[7] === null
    ? 'the snapshot records no 7-day TVL change'
    : 'TVL moved ' + (r[7] >= 0 ? '+' : '') + r[7].toFixed(1) + '% over the last 7 days';
  var ageText = r[8] === null
    ? 'no listing date in the snapshot'
    : 'listed ' + r[8].toFixed(1) + ' years ago with no token';
  var chains = r[5] > 1
    ? 'across ' + r[5] + ' chains (' + r[3] + ' and ' + r[4] + ')'
    : 'on ' + (r[3] || 'Ethereum') + ' only';
  return 'Before you commit capital, re-check this row: ' + r[1] + ' holds ' + fmtUsd(r[6]) + ' ' + chains + ', ' +
    change + ', ' + ageText + '. Size the farm at the ' + stake + ' tier for a protocol this size; ' +
    'if the 7-day move has reversed or TVL has fallen more than 20% since this snapshot, ' +
    'wait for the next radar instead of farming now.';
}

function farmSteps(r) {
  var stake = stakeTier(r[6]);
  var chain = r[3];
  var chain2 = r[4] || r[3];
  var subs = {
    '{name}': r[1], '{chain}': chain, '{chain2}': chain2,
    '{stake}': stake, '{cat}': r[2], '{tvl}': fmtUsd(r[6]),
  };
  var steps = playbookFor(r).steps.map(function (t) {
    var s = t;
    for (var k in subs) s = s.split(k).join(subs[k]);
    return s;
  });
  if (r[10] === 0) steps.push(dataStep(r, stake));
  return steps;
}

function statusLabel(r) {
  if (r[10] === 0) return ['pre', 'Pre-token'];
  if (r[10] === 1) return ['no', 'Not a launch'];
  return ['live', 'Token live'];
}

globalThis.RadarCore = {
  MODEL: MODEL, valueFactors: valueFactors, farmSteps: farmSteps,
  playbookFor: playbookFor, fmtUsd: fmtUsd, fmtPct: fmtPct, fmtAge: fmtAge,
  integrityFlags: integrityFlags, oddsFor: oddsFor, costFor: costFor,
  verdictFor: verdictFor, ageBucket: ageBucket, tvlBucket: tvlBucket,
};

if (typeof document !== 'undefined') {
  (function () {
    var DATA = globalThis.RADAR_DATA;
    var V = DATA.validation;
    var rows = DATA.rows;
    var qEl = document.getElementById('q');
    var catEl = document.getElementById('cat');
    var laneEl = document.getElementById('lane');
    var statusEl = document.getElementById('status');
    var verdictEl = document.getElementById('verdict');
    var sortEl = document.getElementById('sort');
    var tbody = document.getElementById('rows');
    var statsEl = document.getElementById('stats');
    var detailEl = document.getElementById('detail');
    var watchlist = DATA.watchlistCount;

    // KPI strip, from the fitted validation data.
    document.getElementById('kProtocols').textContent = DATA.totalProtocols;
    document.getElementById('kRows').textContent = rows.length;
    document.getElementById('kWatch').textContent = watchlist + '/40';
    document.getElementById('kErrA').textContent = V.tests[0].medianPctErr.toFixed(1) + '%';
    document.getElementById('kErrB').textContent = V.tests[1].medianPctErr.toFixed(1) + '%';
    document.getElementById('kFarm').textContent = V.farmableCount;
    document.getElementById('formula').textContent =
      'implied value = TVL \u00D7 fitted multiple (category) \u00D7 momentum (w = ' + V.model.momentumK +
      ') \u00D7 age (w = ' + V.model.ageK + ')  \u00B7  fitted base multiple ' + V.model.base.toFixed(3);

    // Lane summary strip.
    document.getElementById('laneStrip').innerHTML = V.lanes.map(function (l) {
      return '<div class="lane-card"><b>' + esc(l.name) + '</b><span>' + l.protocols +
        ' protocols \u00B7 ' + l.rows + ' rows \u00B7 ' + l.farmable + ' farmable \u00B7 median implied ' +
        fmtUsd(l.medianImplied) + '</span></div>';
    }).join('');

    // Fitted multiples table.
    var cal = V.calibration;
    document.getElementById('multTable').innerHTML =
      '<table class="small"><thead><tr><th>Category</th><th class="num">Live peers</th>' +
      '<th class="num">Fitted multiple</th><th class="num">Held-out err (log)</th>' +
      '<th class="num">Global fallback err (log)</th><th>Calibration</th></tr></thead><tbody>' +
      cal.map(function (c) {
        return '<tr><td>' + esc(c.category) + '</td><td class="num">' + c.peers + '</td>' +
          '<td class="num">' + c.multiple.toFixed(3) + (c.shrunk ? ' *' : '') + '</td>' +
          '<td class="num">' + (c.heldOutErr === null ? '\u2014' : c.heldOutErr.toFixed(2)) + '</td>' +
          '<td class="num">' + (c.globalErr === null ? '\u2014' : c.globalErr.toFixed(2)) + '</td>' +
          '<td>' + (c.shrunk ? 'shrunk toward global (was ' + c.multipleBefore.toFixed(3) + ')' :
            c.peers < 2 ? 'global fallback (fewer than 2 peers)' :
            c.nHeldOut < 3 ? 'too few held-out rows to test' : 'kept') + '</td></tr>';
      }).join('') + '</tbody></table>' +
      '<p class="dnote">* shrunk: the category\u2019s pooled held-out error was worse than the global ' +
      'fallback\u2019s, so its multiple was moved halfway toward the global median in log space ' +
      '(geometric mean). ' + V.evidenceN + ' live-token protocols in the evidence set.</p>';

    // Held-out tests + noise control table.
    document.getElementById('heldoutTable').innerHTML =
      '<table class="small"><thead><tr><th>Test</th><th class="num">Train / test</th>' +
      '<th class="num">Fitted weights (w<sub>m</sub>, w<sub>a</sub>)</th>' +
      '<th class="num">Median |log| err</th><th class="num">Median % err</th>' +
      '<th class="num">Within 2\u00D7</th><th class="num">Noise control median % err</th>' +
      '<th class="num">Noise within 2\u00D7</th></tr></thead><tbody>' +
      V.tests.map(function (t, i) {
        return '<tr><td>' + (i === 0 ? 'A: fit even, test odd' : 'B: fit odd, test even') + '</td>' +
          '<td class="num">' + t.nTrain + ' / ' + t.nTest + '</td>' +
          '<td class="num">' + t.momentumK + ', ' + t.ageK + '</td>' +
          '<td class="num">' + t.medianLogErr.toFixed(2) + '</td>' +
          '<td class="num">' + t.medianPctErr.toFixed(1) + '%</td>' +
          '<td class="num">' + t.within2x.toFixed(1) + '%</td>' +
          '<td class="num">' + t.noiseMedianPctErr.toFixed(1) + '%</td>' +
          '<td class="num">' + t.noiseWithin2x.toFixed(1) + '%</td></tr>';
      }).join('') + '</tbody></table>';

    // Integrity strip.
    var flagNames = ['no-7d', 'extreme-7d', 'no-age', 'unpriced', 'ratio'];
    var flagRows = {};
    flagNames.forEach(function (f) { flagRows[f] = []; });
    rows.forEach(function (r, i) {
      var flags = r[16] ? r[16].split(',') : [];
      flags.forEach(function (f) { if (flagRows[f]) flagRows[f].push('#' + (i + 1) + ' ' + r[1]); });
    });
    document.getElementById('integrityStrip').innerHTML = flagNames.map(function (f) {
      var list = flagRows[f];
      return '<div class="flag-row"><b>' + f + ' (' + list.length + ')</b><span>' +
        (list.length ? esc(list.slice(0, 12).join(', ')) + (list.length > 12 ? ' \u2026 +' + (list.length - 12) + ' more' : '') : 'none') +
        '</span></div>';
    }).join('');

    var cats = [];
    rows.forEach(function (r) { if (cats.indexOf(r[2]) === -1) cats.push(r[2]); });
    cats.sort().forEach(function (c) {
      var o = document.createElement('option');
      o.value = c; o.textContent = c;
      catEl.appendChild(o);
    });
    V.lanes.forEach(function (l) {
      var o = document.createElement('option');
      o.value = l.name; o.textContent = l.name;
      laneEl.appendChild(o);
    });
    document.getElementById('asof').textContent = 'Snapshot ' + DATA.asOf + '  \u00B7  ' + DATA.totalProtocols + ' protocols';

    function filtered() {
      var q = qEl.value.trim().toLowerCase();
      var cat = catEl.value;
      var lane = laneEl.value;
      var st = statusEl.value;
      var vd = verdictEl.value;
      var out = rows.filter(function (r) {
        if (cat && r[2] !== cat) return false;
        if (lane && r[17] !== lane) return false;
        if (st !== '' && String(r[10]) !== st) return false;
        if (vd && r[15] !== vd) return false;
        if (q && r[1].toLowerCase().indexOf(q) === -1 && r[0].indexOf(q) === -1) return false;
        return true;
      });
      var key = sortEl.value;
      out.sort(function (a, b) {
        if (key === 'tvl') return b[6] - a[6];
        if (key === 'growth') return (b[7] === null ? -1e9 : b[7]) - (a[7] === null ? -1e9 : a[7]);
        if (key === 'age') return (b[8] === null ? -1 : b[8]) - (a[8] === null ? -1 : a[8]);
        if (key === 'odds') return (b[12] === null ? -1 : b[12]) - (a[12] === null ? -1 : a[12]);
        return b[9] - a[9];
      });
      return out;
    }

    function verdictPill(v) {
      if (v === 'FARM') return '<span class="pill farm">FARM</span>';
      if (v === 'WATCH') return '<span class="pill watch">WATCH</span>';
      if (v === 'SKIP') return '<span class="pill skip">SKIP</span>';
      return '<span class="pill">\u2014</span>';
    }

    function render() {
      var list = filtered();
      var rankOf = {};
      rows.forEach(function (r, i) { rankOf[r[0]] = i + 1; });
      var html = list.map(function (r) {
        var st = statusLabel(r);
        var chains = esc(r[3]) + (r[4] ? ', ' + esc(r[4]) : '') + (r[5] > 2 ? ' +' + (r[5] - 2) : '');
        var pctCls = r[7] === null ? '' : r[7] >= 0 ? 'up' : 'down';
        var flags = r[16] ? r[16].split(',') : [];
        var flagMark = flags.length ? ' <span class="flagmark" title="Integrity flags: ' + esc(flags.join(', ')) + '">!</span>' : '';
        var oddsTxt = r[12] === null ? '\u2014' : Math.round(r[12] * 100) + '%';
        return '<tr data-slug="' + esc(r[0]) + '"><td>' + rankOf[r[0]] + '</td>' +
          '<td><span class="name">' + esc(r[1]) + '</span>' + flagMark + '<span class="slug">' + esc(r[0]) + '</span></td>' +
          '<td>' + esc(r[2]) + '</td><td>' + esc(r[17]) + '</td><td>' + chains + '</td>' +
          '<td class="num">' + fmtUsd(r[6]) + '</td>' +
          '<td class="num ' + pctCls + '">' + fmtPct(r[7]) + '</td>' +
          '<td class="num">' + fmtAge(r[8]) + '</td>' +
          '<td><span class="pill ' + st[0] + '">' + st[1] + '</span></td>' +
          '<td class="num">' + oddsTxt + '</td>' +
          '<td>' + verdictPill(r[15]) + '</td>' +
          '<td class="num val">' + fmtUsd(r[9]) + '</td></tr>';
      }).join('');
      tbody.innerHTML = html;
      var pre = rows.filter(function (r) { return r[10] === 0; }).length;
      var nl = rows.filter(function (r) { return r[10] === 1; }).length;
      var lv = rows.filter(function (r) { return r[10] === 2; }).length;
      var farm = rows.filter(function (r) { return r[15] === 'FARM'; }).length;
      statsEl.textContent = 'Showing ' + list.length + ' of ' + rows.length + ' rows  \u00B7  watchlist covered ' +
        watchlist + ' of 40  \u00B7  ' + pre + ' pre-token, ' + nl + ' not launch candidates, ' + lv + ' already trading' +
        '  \u00B7  ' + farm + ' FARM verdicts';
      var sel = tbody.querySelector('tr.sel');
      if (sel) sel.classList.remove('sel');
    }

    function showDetail(slug) {
      var idx = -1;
      rows.forEach(function (r, i) { if (r[0] === slug) idx = i; });
      if (idx === -1) return;
      var r = rows[idx];
      var f = valueFactors(r);
      document.getElementById('dName').textContent = '#' + (idx + 1) + '  ' + r[1];
      var chains = r[3] + (r[4] ? ', ' + r[4] : '') + (r[5] > 2 ? ' +' + (r[5] - 2) + ' more' : '');
      document.getElementById('dMeta').textContent = r[2] + '  \u00B7  ' + r[17] + '  \u00B7  ' + chains +
        '  \u00B7  TVL ' + fmtUsd(r[6]) + '  \u00B7  7d ' + fmtPct(r[7]) + '  \u00B7  age ' + fmtAge(r[8]) +
        '  \u00B7  ' + statusLabel(r)[1] + '  \u00B7  verdict ' + r[15];
      var bh = '';
      if (f.nominal) {
        bh = '<p>Nominal marker only: TVL \u00D7 0.0001 = <b>' + fmtUsd(f.value) + '</b>. ' +
          'This protocol cannot launch a token of its own, so no launch value is claimed.</p>';
      } else if (f.launched) {
        bh = '<p>Token already trades. Current market cap <b>' + fmtUsd(f.mcap) + '</b>. ' +
          'The ranking value <b>' + fmtUsd(f.value) + '</b> is capped below the pre-token board ' +
          'so a launched token is never presented as the next launch.</p>';
      } else {
        var peers = MODEL.peers[r[2]] || 0;
        bh = '<table><tr><td>TVL \u00D7 ' + MODEL.base.toFixed(3) + ' (fitted base multiple)</td><td>' + fmtUsd(f.base) + '</td></tr>' +
          '<tr><td>Momentum \u00D7' + f.momentum.toFixed(2) + ' (7d ' + fmtPct(r[7]) + ', w = ' + MODEL.momentumK + ')</td><td>\u00D7' + f.momentum.toFixed(2) + '</td></tr>' +
          '<tr><td>Age \u00D7' + f.age.toFixed(2) + ' (' + fmtAge(r[8]) + ' listed, no token; w = ' + MODEL.ageK + ')</td><td>\u00D7' + f.age.toFixed(2) + '</td></tr>' +
          '<tr><td>Category \u00D7' + f.category.toFixed(2) + ' (' + esc(r[2]) + ': fitted multiple ' + f.multiple.toFixed(3) + ' from ' + peers + ' live peer' + (peers === 1 ? '' : 's') + ')</td><td>\u00D7' + f.category.toFixed(2) + '</td></tr>' +
          '<tr><td><b>Implied value</b></td><td><b>' + fmtUsd(f.value) + '</b></td></tr></table>';
      }
      document.getElementById('dBreak').innerHTML = '<h3>Value breakdown</h3>' + bh;
      var oh = '';
      if (r[10] === 0) {
        var o = oddsFor(r);
        oh = '<h3>Launch odds \u2014 the peers\u2019 record</h3><p>Odds <b>' + Math.round(o.odds * 100) + '%</b>: ' +
          o.launched + ' of ' + o.total + ' protocols in this bucket (' + esc(r[2]) + ' \u00B7 ' + ageBucket(r[8]) +
          ' \u00B7 ' + tvlBucket(r[6]) + ') have launched.' +
          (o.shrunk ? ' Bucket under 10 protocols, so the odds are shrunk toward the category rate ' +
            Math.round(o.catRate * 100) + '% and the global rate ' + Math.round(o.globalRate * 100) + '%.' :
            ' Bucket of 10 or more, so the odds are the bucket\u2019s own share.') +
          ' This is the peers\u2019 record, not a prediction of whether or when this protocol launches.</p>';
      }
      document.getElementById('dOdds').innerHTML = oh;
      var flags = r[16] ? r[16].split(',').filter(function (s) { return s; }) : [];
      document.getElementById('dFlags').innerHTML = '<h3>Integrity</h3><p>' +
        (flags.length ? 'Flags on this row: <b>' + esc(flags.join(', ')) + '</b>. The row still ranks; the flag is a warning, not a removal.' :
          'No integrity flags on this row.') + '</p>';
      var ch = '';
      if (r[10] === 0) {
        var c = costFor(r);
        var t = V.thresholds;
        ch = '<h3>Costed farm verdict: ' + c.verdict + '</h3><table>' +
          '<tr><td>Capital tier (TVL band)</td><td>' + stakeTier(r[6]) + '</td></tr>' +
          '<tr><td>Gas: $' + t.gasSetupUsd + ' setup + $' + t.gasWeeklyUsd + '/week \u00D7 ' + t.holdWeeks + ' weeks</td><td>$' + c.cost + '</td></tr>' +
          '<tr><td>Time: ' + t.setupMinutes + ' min setup + ' + t.weeklyMinutes + ' min/week \u00D7 ' + t.holdWeeks + ' weeks</td><td>' + c.hours.toFixed(2) + ' h</td></tr>' +
          '<tr><td>Exposure per $100 of TVL: implied ' + fmtUsd(r[9]) + ' \u00D7 odds ' + Math.round(c.odds * 100) + '% \u00D7 100 \u00F7 TVL ' + fmtUsd(r[6]) + '</td><td>$' + c.exposurePer100.toFixed(2) + '</td></tr>' +
          '<tr><td>Net $/hour: ($' + c.exposurePer100.toFixed(2) + ' \u2212 $' + c.cost + ') \u00F7 ' + c.hours.toFixed(2) + ' h</td><td><b>$' + c.netPerHour.toFixed(2) + '/h</b></td></tr>' +
          '<tr><td>If it never launches</td><td>\u2212$' + c.cost + ', ' + c.hours.toFixed(2) + ' h</td></tr></table>' +
          '<p class="dnote">Exposure is the expected launch value backing each $100 of TVL at the stated odds \u2014 a comparability index, not a payout claim; no share of any launch is assumed for the farmer.</p>';
      }
      document.getElementById('dCost').innerHTML = ch;
      var steps = farmSteps(r);
      document.getElementById('dSteps').innerHTML = steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('');
      document.getElementById('dNote').textContent =
        r[10] === 0 ? 'Records no token in the snapshot. Farm it before a launch is announced, not after.' :
        r[10] === 1 ? 'Shown so the radar is honest about what it leaves out: a big TVL is not a launch.' :
        'Already launched: the farm here is using the token, not waiting for one.';
      detailEl.hidden = false;
      var tr = tbody.querySelector('tr[data-slug="' + slug + '"]');
      if (tr) tr.classList.add('sel');
      detailEl.scrollIntoView({ block: 'start' });
    }

    tbody.addEventListener('click', function (ev) {
      var tr = ev.target.closest('tr');
      if (!tr) return;
      showDetail(tr.getAttribute('data-slug'));
    });
    document.getElementById('closeDetail').addEventListener('click', function () {
      detailEl.hidden = true;
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') detailEl.hidden = true;
    });
    [qEl, catEl, laneEl, statusEl, verdictEl, sortEl].forEach(function (el) {
      el.addEventListener('input', render);
      el.addEventListener('change', render);
    });

    // Deep links for screenshots and sharing: #detail=<slug>, #q=<text>,
    // #cat=<category>, #lane=<lane>, #status=<0|1|2>, #verdict=<FARM|WATCH|SKIP>.
    var hash = {};
    location.hash.slice(1).split('&').forEach(function (p) {
      var kv = p.split('=');
      if (kv[0]) hash[kv[0]] = decodeURIComponent(kv[1] || '');
    });
    if (hash.q) qEl.value = hash.q;
    if (hash.cat) catEl.value = hash.cat;
    if (hash.lane) laneEl.value = hash.lane;
    if (hash.status) statusEl.value = hash.status;
    if (hash.verdict) verdictEl.value = hash.verdict;
    render();
    if (hash.detail) showDetail(hash.detail);
  })();
}
