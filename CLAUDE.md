@AGENTS.md

# Claude Code — Foreman

Everything tool-agnostic lives in AGENTS.md above. This file holds only what is specific to Claude Code.

## Session start

- Start a session with `/start-development foreman`.
- Read AGENTS.md, then call `foreman_brief FRM` before writing code: the active phase, what is next,
  what is blocked, drift.
- `foreman_coverage FRM` for the counts — uncovered Musts, tasks citing nothing, EARS warnings. Ask it
  rather than quoting counts here; they drift.
- Long-form docs are MCP resources: `foreman://FRM/architecture`, `/data-model`, `/api-contract`,
  `/ux-flows`, `/glossary`; `foreman://guidelines` for every standing decision (`foreman_get GL-n` for one).

## Deploying

Use the project skill `.claude/skills/deploy` (Shipyard's MCP: status → dry run → deploy a green SHA
from the default branch → follow it → report SHA per image and schema revision). The rules it follows
are in AGENTS.md under "Rules — never do".
