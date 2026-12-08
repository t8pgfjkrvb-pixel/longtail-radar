// LongTail Radar — survival scoring model (browser port).
// Pure functions, no I/O. Identical formulas to the Node version
// (lib/score.js in the server build): liquidity depth 25, liquidity/FDV
// sanity 20, trading activity 20, buy pressure 15, price stability 10,
// maturity 10; total capped at 99. Every number shown in the UI comes from
// live CoinGecko onchain data (GeckoTerminal API) fed through these formulas.
(function (global) {
  'use strict';

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const num = (v, fallback = 0) => {
    const n = typeof v === 'string' ? parseFloat(v) : v;
    return Number.isFinite(n) ? n : fallback;
  };

  function ageHours(createdAt, now = Date.now()) {
    const t = Date.parse(createdAt || '');
    if (!Number.isFinite(t)) return 0;
    return Math.max(0, (now - t) / 3600000);
  }

  /**
   * Score one pool 0-100 from its GeckoTerminal attributes.
   * Components (max points): liquidity depth 25, liquidity/FDV sanity 20,
   * trading activity 20, buy pressure 15, price stability 10, maturity 10.
   */
  function scorePool(attrs, now = Date.now()) {
    const liq = num(attrs.reserve_in_usd);
    const fdv = num(attrs.fdv_usd);
    const vol24 = num(attrs.volume_usd && attrs.volume_usd.h24);
    const tx24 = (attrs.transactions && attrs.transactions.h24) || {};
    const buys = num(tx24.buys);
    const sells = num(tx24.sells);
    const d24 = num(attrs.price_change_percentage && attrs.price_change_percentage.h24);
    const ageH = ageHours(attrs.pool_created_at, now);

    // 1) Liquidity depth: $1k -> 0 pts, $100k -> full (log scale)
    const liquidity = 25 * clamp(Math.log10(Math.max(liq, 1) / 1000) / 2, 0, 1);

    // 2) Liquidity / FDV sanity: real pools keep a meaningful share of FDV in the pool
    let sanity;
    if (fdv > 0) sanity = 20 * clamp(liq / fdv / 0.15, 0, 1);
    else sanity = 10; // unknown FDV: neutral half

    // 3) Trading activity: 24h volume / liquidity, healthy band 0.3 - 2.0
    const ratio = liq > 0 ? vol24 / liq : 0;
    let activity;
    if (ratio <= 0.02) activity = 1;
    else if (ratio < 0.3) activity = 4 + (16 * (ratio - 0.02)) / 0.28;
    else if (ratio <= 2) activity = 20;
    else if (ratio <= 8) activity = 20 - (8 * (ratio - 2)) / 6;
    else activity = 8;

    // 4) Buy pressure: buys / (buys + sells), 0.30 -> 0 pts, 0.60 -> full
    const totalTx = buys + sells;
    const buyShare = totalTx > 0 ? buys / totalTx : 0.5;
    const pressure = 15 * clamp((buyShare - 0.3) / 0.3, 0, 1);

    // 5) Price stability (10): half from 24h change, half from 24h max drawdown
    //    of hourly closes when available (attrs._spark, injected by the data layer).
    const dayStability = 5 - Math.min(5, Math.abs(d24) / 40);
    let ddStability = 2.5; // neutral when no series
    const spark = Array.isArray(attrs._spark) ? attrs._spark.filter(v => v > 0) : [];
    if (spark.length >= 4) {
      let peak = spark[0], maxDD = 0;
      for (const v of spark) { peak = Math.max(peak, v); maxDD = Math.max(maxDD, (peak - v) / peak); }
      ddStability = 5 * (1 - Math.min(1, maxDD / 0.8));
    }
    const stability = dayStability + ddStability;

    // 6) Maturity: older pools that still hold liquidity have survived something
    let maturity = 10 * clamp(Math.log10(ageH + 1) / Math.log10(24 * 30), 0, 1);
    if (liq < 5000) maturity *= 0.4;

    const parts = {
      liquidity: round1(liquidity),
      sanity: round1(sanity),
      activity: round1(activity),
      pressure: round1(pressure),
      stability: round1(stability),
      maturity: round1(maturity),
    };
    const score = Math.min(99, Math.round(clamp(Object.values(parts).reduce((a, b) => a + b, 0), 0, 100)));

    const flags = [];
    if (liq < 5000) flags.push('Thin liquidity (<$5k)');
    if (fdv > 0 && liq / fdv < 0.03) flags.push('FDV far above pool liquidity');
    if (totalTx > 20 && buyShare < 0.35) flags.push('Heavy sell pressure (24h)');
    if (ageH < 24) flags.push('New pool (<24h old)');
    if (Math.abs(d24) > 150) flags.push('Extreme 24h price move');
    if (ratio > 8) flags.push('Very high turnover vs liquidity');
    if (totalTx < 10) flags.push('Almost no trades in 24h');

    return {
      score,
      grade: gradeOf(score),
      parts,
      flags,
      metrics: {
        liquidityUsd: liq,
        fdvUsd: fdv,
        volume24Usd: vol24,
        volLiqRatio: round2(ratio),
        buys24: buys,
        sells24: sells,
        buyShare: round2(buyShare),
        priceChange24: round2(d24),
        ageHours: round1(ageH),
      },
    };
  }

  function gradeOf(score) {
    if (score >= 75) return 'A';
    if (score >= 60) return 'B';
    if (score >= 45) return 'C';
    if (score >= 30) return 'D';
    return 'F';
  }

  function round1(v) { return Math.round(v * 10) / 10; }
  function round2(v) { return Math.round(v * 100) / 100; }

  const BUCKETS = [
    { label: '0-6h', maxH: 6 },
    { label: '6-24h', maxH: 24 },
    { label: '1-3d', maxH: 72 },
    { label: '3-7d', maxH: 168 },
    { label: '7-30d', maxH: 720 },
    { label: '30d+', maxH: Infinity },
  ];

  function median(arr) {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  /** Cohort survival view: pools grouped by age, "surviving" = liquidity >= $10k. */
  function cohortStats(scoredPools) {
    return BUCKETS.map((b, i) => {
      const minH = i === 0 ? 0 : BUCKETS[i - 1].maxH;
      const inBucket = scoredPools.filter(p => p.metrics.ageHours >= minH && p.metrics.ageHours < b.maxH);
      const surviving = inBucket.filter(p => p.metrics.liquidityUsd >= 10000).length;
      return {
        label: b.label,
        count: inBucket.length,
        surviving,
        survivalRate: inBucket.length ? Math.round((surviving / inBucket.length) * 100) : 0,
        medianLiquidity: Math.round(median(inBucket.map(p => p.metrics.liquidityUsd))),
        medianScore: Math.round(median(inBucket.map(p => p.score))),
      };
    });
  }

  /** Auto-written daily recap from live numbers only. */
  function buildRecap(scoredPools, cohorts) {
    if (!scoredPools.length) return 'No pool data available right now.';
    const sorted = [...scoredPools].sort((a, b) => b.score - a.score);
    const top = sorted[0];
    const fresh = scoredPools.filter(p => p.metrics.ageHours < 24);
    const freshSurviving = fresh.filter(p => p.metrics.liquidityUsd >= 10000).length;
    const movers = [...scoredPools]
      .filter(p => p.metrics.volume24Usd > 1000)
      .sort((a, b) => Math.abs(b.metrics.priceChange24) - Math.abs(a.metrics.priceChange24))
      .slice(0, 3);
    const risky = scoredPools.filter(p => p.score < 30).length;
    const lines = [
      `Solana long-tail scan: ${scoredPools.length} pools tracked, ${fresh.length} launched in the last 24h.`,
      fresh.length
        ? `Of today's launches, ${freshSurviving}/${fresh.length} still hold at least $10k liquidity (${Math.round((freshSurviving / fresh.length) * 100)}% early survival).`
        : 'No sub-24h pools in the current sample.',
      `Strongest survival profile: ${top.name} (score ${top.score}/100, grade ${top.grade}, liquidity $${fmt(top.metrics.liquidityUsd)}).`,
      movers.length
        ? `Biggest 24h movers with real volume: ${movers.map(m => `${m.name.split(' /')[0]} ${m.metrics.priceChange24 >= 0 ? '+' : ''}${m.metrics.priceChange24}%`).join(', ')}.`
        : 'No pool cleared $1k of 24h volume in this sample.',
      risky
        ? `${risky} pool${risky === 1 ? '' : 's'} grade F (score <30) — thin liquidity, sell pressure or extreme moves dominate the tail.`
        : `No pool grades F in this sample, but ${scoredPools.filter(p => p.score < 45).length} sit below 45 — the tail is fragile even when it is trending.`,
      `Weakest profiles: ${[...scoredPools].sort((a, b) => a.score - b.score).slice(0, 3).map(p => `${p.name.split(' /')[0]} (${p.score})`).join(', ')}.`,
      'Method: LongTail Radar survival score from CoinGecko onchain data. Not financial advice.',
    ];
    return lines.join('\n');
  }

  function fmt(v) {
    if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
    if (v >= 1e3) return (v / 1e3).toFixed(1) + 'k';
    return String(Math.round(v));
  }

  const api = { scorePool, cohortStats, buildRecap, gradeOf, BUCKETS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.LongTailScore = api;
})(typeof window !== 'undefined' ? window : globalThis);
