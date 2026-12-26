# Agent Control Center · plugin details

> Read by the DSH plugin manager through `locale/en.json` → `meta.detail`.

## What it is

One first-level entry inside the DSH settings page: a small console for a profile's instruction files, usage, quotas and diagnostics.

- Uses **only official DSH services**; no third-party plugin is required.
- **Never writes** host configuration, session logs, or another plugin's storage.
- **Never fabricates** data: missing information is reported as unavailable with the reason.

## Three console pages

| Page | In one line |
|---|---|
| Overview | status, today's usage, two shortcuts, technical details folded |
| AGENTS.md | chain discovery, editor, built-in template variable fill and insert, backups/restore (draft warning), validation |
| Diagnostics | issue-first checks, all checks folded, technical details on demand (unchecked drift shown honestly), export and safe fixes |

`Settings → Usage` is a separate first-level entry: one headline card (spend, tokens, calls, cache hit rate, with a visible unpriced badge when incomplete), quotas when configured (kept mounted on refresh), and folded trend/models, records and advanced sections. `Settings → Models` carries the compact Temperature strip.

## Data and privacy

- Plugin data lives in `$DSH_HOME/dsh-agent-control-center/` (configurable).
- The audit trail records operations, targets and outcomes only; it never stores file bodies, session bodies, or credential values.
- Diagnostics and exports read settings/credentials as redacted metadata only.

## Limits

- The UI no longer exposes tools, agent metadata, instruction preview, workspace packaging, plugin health, remote access or a standalone template center; their backend APIs remain.
- No cost estimation beyond configured/built-in prices; quota reads are optional and make no request when unconfigured.
- No AI analysis entry point: the plugin itself issues no model calls.

## Uninstall

`dsh plugin --profile <name> remove dsh-agent-control-center`. The plugin's data directory is left in place; delete it manually to remove it.
