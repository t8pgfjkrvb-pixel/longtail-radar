// LongTail Radar — static demo build.
// Same UI and scoring as the Node build, but the browser talks directly to
// the data sources (no server): CoinGecko onchain data via the
// GeckoTerminal API, CoinGecko trending (best-effort, degrades gracefully
// without an API key), and the Solana public RPC (read-only).
// Rate-limit friendly: responses are cached in localStorage with the same
// TTLs the Node build used, sparkline requests are batched and back off on
// HTTP 429, and the leaderboard renders immediately while sparklines fill in.
'use strict';

const { scorePool, cohortStats, buildRecap } = window.LongTailScore;

const GT = 'https://api.geckoterminal.com/api/v2';
const CG = 'https://api.coingecko.com/api/v3';
// Solana public RPCs: api.mainnet-beta.solana.com answers server-side
// requests but returns 403 to browser origins, so the static build tries
// publicnode first (verified: getBalance works from a browser origin) and
// falls back to mainnet-beta. getTokenAccountsByOwner is blocked by free
// public endpoints from browsers; loadWallet degrades gracefully then.
const RPC_ENDPOINTS = [
  'https://solana-rpc.publicnode.com',
  'https://api.mainnet-beta.solana.com',
];

const $ = s => document.querySelector(s);
let DATA = null;
let FILTER = 'all';

const fmt$ = v => v >= 1e6 ? '$' + (v / 1e6).toFixed(2) + 'M' : v >= 1e3 ? '$' + (v / 1e3).toFixed(1) + 'k' : '$' + Math.round(v);
const fmtAge = h => h < 1 ? Math.round(h * 60) + 'm' : h < 48 ? h.toFixed(1) + 'h' : (h / 24).toFixed(1) + 'd';
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ---------- cache (localStorage, stale-on-error like the Node build) ---------- */
const memCache = new Map();
function cacheGet(key, ttlMs) {
  const hit = memCache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.data;
  try {
    const raw = localStorage.getItem('ltr:' + key);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Date.now() - parsed.at < ttlMs) { memCache.set(key, parsed); return parsed.data; }
    }
  } catch { /* storage unavailable: memory cache only */ }
  return null;
}
function cacheStale(key) {
  const hit = memCache.get(key);
  if (hit) return hit.data;
  try {
    const raw = localStorage.getItem('ltr:' + key);
    if (raw) return JSON.parse(raw).data;
  } catch { /* ignore */ }
  return null;
}
function cacheSet(key, data) {
  const entry = { at: Date.now(), data };
  memCache.set(key, entry);
  try { localStorage.setItem('ltr:' + key, JSON.stringify(entry)); } catch { /* quota: memory only */ }
}
async function cached(key, ttlMs, loader) {
  const fresh = cacheGet(key, ttlMs);
  if (fresh !== null) return fresh;
  try {
    const data = await loader();
    cacheSet(key, data);
    return data;
  } catch (e) {
    const stale = cacheStale(key);
    if (stale !== null) return stale; // stale-on-error
    throw e;
  }
}

