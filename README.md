<div align="center">

# Jin10 MCP Terminal

**A quota-aware financial terminal for Jin10 market data and an optional Wisburg research matrix.**

[Demo](#try-the-demo) · [Architecture](#architecture-and-quota) · [Configuration](#live-data-and-configuration) · [简体中文](README.zh-CN.md)

![Node](https://img.shields.io/badge/Node.js-20%2B-1E2761?style=flat-square)
![TypeScript](https://img.shields.io/badge/TypeScript-1E2761?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-0F766E?style=flat-square)
</div>

A full-stack terminal that connects to financial data over the Model Context Protocol (MCP). It shares server-side polling across clients, streams updates over SSE, tracks daily usage and provides a local research matrix. The interface and much of the source content are currently in Chinese. Provider access requires your own authorization and credentials.

<p align="center"><img src="docs/images/terminal-dark.jpg" alt="Financial terminal in dark mode" width="100%"></p>

## Features

- **Terminal:** watchlist quotes, minute candles, news flashes, financial news and an economic calendar.
- **Market overview:** breadth, leaders and laggards, regional and asset-class summaries, a grouped heatmap and data freshness.
- **Topic workspace:** macro themes, related instruments and links to charts.
- **Research matrix:** local SQLite indexing, search and topic / stance aggregation for authorized Wisburg research.
- **Exports:** HTML, Markdown and JSON reports generated from in-memory snapshots without additional Jin10 quota calls.
- **Quota visibility:** calls left today and refresh interval for quotes, candles, flashes and news, a reset countdown, and coverage / refresh trade-offs.

<table><tr><td width="50%"><img src="docs/images/overview.jpg" alt="Market overview"></td><td width="50%"><img src="docs/images/topics.jpg" alt="Topic workspace"></td></tr></table>

## Try the demo

Node.js 22 is recommended; Node.js 20 is the minimum. The deterministic demo uses local sample data and makes no Jin10 or Wisburg calls.

```bash
git clone https://github.com/flukier1016/jin10-mcp-terminal.git
cd jin10-mcp-terminal
npm ci
npm run demo
```

Open `http://localhost:8080`. The page identifies demo mode. To probe the running service in another terminal:

```bash
npm run probe
```

## Live data and configuration

Copy `.env.example` to `.env` and configure `JIN10_TOKEN` for authorized Jin10 access. Keep credentials on the server and never commit `.env` or put a token in a `VITE_*` variable.

```bash
npm run dev                 # API on 8080 and Vite development server on 5173
npm run build && npm start  # single-process production build on 8080
npm run verify              # type checks, build, server and web tests
```

Wisburg live access is **disabled by default**: a token alone does not enable it. Enable `WISBURG_LIVE_ENABLED=true` only when you have valid access and intend to connect. For a cached-only deployment, keep `WISBURG_LIVE_ENABLED=false`, `WISBURG_MATRIX_AUTO_SYNC=false`, `MATRIX_READ_ONLY=true` and `MATRIX_PUBLIC_CONTENT=false`. Cached research is not committed to Git or included in the image. With public content off, visitors can see and search only titles, summaries, tags and extracted conclusions; full text needs `MATRIX_ADMIN_TOKEN`. That switch does not cover live access: once it is enabled, anyone who can open the site can read the reports it fetches, so keep it off on public deployments or put a login in front. Check the provider's terms before retaining, processing or displaying research. Configuration, deployment and local matrix commands are documented in [the Chinese README](README.zh-CN.md).

Docker demo:

```bash
DEMO_MODE=true docker compose up --build
```

Compose persists state in a named volume. See [`.env.example`](.env.example) and the [Chinese deployment guide](README.zh-CN.md#部署) for detailed settings, persistence and split frontend/backend deployment.

## Architecture and quota

```text
Jin10 MCP ──> MCP client ──> quota scheduler / cache ──> SSE fan-out ──> browsers
Wisburg MCP (disabled by default) ──> optional local SQLite research matrix
```

A single server polls upstream and broadcasts updates, so adding browser clients does not multiply polling calls. The quota ledger tracks usage by Beijing calendar day and survives restarts when its state directory is persisted. Requests for the same in-flight data are coalesced. Scheduling prioritizes freshness and allocates the configured daily budget over time. Symbols that visitors add themselves share at most a third of the polling turns: however many there are, the slowest built-in symbols go from about 30 to about 45 minutes per round.

Requests for data nobody is polling, such as an extra chart or older headlines, do cost extra calls. They can only draw on 30% of what is left for the day (`QUOTA_ON_DEMAND_RATIO`), and one visitor gets at most a third of that, so manual queries slow the shared refresh but never stop it. Visitors are told apart by address: set `TRUST_PROXY_HOPS` to the number of reverse proxies in front of the server (default 1, which fits Railway; 0 in `compose.yaml`), or anyone can forge an address to get around the cap. If the ledger is lost during a redeploy, the elapsed part of the day is assumed spent, so the server does not speed up and run out before midnight. Redeploying many times a day without a persistent state directory can still use up the allowance early.

The original design assumes 1,500 calls per tool per day with a 10% reserve: `86,400 / 1,350 ≈ 64 seconds` between calls per tool. These are configuration assumptions, not a guarantee of provider entitlements or freshness. Check your own quota and service terms. Coverage and refresh rates compete for the same budget; the UI exposes those trade-offs. `COVERAGE_SCOPE=core` keeps only the nine core symbols and refreshes them about every 4.4 minutes. The switch in the UI is temporary and works only while nobody else is connected, because polling is shared.

The MCP client uses Streamable HTTP, supports JSON and SSE responses, and handles session renewal. A tool call that times out is not replayed, because the provider has probably counted it already. When the provider is down, the server backs off (15 seconds to 5 minutes), keeps the last snapshot on screen and reports the outage in the UI. If full quotes are unavailable but minute bars are not, prices come from the bars and the open and change show as “—”. When a daily allowance runs out, the UI names the affected data and the server tries again after five minutes, then less often (at most an hour apart), until it returns, at the latest at midnight Beijing time. The server provides `/api/health`, `/api/stream`, `/api/quota`, market endpoints and local matrix endpoints; see the [API reference](README.zh-CN.md) for the complete list.

## Stack and development

Node.js, TypeScript, Express, React, Vite, SQLite/FTS5 and lightweight-charts. Server code is in `server/src`, the web app in `web/src`, and the demo and probe scripts in `scripts`. Run `npm run verify` before contributing.

## License and data rights

Project code is licensed under [MIT](LICENSE). Candles are drawn with Lightweight Charts by [TradingView](https://www.tradingview.com/) (Apache 2.0). Quotes, news and research remain subject to the rights and terms of Jin10, Wisburg and their respective providers. This project displays and organizes data; it is not investment advice.
