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
- **Quota visibility:** per-tool usage, reset countdown and coverage / refresh trade-offs.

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
npm run verify              # type checks, build and tests
```

Wisburg live access is **disabled by default**: a token alone does not enable it. Enable `WISBURG_LIVE_ENABLED=true` only when you have valid access and intend to connect. For a cached-only deployment, keep `WISBURG_LIVE_ENABLED=false`, `WISBURG_MATRIX_AUTO_SYNC=false`, `MATRIX_READ_ONLY=true` and `MATRIX_PUBLIC_CONTENT=false`. Cached research is not committed to Git or included in the image. Check the provider's terms before retaining, processing or displaying it, and do not publish full text by default. Configuration, deployment and local matrix commands are documented in [the Chinese README](README.zh-CN.md).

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

A single server polls upstream and broadcasts updates, so adding browser clients does not multiply polling calls. The quota ledger tracks usage by Beijing calendar day and survives restarts when its state directory is persisted. Requests for the same in-flight data are coalesced. Scheduling prioritizes freshness and allocates the configured daily budget over time.

The original design assumes 1,500 calls per tool per day with a 10% reserve: `86,400 / 1,350 ≈ 64 seconds` between calls per tool. These are configuration assumptions, not a guarantee of provider entitlements or freshness. Check your own quota and service terms. Coverage and refresh rates compete for the same budget; the UI exposes those trade-offs.

The MCP client uses Streamable HTTP, supports JSON and SSE responses, and handles session renewal. The server provides `/api/health`, `/api/stream`, `/api/quota`, market endpoints and local matrix endpoints; see the [API reference](README.zh-CN.md) for the complete list.

## Stack and development

Node.js, TypeScript, Express, React, Vite, SQLite/FTS5 and lightweight-charts. Server code is in `server/src`, the web app in `web/src`, and the demo and probe scripts in `scripts`. Run `npm run verify` before contributing.

## License and data rights

Project code is licensed under [MIT](LICENSE). Quotes, news and research remain subject to the rights and terms of Jin10, Wisburg and their respective providers. This project displays and organizes data; it is not investment advice.
