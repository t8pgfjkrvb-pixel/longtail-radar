const { test } = require('node:test');
const assert = require('node:assert');
const { scorePool, cohortStats, buildRecap } = require('../lib/score');

const NOW = Date.parse('2026-12-08T14:00:00Z');
const healthy = {
  reserve_in_usd: '250000', fdv_usd: '1200000',
  volume_usd: { h24: '180000' },
  transactions: { h24: { buys: 420, sells: 260 } },
  price_change_percentage: { h24: '12.5' },
  pool_created_at: '2026-11-20T00:00:00Z',
};
const dying = {
  reserve_in_usd: '800', fdv_usd: '900000',
  volume_usd: { h24: '40' },
  transactions: { h24: { buys: 3, sells: 41 } },
  price_change_percentage: { h24: '-87' },
  pool_created_at: '2026-12-08T10:00:00Z',
};

test('healthy pool scores A/B with no thin-liquidity flag', () => {
  const s = scorePool(healthy, NOW);
  assert.ok(s.score >= 60, `score ${s.score}`);
  assert.ok(!s.flags.some(f => f.includes('Thin liquidity')));
});

test('dying pool scores F with risk flags', () => {
  const s = scorePool(dying, NOW);
  assert.ok(s.score < 30, `score ${s.score}`);
  assert.strictEqual(s.grade, 'F');
  assert.ok(s.flags.length >= 3);
});

test('score is bounded 0-100 and parts sum near score', () => {
  for (const attrs of [healthy, dying, {}]) {
    const s = scorePool(attrs, NOW);
    assert.ok(s.score >= 0 && s.score <= 100);
    const sum = Object.values(s.parts).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sum - s.score) <= 1.5, `sum ${sum} vs ${s.score}`);
  }
});

test('cohorts bucket by age and compute survival', () => {
  const pools = [
    { ...scorePool(healthy, NOW), name: 'H / SOL' },
    { ...scorePool(dying, NOW), name: 'D / SOL' },
  ];
  const cohorts = cohortStats(pools);
  assert.strictEqual(cohorts.length, 6);
  const fresh = cohorts.find(c => c.label === '0-6h');
  assert.strictEqual(fresh.count, 1);
  assert.strictEqual(fresh.survivalRate, 0);
  const old = cohorts.find(c => c.label === '7-30d');
  assert.strictEqual(old.survivalRate, 100);
});

test('recap is generated from live-shaped data', () => {
  const pools = [
    { ...scorePool(healthy, NOW), name: 'Healthy / SOL' },
    { ...scorePool(dying, NOW), name: 'Dying / SOL' },
  ];
  const recap = buildRecap(pools, cohortStats(pools));
  assert.ok(recap.includes('2 pools tracked'));
  assert.ok(recap.includes('Healthy'));
  assert.ok(recap.includes('Not financial advice'));
});
