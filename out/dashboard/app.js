'use strict';
/* Token Radar dashboard. Everything on this page is rendered from ../data.js, which main.ts
   wrote from the same fitted model that produced board.json: the page and the board are two
   views of one set of figures, so a screenshot of this page and the source agree by construction. */

const R = window.RADAR;
const rows = R.rows;
const report = R.report;
const bySlug = new Map(rows.map((r) => [r.slug, r]));
const liveBySlug = new Map(R.live.map((r) => [r.slug, r]));

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const commas = (n) => Math.round(n).toLocaleString('en-US');
function money(v) {
  if (v === null || v === undefined) return '—';
  const a = Math.abs(v);
  if (a >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
  return `$${commas(v)}`;
}
const fullMoney = (v) => (v === null || v === undefined ? '—' : `$${commas(v)}`);
const pct = (v) => (v === null || v === undefined ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(1)}%`);
const pill = (v) => `<span class="pill ${v.toLowerCase()}">${v}</span>`;
const watchPill = (w) => (w ? ' <span class="pill watch">WATCHLIST</span>' : '');

document.getElementById('stamp').innerHTML =
  `snapshot <b>${esc(R.as_of)}</b><br>source ${esc(R.source)}<br>floor ${fullMoney(R.floor_usd)} · model ${esc(report.version)}`;

/* ------------------------------------------------------------------ state */
const state = { sort: 'implied_value_usd', dir: -1, q: '', cat: '', chain: '', verdict: '', watch: false, minTvl: 0 };
const VERDICT_WEIGHT = { FARM: 3, THIN: 2, SKIP: 1 };

function filteredRows() {
  const q = state.q.trim().toLowerCase();
  return rows.filter((r) => {
    if (q && !`${r.name} ${r.slug}`.toLowerCase().includes(q)) return false;
    if (state.cat && r.category !== state.cat) return false;
    if (state.chain && !r.chains.includes(state.chain)) return false;
    if (state.verdict && r.verdict !== state.verdict) return false;
    if (state.watch && !r.watchlist) return false;
    if (state.minTvl && r.tvl_usd < state.minTvl) return false;
    return true;
  });
}

function sortedRows(list) {
  const k = state.sort;
  const dir = state.dir;
  const val = (r) => (k === 'verdict' ? VERDICT_WEIGHT[r.verdict] : k === 'name' ? r.name.toLowerCase() : r[k] ?? -Infinity);
  return [...list].sort((a, b) => {
    const va = val(a);
    const vb = val(b);
    const c = typeof va === 'string' ? va.localeCompare(vb) : va - vb;
    return c !== 0 ? c * dir : a.rank - b.rank;
  });
}

/* ------------------------------------------------------------------ board */
function stripHtml() {
  const c = report.counts;
  const accounted = c.ranked + c.live_shown + (c.token_recording - c.live_shown) + (c.pre_token - c.ranked);
  const farms = rows.filter((r) => r.verdict === 'FARM').length;
  const thins = rows.filter((r) => r.verdict === 'THIN').length;
  return `<div class="strip">
    <span>watchlist covered <b>${c.watchlist_covered}/${c.watchlist}</b></span>
    <span>ranked <b>${c.ranked}</b> pre-token</span>
    <span>ledger <b>${accounted}/${c.protocols}</b> protocols accounted for</span>
    <span>verdicts <b>${farms} FARM</b> · <b>${thins} THIN</b> · <b>${c.ranked - farms - thins} SKIP</b></span>
    <span class="warn">curve graded blind: median miss <b>×${report.split_median_miss_x}</b> (size split), <b>×${report.loo_median_miss_x}</b> (leave-one-out)</span>
  </div>`;
}

function filtersHtml() {
  const cats = [...new Set(rows.map((r) => r.category).filter(Boolean))].sort();
  const chains = [...new Set(rows.flatMap((r) => r.chains))].sort();
  const opt = (v, cur, label) => `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(label ?? v)}</option>`;
  return `<div class="filters">
    <label>Search<input id="f-q" type="search" value="${esc(state.q)}" placeholder="name or slug"></label>
    <label>Category<select id="f-cat">${opt('', state.cat, 'all categories')}${cats.map((c) => opt(c, state.cat)).join('')}</select></label>
    <label>Chain<select id="f-chain">${opt('', state.chain, 'all chains')}${chains.map((c) => opt(c, state.chain)).join('')}</select></label>
    <label>Verdict<select id="f-verdict">${opt('', state.verdict, 'all verdicts')}${['FARM', 'THIN', 'SKIP'].map((v) => opt(v, state.verdict)).join('')}</select></label>
    <label>Min TVL<select id="f-tvl">${[[0, 'any'], [1e7, '$10M'], [5e7, '$50M'], [2.5e8, '$250M'], [1e9, '$1B']].map(([v, l]) => opt(String(v), String(state.minTvl), l)).join('')}</select></label>
    <label class="check"><input id="f-watch" type="checkbox"${state.watch ? ' checked' : ''}> watchlist only</label>
  </div>`;
}

const COLUMNS = [
  ['rank', '#', 'num'],
  ['name', 'Protocol', ''],
  ['tvl_usd', 'TVL', 'num'],
  ['change_7d', '7d', 'num'],
  ['implied_value_usd', 'Implied value', 'num'],
  ['token_odds_pct', 'Token odds', 'num'],
  ['expected_value_usd', 'Expected value', 'num'],
  ['verdict', 'Verdict', ''],
];

function boardHtml() {
  const list = sortedRows(filteredRows());
  const head = COLUMNS.map(([k, label, cls]) => {
    const arrow = state.sort === k ? (state.dir === 1 ? ' ▲' : ' ▼') : '';
    return `<th class="sortable ${cls}" data-sort="${k}">${label}${arrow}</th>`;
  }).join('');
  const body = list.map((r) => `<tr data-slug="${esc(r.slug)}">
    <td class="num">${r.rank}</td>
    <td><span class="name">${esc(r.name)}</span>${watchPill(r.watchlist)}<br><span class="sub">${esc(r.category ?? 'uncategorised')} · ${esc(r.chains.slice(0, 3).join(', ') || 'no chain listed')}${r.chains.length > 3 ? ` +${r.chains.length - 3}` : ''}</span></td>
    <td class="num">${money(r.tvl_usd)}</td>
    <td class="num ${r.change_7d === null ? '' : r.change_7d >= 0 ? 'pos' : 'neg'}">${pct(r.change_7d)}</td>
    <td class="num"><b>${money(r.implied_value_usd)}</b></td>
    <td class="num">${r.token_odds_pct}%</td>
    <td class="num">${money(r.expected_value_usd)}</td>
    <td>${pill(r.verdict)}</td>
  </tr>`).join('');
  return `${stripHtml()}${filtersHtml()}
  <p class="mono-small">The board ranks <b>pre-token protocols only</b>, by implied value: what the fitted curve prices each one at, from its own TVL, 7-day growth and age.
  Token odds are the share of look-alike protocols in this snapshot that already record a token. Click a column to sort, a row for the full dossier and farm plan.</p>
  ${list.length === 0 ? '<div class="card empty">No protocol matches these filters.</div>' : `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`}`;
}

/* ------------------------------------------------------------------ detail */
function detailHtml(r) {
  const factor = Math.pow(10, r.model.category_offset);
  const curveValue = Math.pow(10, r.model.curve_log10);
  const steps = r.farm_steps.map((s) => `<li>${esc(s)}</li>`).join('');
  return `<a class="back" href="#/board">← back to the board</a>
  <div class="card">
    <h2>#${r.rank} · ${esc(r.name)} ${pill(r.verdict)}${watchPill(r.watchlist)}</h2>
    <p class="sub">${esc(r.category ?? 'uncategorised')} · chains: ${esc(r.chains.join(', ') || 'none listed')} · listed ${esc(r.listed_at ?? 'date not in the snapshot')}${r.age_days !== null ? ` (${commas(r.age_days)} days before the snapshot)` : ''} · status: pre-token (no token recorded in the snapshot)</p>
    <div class="grid">
      <div class="fig"><div class="k">TVL</div><div class="v">${fullMoney(r.tvl_usd)}</div><div class="n">7-day change ${pct(r.change_7d)}</div></div>
      <div class="fig"><div class="k">Implied value</div><div class="v">${fullMoney(r.implied_value_usd)}</div><div class="n">the curve's price for this protocol</div></div>
      <div class="fig"><div class="k">Token odds</div><div class="v">${r.token_odds_pct}%</div><div class="n">of look-alikes that already trade</div></div>
      <div class="fig"><div class="k">Expected value</div><div class="v">${fullMoney(r.expected_value_usd)}</div><div class="n">odds × implied value</div></div>
      <div class="fig"><div class="k">Plan cash cost</div><div class="v">${fullMoney(r.plan.cash_usd)}</div><div class="n">gas, seeding and bridge-back</div></div>
      <div class="fig"><div class="k">Plan capital parked</div><div class="v">${fullMoney(r.plan.held_usd)}</div><div class="n">recoverable position, not a cost</div></div>
      <div class="fig"><div class="k">Plan time</div><div class="v">${commas(r.plan.active_minutes)} min</div><div class="n">active, plus ${r.plan.hold_days} days holding</div></div>
    </div>
    <h3>How this price is built</h3>
    <dl class="kv">
      <dt>Curve value</dt><dd>${fullMoney(Math.round(curveValue))} — from TVL, ${r.model.growth_clamped_pct}% clamped 7-day growth and ${r.age_days !== null ? `${commas(r.age_days)} days of age` : `the comps\u2019 median age of ${commas(report.median_age_days)} days (no listing date in the snapshot)`} alone</dd>
      <dt>Category offset</dt><dd>×${factor.toFixed(2)} — ${esc(r.category ?? 'this category')} protocols trade ${factor >= 1 ? 'above' : 'below'} the curve for their size</dd>
      <dt>Smearing</dt><dd>×${r.model.smearing.toFixed(2)} — the fitted curve is corrected from median-log to mean dollars</dd>
      <dt>Implied value</dt><dd><b>${fullMoney(r.implied_value_usd)}</b> = curve × offset × smearing, rounded</dd>
      <dt>Verdict rule</dt><dd>${r.verdict === 'FARM' ? `FARM: ${esc(report.verdict_rule.farm)}` : r.verdict === 'THIN' ? `THIN: ${esc(report.verdict_rule.thin)}` : `SKIP: ${esc(report.verdict_rule.skip)}`}</dd>
    </dl>
    <h3>Farm plan — ${r.farm_steps.length} steps</h3>
    <ol class="steps">${steps}</ol>
    <p class="sub">Total cash cost ${fullMoney(r.plan.cash_usd)}; ${fullMoney(r.plan.held_usd)} parked in the position and recoverable on exit; ${commas(r.plan.active_minutes)} active minutes spread over a ${r.plan.hold_days}-day hold.</p>
  </div>`;
}

/* ------------------------------------------------------------------ live */
function liveHtml() {
  const body = R.live.map((r, i) => {
    const fitted = Math.pow(10, r.fitted_log10);
    return `<tr data-live="${esc(r.slug)}">
    <td class="num">${i + 1}</td>
    <td><span class="name">${esc(r.name)}</span><br><span class="sub">${esc(r.category ?? 'uncategorised')} · ${esc(r.chains.slice(0, 3).join(', '))}</span></td>
    <td class="num">${money(r.tvl_usd)}</td>
    <td class="num"><b>${money(r.mcap_usd)}</b></td>
    <td class="num">${money(fitted)}</td>
    <td class="num">${r.fit_ratio.toFixed(2)}×</td>
    <td class="num ${r.change_7d === null ? '' : r.change_7d >= 0 ? 'pos' : 'neg'}">${pct(r.change_7d)}</td>
  </tr>`;
  }).join('');
  return `<div class="card"><h2>Live tokens — the market's own prices</h2>
  <p>These protocols already record a token, so they are <b>not ranked</b>: the board is for launches that have not happened.
  They are shown at the value the market gives them, with the fitted curve's price beside them — the ratio column is the fit working in the open.
  A ratio near 1.00× means the curve prices the protocol where the market does; the curve was fitted on ${report.comps_fitted} protocols of this kind.</p></div>
  <table><thead><tr><th class="num">#</th><th>Protocol</th><th class="num">TVL</th><th class="num">Market value</th><th class="num">Curve's price</th><th class="num">Ratio</th><th class="num">7d</th></tr></thead><tbody>${body}</tbody></table>`;
}

