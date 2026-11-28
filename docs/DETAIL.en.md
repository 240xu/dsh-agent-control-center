# Agent Control Center · plugin details

> Read by the DSH plugin manager through `locale/en.json` → `meta.detail`.

## What it is

One first-level entry inside the DSH settings page that keeps a profile's
day-to-day operations in one place: instruction files, tools, sessions, usage,
agent metadata, diagnostics, templates and interrupted-session detection.

- Uses **only official DSH services**; no third-party plugin is required.
- **Never writes** host configuration, session logs, or another plugin's storage.
- **Never fabricates** data: missing information is reported as unavailable with
  the reason.

## Nine pages

| Page | In one line |
|---|---|
| Overview | environment, capabilities, module states, real counts |
| AGENTS.md | chain discovery + version-guarded save + backups/restore/diff + 11 checks |
| Tools | read-only inventory with three states + call history and error clusters |
| Sessions | list/search/batch archive/detail statistics (**no delete**: the host exposes no API) |
| Agent info | agents, presets, default model, redacted export, import preview |
| Usage | real tokens (input/cache read/cache write/output/calls) with a local-day trend |
| Diagnostics | 22 probes + Markdown/JSON export + safe repairs only |
| Templates | bundled templates + variable fill + diff before apply |
| Restart & Resume | read-only interrupted-session detection; **never resumes** |

## Data and privacy

- Plugin data lives in `$DSH_HOME/dsh-agent-control-center/` (configurable).
- The audit trail records operations, targets and outcomes only; it never stores
  file bodies, session bodies, or credential values.
- Diagnostics and exports read settings/credentials as redacted metadata only.

## Limits

- DSH 0.2.2-rc.5 has **no public session-delete API**, so this plugin offers
  archiving instead of deletion.
- Full-text session search depends on the deployment enabling the index; when it
  is disabled the page falls back to title/id substrings and says so.
- No cost estimation and no provider balance/plan queries.
- No AI analysis entry point: the plugin never issues model calls.

## Uninstall

`dsh plugin --profile <name> remove dsh-agent-control-center`. The plugin's data
directory is left in place; delete it manually to remove it.
