# Changelog

## 0.1.0 — 2026-11-28

First release, verified against DSH `0.2.2-rc.5` (web profile).

### Added

- One settings entry ("Agent Control Center") with nine internal pages and a
  responsive narrow-screen layout.
- **Overview**: environment facts, capability presence, module states, real
  counts, internal navigation shortcuts.
- **AGENTS.md**: instruction-chain discovery (user global / project chain /
  `CLAUDE.md` / `*.local.md`, dedup and budget per host rules), byte-exact read
  (hash, bytes, EOL, BOM, trailing newline), version-guarded save with mandatory
  pre-write backup and read-back verification, backup list/restore, unified
  diff, 11 deterministic checks (empty file, BOM, mixed EOL, unclosed fence,
  heading jumps, duplicate headings, empty sections, duplicated rules,
  suspected conflicting rules, over budget, missing local references), audit
  trail.
- **Tools**: read-only inventory with three states (registered / visible to an
  agent / called in history), error clusters and recent failures from session
  events; never executes a tool to probe it.
- **Sessions**: list, title/id search with documented full-text fallback, group
  by workspace or flat, batched archive/unarchive with per-item results and
  retry of failures, expandable detail (turns, steps, messages, tool calls,
  tool distribution, attachments, produced files, web fetches, lineage) with
  response caps, pagination. Session deletion is intentionally absent because
  the host exposes no public API; the page says so.
- **Usage**: idempotent ledger keyed by `sessionId + seq` with per-session
  cursors, cold-start replay, live event increment, manual recompute, local-day
  pruning, six headline cells, 30-day provider/model CSS bar chart, date picker,
  explicit calibration notes, explicit "statistics start" notice when history
  cannot be replayed.
- **Agent info**: live agents, presets, default model, redacted export,
  field-level diff, import preview; import applies only to plugin-owned state.
- **Diagnostics**: 22 probes across ten groups with status/evidence/impact/action,
  Markdown and JSON export, safe repairs limited to the plugin's own storage,
  post-repair re-check.
- **Templates**: six bundled templates in five categories, source and rendered
  preview, variable fill with unresolved-variable reporting, line-level diff,
  apply through the AGENTS.md save pipeline, user template CRUD with import /
  export and executable-content rejection.
- **Restart & Resume**: read-only detection of interrupted sessions from event
  semantics (synthetic `TOOL_NOT_STARTED` / `TOOL_OUTCOME_UNKNOWN` results,
  unclosed tail turns) with evidence; no automatic resume, no message injection,
  no log appends.
- Loopback- and same-origin-fenced HTTP transport with a JSON envelope, method
  whitelist, 1 MiB body cap, explicit status codes, serialized storage writes,
  atomic documents with corruption quarantine and version migration, and an
  append-only audit that never stores contents or credentials.

### Known limits

- Session deletion is unavailable (host API absent) and the page hides it.
- Full-text session search works only when the deployment enables the index;
  otherwise title/id substring matching is used and labelled.
- Usage cost estimation and provider balance/plan are not implemented (no
  trustworthy price list or currency).
- No AI analysis entry point is shipped; the plugin never calls a model.
