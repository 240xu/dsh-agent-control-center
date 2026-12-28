# Agent Control Center · plugin details

> Read by the DSH plugin manager through `locale/en.json` → `meta.detail`.

## What it is

One first-level entry inside the DSH settings page: a compact console for a profile's instruction files, tools, runtime, instruction previews, sessions, workspace packaging, remote access, usage, quotas and diagnostics. `Settings → Usage` is its own first-level entry  a compact Temperature strip.

- Uses **only official DSH services**; no third-party plugin is required.
- **Never edits** host configuration files, session logs, or another plugin's storage. Host-side or external writes happen only through actions you explicitly confirm (instruction save/restore, session archive/unarchive, template apply, Cloudflare tunnel/DNS changes in Remote access); import snapshots and user templates stay in plugin-owned directories.
- **Never fabricates** data: missing information is reported as unavailable with the reason.

## Four console entries

| Entry | In one line |
|---|---|
| Overview | attention strip with diagnostics issues, the worst check and non-FULL modules; today's compact metrics and four buckets with refresh + edit shortcuts; environment/status strip; technical details folded |
| AGENTS.md | chain discovery, editor, validation with checked/byte summary, save/backup/restore, scope/budget chain with effective-instructions preview, and a Use/Manage templates dialog (built-in + user templates, variable fill, preview write → apply, user CRUD/import/export) |
| Diagnostics | issue-first checks with Open AGENTS.md for instruction issues, all checks grouped with passing counts, export preview clipping note, export and safe fixes; technical details with on-demand plugins/settings/sections/drift/compat/origins sub-views |
| More | six on-demand panels: Tools (read-only inventory/details), Runtime (agents/presets + redacted export/import snapshot), Instructions (chain, files-side preview, exact session blocks & comparison, trend), Session analysis (read-only search, deep stats, tool usage, files and lineage; archive/delete stay in the host sidebar and Settings → Session manager), Workspace (roots/ignore/scan/background ZIP packaging), Remote access (Cloudflare token/zones/tunnels/preview/apply/connector/verify; no local processes) |

`Settings → Usage` is a separate first-level entry: one headline card in a four-metric grid (spend, tokens, calls, cache hit rate) with four bucket cells and a peak badge, quotas when configured (source count and refresh in the card header, two-line source summary, full windows under Quota details), and one collapsed container holding Trend and models (Model / Provider toggle + 4/13/26/52-week usage calendar heatmap via `usage.calendar`), Usage records (time, model/route, bucket breakdown, 50/200 rows), and Advanced (log limit, **Pricing and peak** panel for resolved rates, recently unpriced models and plugin-owned price overrides via `usage.prices`/`usage.prices.set`, ledger self-check, quota-source catalog, and confirmed `window`/`full` ledger recompute). `Settings → Models` carries the compact Temperature strip (visible warning line) and the **Model time zone** strip (`timezone.get`/`timezone.set`: view, toggle, pick or type any IANA zone to override model time-context reminders live, or reset to `timeContextTimeZone`).

## Data and privacy

- Plugin data lives in `$DSH_HOME/dsh-agent-control-center/` (configurable): state, ledger, backups, user templates, import snapshots, audit log and temporary workspace archives.
- The audit trail records operations, targets and outcomes only; it never stores file bodies, session bodies, or credential values. The Cloudflare API token is stored in plugin state or read from `CLOUDFLARE_API_TOKEN` and is never echoed; a connector token is shown once.
- Diagnostics and exports read settings/credentials as redacted metadata only.
- Usage accounting makes no network calls. Quota checking contacts only explicitly configured sources or auto-detected routes; set `quotaAutoDetect: false` and leave `quotaProviders` empty to stay offline. Remote access calls Cloudflare only after explicit clicks, and the origin probe is a local read-only loopback request.
- Source trust belongs to the host `connection` service; `config.allowedOrigins` is accepted for old configurations and shown for compatibility only, and no longer participates in source decisions.

## Limits

- No session deletion; only archive/unarchive through host primitives. No subprocesses and no tool execution (tools are listed and analyzed only).
- Workspace packaging reads through the host `fs` service: 5,000 files, 256 MiB total, 32 MiB per file, depth 24, one job at a time; the archive lives in plugin storage until cleared.
- Templates apply only to existing instruction files through the backup + optimistic-lock save pipeline; user template create/update/delete/import affects only the plugin-owned template directory; built-in templates are read-only.
- Remote access starts no local process; it only creates/reuses a tunnel, writes ingress and upserts DNS after confirmation, then returns connector instructions. Host-write methods (`agents.save`/`agents.restore`, `sessions.archive`/`sessions.unarchive`, `templates.apply`/`templates.create`/`templates.update`/`templates.delete`/`templates.import`, `meta.importApply`, `diagnostics.fix`, `remote.apply`, `usage.prices.set`, `timezone.set`, `quota.opendesign.start`/`quota.opendesign.poll`/`quota.opendesign.signOut`) are refused while the compatibility verdict is read-only.
- Cost resolution order: `usagePrices` config > plugin-owned price overrides (edited under Usage → Advanced) > local LiteLLM table > dated built-in DeepSeek rates. Unpriced models and multi-currency totals are reported honestly; quota reads are optional and make no request when unconfigured.
- No AI analysis entry point: the plugin itself issues no model calls (the Diagnostics prompt is assembled text only).

## Uninstall

`dsh plugin --profile <name> remove dsh-agent-control-center`. The plugin's data directory is left in place; delete it manually to remove it.