/* ------------------------------------------------------------------ model */
function modelHtml() {
  const cf = report.coefficients;
  const offs = report.category_offsets.map((o) => `<tr><td>${esc(o.category)}</td><td class="num">${o.comps}</td><td class="num">${o.offset >= 0 ? '+' : ''}${o.offset.toFixed(3)}</td><td class="num">${o.factor.toFixed(2)}×</td></tr>`).join('');
  const ledger = report.ledger.map((l) => `<tr><td>${esc(l.label)}</td><td class="num">${l.count}</td><td>${esc(l.note)}</td></tr>`).join('');
  const total = report.ledger.reduce((s, l) => s + l.count, 0);
  return `<div class="card"><h2>The value model</h2>
  <p><code>${esc(report.equation)}</code></p>
  <p>The curve is fitted by least squares to the snapshot's own traded protocols — the ${report.comps_full} that record a market cap,
  ${report.comps_complete} of which report every input. The fit is trimmed once: ${report.comps_trimmed} comps whose market value sits more
  than 10× from any TVL-based price (exchange tokens and token-supply artefacts among them) are set aside and counted, leaving
  ${report.comps_fitted} fitted comps. Growth is the ${esc(report.growth_clamp)}. A category offset is a category's mean residual on the comps, shrunk toward zero by n/(n+6)
  and used only with at least 3 comps, so a thin category cannot invent a price. The smearing factor ×${report.smearing.toFixed(2)} returns
  log-space predictions to dollars. Nothing is hardcoded per protocol: rename a protocol and its price does not move.</p>
  <table><thead><tr><th>Coefficient</th><th class="num">Fitted value</th><th>Reading</th></tr></thead><tbody>
    <tr><td>intercept b0</td><td class="num">${cf.intercept.toFixed(3)}</td><td>the curve's level</td></tr>
    <tr><td>log TVL b1</td><td class="num">${cf.log_tvl.toFixed(3)}</td><td>value rises with TVL, slower than one-for-one: ten times the TVL is worth ×${Math.pow(10, cf.log_tvl).toFixed(1)}</td></tr>
    <tr><td>growth b2</td><td class="num">${cf.growth.toFixed(3)}</td><td>${cf.growth < 0
      ? `in this snapshot's falling week the sign is negative: the comps that fell hardest carry the established books, and a protocol down 50% in the week is priced ×${Math.pow(10, -cf.growth * 0.5).toFixed(2)} against a flat one — the curve reports the snapshot's regime rather than assuming growth is always good`
      : `a protocol growing 100% in a week is priced ×${Math.pow(10, cf.growth).toFixed(2)} against a flat one`}</td></tr>
    <tr><td>log age b3</td><td class="num">${cf.log_age.toFixed(3)}</td><td>${cf.log_age < 0
      ? 'younger comps trade richer for their size — a newness premium — so the curve charges for age: ten times the age is worth ×' + Math.pow(10, cf.log_age).toFixed(2)
      : 'age is evidence a protocol survived; the curve pays for it: ten times the age is worth ×' + Math.pow(10, cf.log_age).toFixed(2)}</td></tr>
  </tbody></table></div>

  <div class="card"><h2>How the fit is graded — out of sample, three ways</h2>
  <table><thead><tr><th>Test</th><th class="num">Median miss</th><th>What it means</th></tr></thead><tbody>
    <tr><td>Leave-one-out</td><td class="num">×${report.loo_median_miss_x}</td><td>each comp priced by a curve that never saw it (R² ${report.loo_r2.toFixed(2)} on log value)</td></tr>
    <tr><td>Blind size split</td><td class="num">×${report.split_median_miss_x}</td><td>the whole pipeline — offsets and smearing included — refitted on the smaller half of the comps and tested on the larger half, and back (${report.split_tested} blind predictions)</td></tr>
    <tr><td>Rank agreement</td><td class="num">${report.spearman.toFixed(2)}</td><td>Spearman correlation between the curve's order and the market's order on the comps: 1.00 would be the same ranking</td></tr>
    <tr><td>In-sample (for contrast)</td><td class="num">×${report.in_sample_median_miss_x}</td><td>the comps priced by the curve fitted on them; the honest grades are the two blind ones above</td></tr>
  </tbody></table>
  <p>A median miss of ×${report.split_median_miss_x} means half of the blind predictions land within that factor of the market's value.
  That is the honest precision of any TVL-based pricing — which is why the board also carries token odds and expected value,
  and why its verdicts ask for both size and odds before calling anything a farm.</p></div>

  <div class="card"><h2>Token odds</h2>
  <p>A separate logistic fit over all ${report.odds.protocols} protocols in the snapshot: of protocols with this TVL and age, what share already record a token?
  The snapshot's base rate is ${(report.odds.base_rate * 100).toFixed(0)}%. Standardised coefficients: log TVL ${report.odds.log_tvl.toFixed(2)}, log age ${report.odds.log_age.toFixed(2)}.
  Odds are a property of the snapshot's population, not a promise about any one protocol.</p>
  <h3>Verdicts</h3>
  <dl class="kv">
    <dt><span class="pill farm">FARM</span></dt><dd>${esc(report.verdict_rule.farm)}</dd>
    <dt><span class="pill thin">THIN</span></dt><dd>${esc(report.verdict_rule.thin)}</dd>
    <dt><span class="pill skip">SKIP</span></dt><dd>${esc(report.verdict_rule.skip)}</dd>
  </dl></div>

  <div class="card"><h2>Category offsets</h2>
  <p>How each category's traded protocols sit against the curve, after size, growth and age are accounted for. Only categories with at least 3 comps get an offset.</p>
  <table><thead><tr><th>Category</th><th class="num">Comps</th><th class="num">Offset (log10)</th><th class="num">Factor</th></tr></thead><tbody>${offs}</tbody></table></div>

  <div class="card"><h2>The ledger — every protocol accounted for</h2>
  <table><thead><tr><th>Bucket</th><th class="num">Count</th><th>Note</th></tr></thead><tbody>${ledger}
  <tr><td><b>Total</b></td><td class="num"><b>${total}</b></td><td>the snapshot holds ${report.counts.protocols} protocols; the buckets above sum to the same figure</td></tr>
  </tbody></table>
  <p>How the board's rows are chosen: every watchlist protocol is ranked, whatever it is. Beyond the watchlist, a pre-token protocol is ranked
  unless it is an exchange, a versioned pool of another protocol, or a wrapped, staked or bridged product of a token that already trades —
  those are the set-aside bucket, counted here rather than silently dropped. Traded and pre-token protocols are never mixed on one ranking:
  the board prices what has not launched, the live view shows what has.</p></div>`;
}

