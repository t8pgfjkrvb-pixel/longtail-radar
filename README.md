# LongTail Radar — Solana Launch Survival Index

**Which new Solana launches are still alive — and which are already dying?**

LongTail Radar scores every trending and newly launched Solana pool with a
transparent 0–100 **survival score**, groups pools into age cohorts to show
how fast the long tail dies, auto-writes a daily market recap from live data,
and checks any Solana wallet's long-tail exposure — all driven by CoinGecko
onchain data.

Built for the **Superteam × CoinGecko “Long Tail” hackathon**
(Analytics, Data & Media track). Everything in this repo was built during
the hackathon window (1–15 Dec 2026).

![Dashboard](assets/screenshot-1-dashboard.png)

## What it does

- **Survival leaderboard** — 80 trending + newest Solana pools scored live:
  liquidity, 24h volume, vol/liquidity, buy/sell balance, 24h trend sparkline,
  age, and plain-language risk flags (thin liquidity, FDV far above liquidity,
  sell pressure, extreme moves…).
- **Launch survival by pool age** — share of pools still holding ≥ $10k
  liquidity per age bucket (0–6h … 30d+), with median liquidity and score.
  Sample note: trending + newest pools, so older buckets are survivors by
  construction; it is a cross-section, not a tracked cohort.
- **Pool detail** — click any pool: 30-day daily candlestick chart, full
  score breakdown (six components), and risk flags.
- **Wallet survival check** — paste any Solana wallet; a read-only public RPC
  lookup lists its token holdings, matches them to tracked pools, and reports
  what share of tracked value sits in weak (grade C/D/F) pools. No signing,
  no wallet connection.
- **Auto-recap** — one click copies a daily recap generated from the live
  numbers: launches today, early survival rate, strongest/weakest profiles,
  biggest movers.

![Leaderboard](assets/screenshot-2-leaderboard.png)
![Pool detail](assets/screenshot-3-pool-detail.png)
![Wallet check](assets/screenshot-4-wallet-check.png)

Demo video: `assets/demo.mp4` (56s).

## The survival score (0–100)

| Component | Max | How |
|---|---|---|
| Liquidity depth | 25 | Log scale: $1k → 0, $100k → full |
| Liquidity/FDV sanity | 20 | Liquidity as a share of FDV; ≥15% → full |
| Trading activity | 20 | 24h volume/liquidity; healthy band 0.3–2.0 |
| Buy pressure | 15 | Buys ÷ (buys+sells) over 24h |
| Price stability | 10 | Half from 24h change, half from 24h max drawdown of hourly closes |
| Maturity | 10 | Age, discounted when liquidity is thin |

Grades: A ≥75 · B 60–74 · C 45–59 · D 30–44 · F <30. The model is in
`lib/score.js`, unit-tested in `test/score.test.js`. It is a research
signal, not financial advice.

## How CoinGecko API is used

CoinGecko data is the core of the product — every number on screen comes
from it:

- **GeckoTerminal API** (CoinGecko's onchain DEX data API):
  `networks/solana/trending_pools`, `new_pools`, and per-pool
  `ohlcv/hour` + `ohlcv/day` for sparklines, drawdown scoring and charts.
- **CoinGecko API v3** `search/trending` for the trending-coins strip
  (uses `COINGECKO_API_KEY` when set; works keyless at low volume).
- Responses are cached server-side (90s radar / 10min OHLCV) with
  stale-on-error fallback to respect rate limits. No API keys are committed;
  see `.env.example`. Data is attributed in the UI footer.

## How Solana is used

- All pool data is **Solana onchain data** (Raydium, Pump.fun/PumpSwap,
  Meteora and other Solana DEX pools via CoinGecko's Solana network feed).
- The **wallet survival check** reads live Solana state through public RPC
  (`getBalance`, `getTokenAccountsByOwner`) and matches holdings to tracked
  Solana pools by mint address.

## Run it

```bash
node server.js        # zero dependencies, Node >= 18
# open http://localhost:4173
npm test              # scoring model unit tests
```

Optional env (`.env.example`): `COINGECKO_API_KEY`, `SOLANA_RPC`, `PORT`.

## Project layout

```
server.js          HTTP server + CoinGecko/RPC data layer (cached)
lib/score.js       Survival scoring, cohorts, recap (pure, tested)
public/            Dashboard UI (vanilla JS + canvas charts)
test/              Node unit tests for the scoring model
assets/            Screenshots + demo video
```

## License

MIT. Market data © CoinGecko. Not financial advice.
