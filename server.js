// LongTail Radar server — zero dependencies, Node >= 18 (global fetch).
// Data: CoinGecko onchain data via the GeckoTerminal API (CoinGecko's DEX
// data API). Set COINGECKO_API_KEY to use a CoinGecko Demo/Analyst key for
// the v3 trending endpoint; the app works without a key.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { scorePool, cohortStats, buildRecap } = require('./lib/score');

const PORT = process.env.PORT || 4173;
const GT = 'https://api.geckoterminal.com/api/v2';
const CG = 'https://api.coingecko.com/api/v3';
const RPC = process.env.SOLANA_RPC || 'https://api.mainnet-beta.solana.com';
const CG_KEY = process.env.COINGECKO_API_KEY || '';

const cache = new Map();
async function cached(key, ttlMs, loader) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.data;
  try {
    const data = await loader();
    cache.set(key, { at: Date.now(), data });
    return data;
  } catch (e) {
    if (hit) return hit.data; // stale-on-error
    throw e;
  }
}

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers: { accept: 'application/json', ...headers } });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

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
  };
}

async function loadRadar() {
  const pages = await Promise.all([
    getJson(`${GT}/networks/solana/trending_pools?page=1`),
    getJson(`${GT}/networks/solana/trending_pools?page=2`),
    getJson(`${GT}/networks/solana/new_pools?page=1`),
    getJson(`${GT}/networks/solana/new_pools?page=2`),
  ]);
  const byAddr = new Map();
  for (const p of pages.flatMap(d => d.data || [])) {
    const n = normalizePool(p);
    if (n.address && !byAddr.has(n.address)) byAddr.set(n.address, n);
  }
  // Hourly closes for every pool (24 points): feeds sparklines AND the
  // drawdown half of the stability score. Batched to respect rate limits.
  const rawPools = [...byAddr.values()];
  for (let i = 0; i < rawPools.length; i += 10) {
    await Promise.all(rawPools.slice(i, i + 10).map(async n => {
      try {
        const o = await cached(`ohlcv:${n.address}`, 600000, () =>
          getJson(`${GT}/networks/solana/pools/${n.address}/ohlcv/hour?aggregate=1&limit=24`));
        const list = (o.data && o.data.attributes && o.data.attributes.ohlcv_list) || [];
        n.spark = list.map(c => c[4]).reverse();
      } catch { n.spark = []; }
    }));
    if (i + 10 < rawPools.length) await new Promise(r => setTimeout(r, 350));
  }
  const pools = rawPools.map(n => {
    const s = scorePool({ ...n.attrs, _spark: n.spark });
    return { ...n, attrs: undefined, ...s };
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

async function loadTrendingCoins() {
  const headers = CG_KEY ? { 'x-cg-demo-api-key': CG_KEY } : {};
  const d = await getJson(`${CG}/search/trending`, headers);
  return (d.coins || []).slice(0, 7).map(c => ({
    name: c.item.name, symbol: c.item.symbol, rank: c.item.market_cap_rank,
    thumb: c.item.thumb,
  }));
}

async function rpc(method, params) {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const d = await res.json();
  if (d.error) throw new Error(d.error.message || 'RPC error');
  return d.result;
}

async function loadWallet(address) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) throw new Error('Invalid Solana address');
  const [bal, tokenAccounts, radar] = await Promise.all([
    rpc('getBalance', [address]),
    rpc('getTokenAccountsByOwner', [address, { programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' }, { encoding: 'jsonParsed' }]),
    cached('radar', 90000, loadRadar),
  ]);
  const byMint = new Map(radar.pools.map(p => [p.mint, p]));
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

const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const json = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  try {
    if (url.pathname === '/api/radar') return json(200, await cached('radar', 90000, loadRadar));
    if (url.pathname === '/api/trending') return json(200, await cached('trending', 300000, loadTrendingCoins));
    const ohlcvMatch = url.pathname.match(/^\/api\/pool\/([1-9A-HJ-NP-Za-km-z]+)\/ohlcv$/);
    if (ohlcvMatch) {
      const addr = ohlcvMatch[1];
      const data = await cached(`ohlcv7d:${addr}`, 300000, () =>
        getJson(`${GT}/networks/solana/pools/${addr}/ohlcv/day?aggregate=1&limit=30`));
      const list = (data.data && data.data.attributes && data.data.attributes.ohlcv_list) || [];
      return json(200, { candles: list.map(c => ({ t: c[0], o: c[1], h: c[2], l: c[3], c: c[4], v: c[5] })).reverse() });
    }
    const walletMatch = url.pathname.match(/^\/api\/wallet\/([1-9A-HJ-NP-Za-km-z]+)$/);
    if (walletMatch) return json(200, await loadWallet(walletMatch[1]));
    if (url.pathname.startsWith('/api/')) return json(404, { error: 'not found' });

    const file = url.pathname === '/' ? '/index.html' : url.pathname;
    const full = path.join(__dirname, 'public', path.normalize(file));
    if (!full.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(full)) {
      res.writeHead(404); return res.end('Not found');
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(full)] || 'application/octet-stream' });
    res.end(fs.readFileSync(full));
  } catch (e) {
    json(502, { error: String(e.message || e) });
  }
});

server.listen(PORT, () => console.log(`LongTail Radar listening on http://localhost:${PORT}`));