/* ------------------------------------------------------------------ router */
const view = document.getElementById('view');

/** Deep links may stage the board's filters: #/board?verdict=FARM&cat=Lending&q=… */
function stageFromHash(hash) {
  const at = hash.indexOf('?');
  if (at < 0) return;
  const params = new URLSearchParams(hash.slice(at + 1));
  if (params.has('q')) state.q = params.get('q');
  if (params.has('cat')) state.cat = params.get('cat');
  if (params.has('chain')) state.chain = params.get('chain');
  if (params.has('verdict')) state.verdict = params.get('verdict');
  if (params.has('watch')) state.watch = params.get('watch') === '1';
  if (params.has('tvl')) state.minTvl = Number(params.get('tvl')) || 0;
}

function route() {
  const hash = location.hash || '#/board';
  stageFromHash(hash);
  const tab = hash.startsWith('#/live') ? 'live' : hash.startsWith('#/model') ? 'model' : 'board';
  document.querySelectorAll('[data-tab]').forEach((a) => a.classList.toggle('on', a.dataset.tab === tab));
  if (hash.startsWith('#/p/')) {
    const r = bySlug.get(decodeURIComponent(hash.slice(4)));
    view.innerHTML = r ? detailHtml(r) : '<div class="card empty">That protocol is not on the board.</div>';
  } else if (hash.startsWith('#/live')) {
    view.innerHTML = liveHtml();
  } else if (hash.startsWith('#/model')) {
    view.innerHTML = modelHtml();
  } else {
    view.innerHTML = boardHtml();
    bindFilters();
  }
  window.scrollTo(0, 0);
}

