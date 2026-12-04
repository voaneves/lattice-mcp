# LatticeMCP

**Local-First Vectorless Structural Code Intelligence Engine, Deterministic Architecture Guardrails, MCP Server & Interactive Graph Explorer.**

Zero vector databases, zero cloud API keys, zero C++ native build dependencies. Powered by Node.js built-in `node:sqlite` (WAL + FTS5 + `bm25()`), TypeScript Compiler API AST parsing, iterative Tarjan Strongly Connected Components, damped PageRank, and a dark glassmorphic Canvas 2D dashboard.

---

## Why LatticeMCP?

LatticeMCP combines three high-impact modern engineering trends in one local tool:
1. **Vectorless Structural RAG**: Exact AST symbol indexing + FTS5 BM25 (with camelCase/snake_case subword expansion) + PageRank graph centrality + strict token-budgeted `context_bundle` assembly.
2. **Model Context Protocol (MCP)**: Native JSON-RPC 2.0 `stdio` server exposing **10 tools**, **4 resources**, and **3 prompts** for Antigravity, Claude Code, and Cursor.
3. **Deterministic Guardrails & SARIF 2.1.0**: Architecture layer boundaries, circular dependency detection, cyclomatic complexity, dead exports, Shannon-entropy secret scanning, and Markdown link-drift checks.

---

## Quickstart

```powershell
# 1. Install & build
npm install
npm run build

# 2. Index a repository
node dist/cli.js index .

# 3. Run deterministic architecture & security audit
node dist/cli.js audit --fail-on error

# 4. Launch local Interactive Graph Explorer UI (http://127.0.0.1:4173)
node dist/cli.js serve

# 5. Or start MCP stdio server for AI coding agents
node dist/cli.js mcp --root .
```

---

## CLI Commands

| Command | Description |
|---|---|
| `lattice init` | Generate default `lattice.config.json` |
| `lattice index [path]` | Full or SHA-256 incremental repository indexing |
| `lattice search <query>` | Hybrid structural search (`--limit`, `--json`) |
| `lattice impact <target>` | Transitive blast radius, affected tests & risk score (`0–100`) |
| `lattice path <from> <to>` | BFS shortest directed dependency path |
| `lattice bundle <query>` | Token-budgeted context bundle (`--tokens 4000`, `--json`) |
| `lattice audit` | Run guardrails (`--format text|json|markdown|sarif`, `--fail-on`) |
| `lattice serve` | Start local HTTP API & Canvas 2D Web Dashboard (`--port`, `--host`) |
| `lattice mcp` | Start MCP JSON-RPC 2.0 `stdio` server |
| `lattice doctor` | Verify Node.js, `node:sqlite` + FTS5/BM25, config, and DB integrity |

---

## MCP Server Capabilities

- **10 Tools**: `lattice_status`, `lattice_reindex`, `lattice_search`, `lattice_symbol`, `lattice_impact`, `lattice_path`, `lattice_context_bundle`, `lattice_audit`, `lattice_file_outline`, `lattice_architecture_map`
- **4 Resources**: `lattice://overview`, `lattice://audit/latest`, `lattice://graph/summary`, `lattice://file/{path}`
- **3 Prompts**: `review_impact`, `refactor_cycle`, `onboard_repo`

See [docs/MCP_SETUP.md](docs/MCP_SETUP.md) for copy-paste configuration snippets.

---

## Measured Benchmark (500 Files / 5,005 Symbols)

Measured via `npm run bench` ([scripts/benchmark.mjs](scripts/benchmark.mjs)) on Windows / Node.js v24.20.0:

| Metric | Measured Result |
|---|---|
| Cold Index (500 files, 5,005 symbols, 993 edges) | **2,823 ms** |
| Warm Incremental (0 files changed, 500 skipped) | **1,126 ms** |
| Warm Incremental (5 files modified) | **1,198 ms** |
| Hybrid Search p95 Latency | **25.52 ms** |
| Transitive Blast Radius Analysis | **23.99 ms** |
| Context Bundle Assembly (4,000 token budget) | **79.13 ms** |

---

## Architecture & Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Layered design & topic selection
- [docs/BACKLOG.md](docs/BACKLOG.md) — Complete 200-action implementation backlog (`A001`–`A200`)
- [docs/ADVERSARIAL_REPORT.md](docs/ADVERSARIAL_REPORT.md) — Phase-by-phase code review & adversarial test report
- [docs/MCP_SETUP.md](docs/MCP_SETUP.md) — MCP client setup snippets