/* ---------- HTTP helpers ---------- */
async function getJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) {
    const err = new Error(`${url} -> HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- radar data (mirrors server loadRadar) ---------- */
function normalizePool(p) {
  const a = p.attributes || {};
  const baseId = (p.relationships && p.relationships.base_token && p.relationships.base_token.data && p.relationships.base_token.data.id) || '';
  return {
    address: a.address,
    name: a.name || 'Unknown pool',
    mint: baseId.replace(/^solana_/, ''),
    dex: (p.relationships && p.relationships.dex && p.relationships.dex.data && p.relationships.dex.data.id) || '',
    priceUsd: parseFloat(a.base_token_price_usd) || 0,
    createdAt: a.pool_created_at,
    attrs: a,
    spark: [],
  };
}

function finalizeRadar(rawPools) {
  const pools = rawPools.map(n => {
    const s = scorePool({ ...n.attrs, _spark: n.spark });
    const { attrs, ...rest } = n;
    return { ...rest, ...s };
  });
  pools.sort((a, b) => b.score - a.score);
  const cohorts = cohortStats(pools);
  return {
    updatedAt: new Date().toISOString(),
    source: 'CoinGecko onchain data (GeckoTerminal API)',
    pools,
    cohorts,
    recap: buildRecap(pools, cohorts),
    totals: {
      tracked: pools.length,
      fresh24h: pools.filter(p => p.metrics.ageHours < 24).length,
      gradeF: pools.filter(p => p.score < 30).length,
      totalLiquidity: Math.round(pools.reduce((s, p) => s + p.metrics.liquidityUsd, 0)),
    },
  };
}

async function fetchSpark(pool) {
  const o = await cached(`ohlcv:${pool.address}`, 600000, () =>
    getJson(`${GT}/networks/solana/pools/${pool.address}/ohlcv/hour?aggregate=1&limit=24`));
  const list = (o.data && o.data.attributes && o.data.attributes.ohlcv_list) || [];
  return list.map(c => c[4]).reverse();
}

// Fill sparklines progressively: batches of 10 like the Node build, with a
// longer pause and one backoff-retry on HTTP 429 (GeckoTerminal free tier is
// ~30 calls/min). Pools whose sparkline cannot be fetched keep the neutral
// drawdown half-score, exactly as the Node build treats a failed fetch.
async function fillSparks(rawPools, onProgress) {
  let done = 0;
  for (let i = 0; i < rawPools.length; i += 10) {
    const batch = rawPools.slice(i, i + 10);
    await Promise.all(batch.map(async n => {
      try {
        n.spark = await fetchSpark(n);
      } catch (e) {
        if (e.status === 429) {
          await sleep(6000);
          try { n.spark = await fetchSpark(n); } catch { n.spark = []; }
        } else {
          n.spark = [];
        }
      }
      done++;
    }));
    if (onProgress) onProgress(done, rawPools.length);
    if (i + 10 < rawPools.length) await sleep(1200);
  }
}

async function loadRadarLists() {
  // Cached per page (90s TTL, stale-on-error) like the Node build's radar
  // cache, so a rate-limited refresh still renders the last good lists.
  const pages = await Promise.all([
    cached('list:trending:1', 90000, () => getJson(`${GT}/networks/solana/trending_pools?page=1`)),
    cached('list:trending:2', 90000, () => getJson(`${GT}/networks/solana/trending_pools?page=2`)),
    cached('list:new:1', 90000, () => getJson(`${GT}/networks/solana/new_pools?page=1`)),
    cached('list:new:2', 90000, () => getJson(`${GT}/networks/solana/new_pools?page=2`)),
  ]);
  const byAddr = new Map();
  for (const p of pages.flatMap(d => d.data || [])) {
    const n = normalizePool(p);
    if (n.address && !byAddr.has(n.address)) byAddr.set(n.address, n);
  }
  return [...byAddr.values()];
}

async function loadTrendingCoins() {
  // No API key in the static build: CoinGecko may rate-limit (429) or the
  // request may fail; callers degrade to a note and keep GeckoTerminal data.
  const d = await getJson(`${CG}/search/trending`);
  return (d.coins || []).slice(0, 7).map(c => ({
    name: c.item.name, symbol: c.item.symbol, rank: c.item.market_cap_rank,
    thumb: c.item.thumb,
  }));
}

/* ---------- wallet check (mirrors server loadWallet) ---------- */
async function rpc(method, params) {
  let lastErr = null;
  for (const endpoint of RPC_ENDPOINTS) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const d = await res.json();
      if (d.error) throw new Error(d.error.message || 'RPC error');
      return d.result;
    } catch (e) {
      lastErr = e; // try next endpoint
    }
  }
  throw lastErr || new Error('RPC unavailable');
}

async function loadWallet(address) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) throw new Error('Invalid Solana address');
  if (!DATA) throw new Error('Pool data is still loading — try again in a few seconds.');
  const bal = await rpc('getBalance', [address]);
  let tokenAccounts = null;
  try {
    tokenAccounts = await rpc('getTokenAccountsByOwner', [address, { programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' }, { encoding: 'jsonParsed' }]);
  } catch {
    // Free public RPCs block getTokenAccountsByOwner from browser origins.
    // Show the SOL balance and say so plainly instead of failing the panel.
    return {
      address,
      solBalance: (bal.value || 0) / 1e9,
      holdings: [],
      trackedValueUsd: 0,
      atRiskValueUsd: 0,
      atRiskShare: 0,
      holdingsUnavailable: true,
      note: 'SOL balance read live via public RPC. Token holdings could not be read: free public RPC endpoints block the holdings call from browsers. The Node build of LongTail Radar runs this check server-side and returns full holdings.',
    };
  }
  const byMint = new Map(DATA.pools.map(p => [p.mint, p]));
  const holdings = (tokenAccounts.value || [])
    .map(t => {
      const info = t.account.data.parsed.info;
      const amount = info.tokenAmount.uiAmount || 0;
      const pool = byMint.get(info.mint);
      return {
        mint: info.mint,
        amount,
        tracked: !!pool,
        poolName: pool ? pool.name : null,
        score: pool ? pool.score : null,
        grade: pool ? pool.grade : null,
        estValueUsd: pool ? Math.round(amount * pool.priceUsd * 100) / 100 : null,
      };
    })
    .filter(h => h.amount > 0)
    .sort((a, b) => (Number(b.tracked) - Number(a.tracked)) || ((b.estValueUsd || 0) - (a.estValueUsd || 0)));
  const trackedValue = holdings.reduce((s, h) => s + (h.estValueUsd || 0), 0);
  const atRiskValue = holdings.filter(h => h.score !== null && h.score < 45).reduce((s, h) => s + (h.estValueUsd || 0), 0);
  return {
    address,
    solBalance: (bal.value || 0) / 1e9,
    holdings,
    trackedValueUsd: Math.round(trackedValue * 100) / 100,
    atRiskValueUsd: Math.round(atRiskValue * 100) / 100,
    atRiskShare: trackedValue > 0 ? Math.round((atRiskValue / trackedValue) * 100) : 0,
    note: 'Read-only check via Solana public RPC. Values use tracked pool prices; untracked tokens show no estimate.',
  };
}

/* ---------- page load & rendering (same UI as the Node build) ---------- */
async function load() {
  $('#updatedAt').textContent = 'loading pools…';
  const trendingPromise = cached('trending', 300000, loadTrendingCoins).catch(() => null);
  const rawPools = await loadRadarLists();
  DATA = finalizeRadar(rawPools);
  const trending = await trendingPromise;
  render(trending);
  // Progressive sparkline fill, then re-score with drawdown data and re-render.
  $('#updatedAt').textContent = `LIVE · loading 24h trends 0/${rawPools.length}…`;
  await fillSparks(rawPools, (done, total) => {
    $('#updatedAt').textContent = `LIVE · loading 24h trends ${done}/${total}…`;
  });
  DATA = finalizeRadar(rawPools);
  render(trending);
}

function render(trending) {
  const t = DATA.totals;
  $('#updatedAt').textContent = 'LIVE · updated ' + new Date(DATA.updatedAt).toLocaleTimeString();
  $('#kpis').innerHTML = [
    [t.tracked, 'Pools tracked'],
    [t.fresh24h, 'Launched <24h'],
    [fmt$(t.totalLiquidity), 'Liquidity tracked'],
    [t.gradeF, 'Grade F (score <30)'],
  ].map(([v, l]) => `<div class="kpi"><div class="v">${v}</div><div class="l">${l}</div></div>`).join('');

  drawCohorts(DATA.cohorts);
  $('#cohortTable').innerHTML = '<table><thead><tr><th>Age</th><th>Pools</th><th>Surviving ≥$10k</th><th>Median liquidity</th><th>Median score</th></tr></thead><tbody>' +
    DATA.cohorts.map(c => `<tr><td>${c.label}</td><td>${c.count}</td><td>${c.surviving} (${c.survivalRate}%)</td><td>${fmt$(c.medianLiquidity)}</td><td>${c.medianScore}</td></tr>`).join('') +
    '</tbody></table>';

  $('#recap').textContent = DATA.recap;
  $('#trending').innerHTML = trending && trending.length
    ? trending.map(c => `<span>#${c.rank || '—'} ${esc(c.name)} (${esc(c.symbol)})</span>`).join('')
    : '<span>CoinGecko trending unavailable right now (static demo runs without an API key and may be rate-limited). Pool data above is live GeckoTerminal data and is unaffected.</span>';

  renderBoard();
}

function renderBoard() {
  let pools = DATA.pools;
  if (FILTER === 'fresh') pools = pools.filter(p => p.metrics.ageHours < 24);
  if (FILTER === 'risk') pools = pools.filter(p => p.score < 30);
  $('#board tbody').innerHTML = pools.map((p, i) => {
    const m = p.metrics;
    const d = m.priceChange24;
    return `<tr data-addr="${p.address}">
      <td>${i + 1}</td>
      <td><div class="poolname">${esc(p.name)}</div><div class="pooldex">${esc(p.dex || '')} · ${p.address.slice(0, 4)}…${p.address.slice(-4)}</div></td>
      <td><span class="score"><span class="grade g${p.grade}">${p.grade}</span>${p.score}</span></td>
      <td>${sparkSvg(p.spark)}</td>
      <td>${fmt$(m.liquidityUsd)}</td>
      <td>${fmt$(m.volume24Usd)}</td>
      <td>${m.volLiqRatio}</td>
      <td>${m.buys24} / ${m.sells24}</td>
      <td class="${d >= 0 ? 'pos' : 'neg'}">${d >= 0 ? '+' : ''}${d}%</td>
      <td>${fmtAge(m.ageHours)}</td>
      <td>${p.flags.length ? p.flags.slice(0, 2).map(f => `<span class="flag">${esc(f)}</span>`).join('') : '<span class="noflag">none</span>'}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="11">No pools match this filter right now.</td></tr>';
  document.querySelectorAll('#board tbody tr[data-addr]').forEach(tr =>
    tr.addEventListener('click', () => openPool(tr.dataset.addr)));
}

function sparkSvg(points) {
  if (!points || points.length < 2) return '<span class="noflag">—</span>';
  const min = Math.min(...points), max = Math.max(...points), range = max - min || 1;
  const pts = points.map((v, i) => `${(i / (points.length - 1)) * 86},${22 - ((v - min) / range) * 20}`).join(' ');
  const up = points[points.length - 1] >= points[0];
  return `<svg width="88" height="24"><polyline points="${pts}" fill="none" stroke="${up ? '#2ee6a8' : '#f87171'}" stroke-width="1.8"/></svg>`;
}

function drawCohorts(cohorts) {
  const c = $('#cohortChart'), ctx = c.getContext('2d');
  const W = c.width, H = c.height;
  ctx.clearRect(0, 0, W, H);
  const maxRate = 100, bw = W / cohorts.length;
  cohorts.forEach((co, i) => {
    const h = (co.survivalRate / maxRate) * (H - 60);
    const x = i * bw + bw * 0.22, y = H - 34 - h;
    const grad = ctx.createLinearGradient(0, y, 0, H - 34);
    grad.addColorStop(0, '#2ee6a8'); grad.addColorStop(1, '#0ea5e9');
    ctx.fillStyle = grad;
    ctx.beginPath(); ctx.roundRect(x, y, bw * 0.56, h, 6); ctx.fill();
    ctx.fillStyle = '#e8eef7'; ctx.font = 'bold 15px system-ui'; ctx.textAlign = 'center';
    ctx.fillText(co.survivalRate + '%', x + bw * 0.28, y - 8);
    ctx.fillStyle = '#8fa3bd'; ctx.font = '12px system-ui';
    ctx.fillText(co.label, x + bw * 0.28, H - 14);
    ctx.fillText('n=' + co.count, x + bw * 0.28, H - 2);
  });
}

async function openPool(addr) {
  const p = DATA.pools.find(x => x.address === addr);
  if (!p) return;
  const m = p.metrics;
  const partRows = [
    ['Liquidity depth', p.parts.liquidity, 25],
    ['Liquidity/FDV sanity', p.parts.sanity, 20],
    ['Trading activity', p.parts.activity, 20],
    ['Buy pressure', p.parts.pressure, 15],
    ['Price stability', p.parts.stability, 10],
    ['Maturity', p.parts.maturity, 10],
  ].map(([l, v, max]) => `<div class="barRow"><span>${l}</span><div class="bar"><i style="width:${(v / max) * 100}%"></i></div><b>${v}/${max}</b></div>`).join('');
  $('#drawerBody').innerHTML = `
    <h2 style="margin:0 40px 4px 0">${esc(p.name)} <span class="grade g${p.grade}">${p.grade}</span> ${p.score}/100</h2>
    <p class="sub">${esc(p.dex || '')} · pool ${p.address} · launched ${fmtAge(m.ageHours)} ago</p>
    <div class="statgrid">
      <div class="stat"><div class="v">${fmt$(m.liquidityUsd)}</div><div class="l">Liquidity</div></div>
      <div class="stat"><div class="v">${fmt$(m.volume24Usd)}</div><div class="l">Volume 24h</div></div>
      <div class="stat"><div class="v">${fmt$(m.fdvUsd)}</div><div class="l">FDV</div></div>
      <div class="stat"><div class="v">${m.buyShare}</div><div class="l">Buy share 24h</div></div>
      <div class="stat"><div class="v ${m.priceChange24 >= 0 ? 'pos' : 'neg'}">${m.priceChange24 >= 0 ? '+' : ''}${m.priceChange24}%</div><div class="l">Price Δ24h</div></div>
    </div>
    <h3>Price — last 30 days (daily)</h3>
    <canvas id="ohlcvChart" width="860" height="240"></canvas>
    <h3>Score breakdown</h3>${partRows}
    <h3>Risk flags</h3>
    <p>${p.flags.length ? p.flags.map(f => `<span class="flag">${esc(f)}</span>`).join(' ') : '<span class="noflag">No major flags from the model.</span>'}</p>
    <p class="sub">Token mint: ${p.mint || '—'} · Data: CoinGecko onchain (GeckoTerminal). Not financial advice.</p>`;
  $('#drawer').classList.remove('hidden');
  try {
    const data = await cached(`ohlcv7d:${addr}`, 300000, () =>
      getJson(`${GT}/networks/solana/pools/${addr}/ohlcv/day?aggregate=1&limit=30`));
    const list = (data.data && data.data.attributes && data.data.attributes.ohlcv_list) || [];
    drawCandles(list.map(c => ({ t: c[0], o: c[1], h: c[2], l: c[3], c: c[4], v: c[5] })).reverse());
  } catch { /* chart stays empty */ }
}

function drawCandles(candles) {
  const c = $('#ohlcvChart'); if (!c || !candles.length) return;
  const ctx = c.getContext('2d'), W = c.width, H = c.height;
  ctx.clearRect(0, 0, W, H);
  const closes = candles.map(x => x.c);
  const min = Math.min(...closes), max = Math.max(...closes), range = max - min || 1;
  const step = W / candles.length;
  candles.forEach((k, i) => {
    const x = i * step + step / 2;
    const y = v => H - 16 - ((v - min) / range) * (H - 36);
    ctx.strokeStyle = k.c >= k.o ? '#2ee6a8' : '#f87171';
    ctx.fillStyle = ctx.strokeStyle;
    ctx.beginPath(); ctx.moveTo(x, y(k.h)); ctx.lineTo(x, y(k.l)); ctx.stroke();
    const top = y(Math.max(k.o, k.c)), bot = y(Math.min(k.o, k.c));
    ctx.fillRect(x - Math.max(2, step * 0.3), top, Math.max(4, step * 0.6), Math.max(2, bot - top));
  });
  ctx.fillStyle = '#8fa3bd'; ctx.font = '12px system-ui';
  ctx.fillText('high ' + max.toPrecision(4), 8, 16);
  ctx.fillText('low ' + min.toPrecision(4), 8, H - 4);
}

async function checkWallet() {
  const addr = $('#walletInput').value.trim();
  const out = $('#walletOut');
  if (!addr) { out.innerHTML = '<p class="err">Paste a Solana wallet address first.</p>'; return; }
  out.innerHTML = '<p class="sub">Reading wallet via Solana RPC…</p>';
  try {
    const d = await loadWallet(addr);
    const shown = d.holdings.slice(0, 12);
    const moreNote = d.holdings.length > shown.length ? `<p class="sub">…and ${d.holdings.length - shown.length} more holdings outside the tracked pool set.</p>` : '';
    const rows = shown.map(h => `<div class="holding">
      <span>${h.poolName ? esc(h.poolName) : 'Untracked token'} <span class="pooldex">${h.mint.slice(0, 4)}…${h.mint.slice(-4)}</span></span>
      <span>${h.amount} ${h.estValueUsd !== null ? '· ~$' + h.estValueUsd : ''} ${h.grade ? `<span class="grade g${h.grade}">${h.grade}</span> ${h.score}` : ''}</span>
    </div>`).join('');
    out.innerHTML = `
      <div class="statgrid">
        <div class="stat"><div class="v">${d.solBalance.toFixed(4)} SOL</div><div class="l">SOL balance</div></div>
        <div class="stat"><div class="v">$${d.trackedValueUsd}</div><div class="l">Tracked long-tail value</div></div>
        <div class="stat"><div class="v ${d.atRiskShare >= 50 ? 'neg' : ''}">${d.atRiskShare}%</div><div class="l">In grade C/D/F pools</div></div>
      </div>
      ${rows || (d.holdingsUnavailable ? '' : '<p class="sub">No SPL token holdings found for this wallet.</p>')}${moreNote}
      <p class="sub">${esc(d.note)}</p>`;
  } catch (e) {
    out.innerHTML = `<p class="err">${esc(e.message)}</p>`;
  }
}

document.querySelectorAll('.chip').forEach(ch => ch.addEventListener('click', () => {
  document.querySelectorAll('.chip').forEach(x => x.classList.remove('active'));
  ch.classList.add('active');
  FILTER = ch.dataset.filter;
  renderBoard();
}));
$('#refreshBtn').addEventListener('click', () => load().catch(showLoadError));
$('#copyRecap').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('#recap').textContent);
  $('#copyRecap').textContent = 'Copied ✓';
  setTimeout(() => $('#copyRecap').textContent = 'Copy recap', 1600);
});
$('#walletBtn').addEventListener('click', checkWallet);
$('#drawerClose').addEventListener('click', () => $('#drawer').classList.add('hidden'));
$('#drawer').addEventListener('click', e => { if (e.target.id === 'drawer') $('#drawer').classList.add('hidden'); });

function showLoadError(e) {
  $('#updatedAt').textContent = 'data load failed';
  $('#recap').textContent = 'Failed to load live data: ' + e.message +
    '\nThe GeckoTerminal API may be rate-limiting this browser right now. Wait a minute and press Refresh — cached data, if any, is shown automatically.';
}
load().catch(showLoadError);
