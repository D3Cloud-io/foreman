# Foreman

A plan-vs-reality ledger for the [D3 Cloud](https://d3cloud.io) ecosystem.

Foreman holds the structured state of every project — requirements, phases, tasks, architecture decisions, audit findings and documents — and exposes it through two surfaces designed as equal peers:

- a **React console** for reading and steering, and
- an **MCP server**, so an AI coding agent can query and update project state from inside a session.

It answers questions a folder of markdown cannot: *where are we on this project, what should I work on next, what's still open across everything I own, and is the plan still true?*

## Why

Its predecessor was an Obsidian vault of 534 markdown files. The problem was never markdown — it was that **one project accounted for 39% of the files** while four had none, the largest dataset (127 audit findings) was the most deeply buried, and **no question could be asked across projects**.

Two traceability chains were already being maintained by hand in YAML frontmatter:

```
Requirement ──> Task ──> Commit ──> Check run
Finding ──> File:line ──> Fix commit ──> ADR
```

Foreman makes them first-class, linked and queryable.

## What it does

**Plan vs reality** — live coverage holes (a Must with no task, a task with no requirement), commit→task attribution, phase exit gates, stale-work detection.
**Cross-project** — portfolio dashboard, ADR search, lifecycle as data, tech inventory.
**Findings** — a cross-project open-findings inbox, fix→CI verification, and recurring-finding detection that proposes a defect class found in one project as a check against the others.
**Agent-facing** — a session brief in a few hundred tokens, write-back so state stays current as work lands, confirmation before anything irreversible, and documents fetched per section rather than whole.

## What it deliberately is not

Not a team task tracker. No sprints, velocity, story points or burndown. No time tracking. No assignees, comments or notifications. No due dates or Gantt charts. No freeform wiki. No public or client-facing views. No general issue tracking — it reads GitHub, it doesn't replace it.

And **the server never calls a language model.** Claude is Foreman's user, not its dependency.

## Stack

Node 22 · TypeScript strict · Express · Prisma · PostgreSQL 16 · React 19 + Vite 7 + `@d3cloud/ui` · MCP spec 2026-07-28 · pnpm workspaces · Docker Compose.

Authentication is **dual** — app-native credentials *and* "Sign in with D3 Auth" (OIDC) — so the app stays runnable by anyone who clones it, not only inside one deployment.

## Status

**Built and deployed.** Foreman runs at [foreman.d3cloud.io](https://foreman.d3cloud.io) and has
been the source of truth for D3 Cloud project state since the cutover from the Obsidian vault on
2026-09-20. It tracks itself as project `FRM`, so which phases are built — and what is open — is
recorded there rather than repeated here: a second copy is a copy that goes stale.

The GitHub App is registered and installed, and has ingested pushes, check runs and releases
from real GitHub since 2026-09-21. Eleven repositories across nine projects are linked
(since 2026-10-06), so those briefs carry real CI state.
[`docs/runbooks/github-app-setup.md`](docs/runbooks/github-app-setup.md) has the evidence, the
linked repositories, and how to link one.

## Getting started

Requires Node 22, pnpm and Docker.

```bash
pnpm install
pnpm dev:up
```

`pnpm dev:up` writes a local `.env` with fresh secrets (`scripts/dev-env.mjs`, which never
overwrites an existing one), builds and starts the stack, and seeds the **Example Project**.
Open <http://127.0.0.1:3200> and sign in as the operator in `.env` (`OPERATOR_EMAIL` /
`OPERATOR_PASSWORD`). `pnpm dev:down` stops it.

Host ports are published only by the dev overlay, and only on loopback.

### MCP

Two ways for an agent to reach Foreman, with the same tools:

- **Local stdio shim** — [`packages/mcp`](packages/mcp) (`foreman-mcp`). Create a scoped token
  under *Tokens* in the console, then run it with `FOREMAN_URL` and `FOREMAN_TOKEN` set.
- **Remote** — `/mcp` on the server, authorised by D3 Auth. It is mounted only when
  `D3AUTH_ISSUER` is configured.

### Runbooks

[`docs/runbooks/`](docs/runbooks) — deploying, backup and restore, importing a vault, the GitHub
App, and running an innovation-fund board.

Coding agents: start at [`AGENTS.md`](AGENTS.md).

## License

Apache-2.0 — see [LICENSE](LICENSE).

`fixtures/vault/` holds real planning documents from the Obsidian vault Foreman
replaced, and they are published deliberately. They are the importer's golden
corpus: the parser was tuned against this prose, and ten importer bugs at the
2026-09-20 cutover were caught by it and would not have been caught by invented
markdown. Synthetic fixtures would have made the test cheaper to publish and
worse at its job.
