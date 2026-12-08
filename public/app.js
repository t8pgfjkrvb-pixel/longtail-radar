const $ = s => document.querySelector(s);
let DATA = null;
let FILTER = 'all';

const fmt$ = v => v >= 1e6 ? '$' + (v / 1e6).toFixed(2) + 'M' : v >= 1e3 ? '$' + (v / 1e3).toFixed(1) + 'k' : '$' + Math.round(v);
const fmtAge = h => h < 1 ? Math.round(h * 60) + 'm' : h < 48 ? h.toFixed(1) + 'h' : (h / 24).toFixed(1) + 'd';
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function load() {
  $('#updatedAt').textContent = 'loading…';
  const [radar, trending] = await Promise.all([
    fetch('/api/radar').then(r => r.json()),
    fetch('/api/trending').then(r => r.json()).catch(() => []),
  ]);
  DATA = radar;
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
  $('#trending').innerHTML = (trending || []).map(c =>
    `<span>#${c.rank || '—'} ${esc(c.name)} (${esc(c.symbol)})</span>`).join('') || '<span>unavailable</span>';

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
    const d = await fetch(`/api/pool/${addr}/ohlcv`).then(r => r.json());
    drawCandles(d.candles || []);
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
    const d = await fetch(`/api/wallet/${addr}`).then(async r => {
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'request failed');
      return j;
    });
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
      ${rows || '<p class="sub">No SPL token holdings found for this wallet.</p>'}${moreNote}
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
$('#refreshBtn').addEventListener('click', load);
$('#copyRecap').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('#recap').textContent);
  $('#copyRecap').textContent = 'Copied ✓';
  setTimeout(() => $('#copyRecap').textContent = 'Copy recap', 1600);
});
$('#walletBtn').addEventListener('click', checkWallet);
$('#drawerClose').addEventListener('click', () => $('#drawer').classList.add('hidden'));
$('#drawer').addEventListener('click', e => { if (e.target.id === 'drawer') $('#drawer').classList.add('hidden'); });
load().catch(e => { $('#recap').textContent = 'Failed to load live data: ' + e.message; });