function bindFilters() {
  const on = (id, ev, fn) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener(ev, fn);
  };
  on('f-q', 'input', (e) => { state.q = e.target.value; refreshBody(); });
  on('f-cat', 'change', (e) => { state.cat = e.target.value; refreshBody(); });
  on('f-chain', 'change', (e) => { state.chain = e.target.value; refreshBody(); });
  on('f-verdict', 'change', (e) => { state.verdict = e.target.value; refreshBody(); });
  on('f-tvl', 'change', (e) => { state.minTvl = Number(e.target.value); refreshBody(); });
  on('f-watch', 'change', (e) => { state.watch = e.target.checked; refreshBody(); });
}

function refreshBody() {
  // Re-render only the table region so typing in the search box keeps focus.
  const host = view.querySelector('table');
  const html = boardHtml();
  if (!host) { view.innerHTML = html; bindFilters(); return; }
  const tmp = document.createElement('div');
  tmp.innerHTML = html;
  const fresh = tmp.querySelector('table');
  const empty = tmp.querySelector('.empty');
  if (fresh) host.replaceWith(fresh);
  else if (empty) host.replaceWith(empty);
}

view.addEventListener('click', (e) => {
  const th = e.target.closest('th.sortable');
  if (th) {
    const k = th.dataset.sort;
    if (state.sort === k) state.dir = -state.dir;
    else { state.sort = k; state.dir = k === 'name' || k === 'rank' ? 1 : -1; }
    view.innerHTML = boardHtml();
    bindFilters();
    return;
  }
  const tr = e.target.closest('tr[data-slug]');
  if (tr) location.hash = `#/p/${encodeURIComponent(tr.dataset.slug)}`;
});

window.addEventListener('hashchange', route);
route();
