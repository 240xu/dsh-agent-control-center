# dsh-agent-control-center

[English](README.md) | [中文](README.zh.md)

**A calm control room for a [DSH] profile.** `Settings → Agent Control Center` has three entries — **Settings & About** (an About card with version/module status, an integrated settings hub and on-demand toolbox), **AGENTS.md** and **Diagnostics** — and `Settings → Usage` is a read-only analytics entry (spend, buckets, quotas, calendar heatmap, records and ledger maintenance). All settings (temperature, model time zone, usage limits, peak/holidays, price overrides, quota auto-detection and proxies, backups) live in **Settings & About** — never duplicated on the Models page or inside the dashboard.

Built only on official host services. It never fabricates a number, never spawns a subprocess, never executes a tool to probe it, and keeps all of its own state in one directory under `$DSH_HOME`. Usage accounting makes no network calls. Quota checking contacts only providers explicitly configured in `quotaProviders`, or detected from this profile's active routes while `quotaAutoDetect` is on (the default); set `quotaAutoDetect: false` and leave `quotaProviders` empty to keep quota checking fully offline. The only other outbound requests are the ones you explicitly trigger: the Remote access panel's Cloudflare calls and its one-shot verification, and the Diagnostics read-only loopback origin probe.

![Agent Control Center · Settings & About](docs/assets/about.png)

*Settings & About on a real deployment: version, module readiness and the grouped settings hub.*

---

## What it gives you

### Settings → Agent Control Center

- **Overview** — an attention strip that counts diagnostics issues, instruction-file issues and modules that are not `FULL`, calls out the worst diagnostics check and offers a single **Open diagnostics** entry. The **Today's usage** card puts **Refresh** and **Edit AGENTS.md** in its header and shows compact metrics (tokens, calls, cache-hit rate), the four token buckets, replay progress and the last update time. A dense **Environment and status** strip shows module readiness (`N/M`), Profile · DSH version, sessions/tools/presets, backups and missing capabilities. *Technical details* expands to the full environment (`installDir`, `cwd`, `storageRoot`, read-only state), capabilities, counts and a module table with state, method count and detail — all from the single `overview.summary` call.
- **AGENTS.md** — a file selector, the editor and one validation line with checked-item and byte counts. Save (confirmed, backed up first, optimistic lock, read-back verification), conflict handling, and backup restore from compact modals. *Range and budget* expands to the instruction-file chain — each file's path, source, bytes and status badges (effective, duplicate, budget-omitted, truncated) in a height-limited list — plus per-chain budget meters, an over-budget warning, and **View effective instructions**, which calls `instruction.preview({})` on demand and shows the read-only text and metadata in a modal without writing anything. Diffs report when `agents.diff` was truncated instead of silently clipping. **Templates** opens a dual-mode dialog (*Use* / *Manage*): built-in and user templates with source, category and search filters; fill declared variables and insert the rendered text into the editor (required or undeclared placeholders must be filled); unsaved drafts ask before replacement. **Preview write** calls `templates.preview` (diff, `currentHash`, writable, changed) and, after confirmation, `templates.apply` through the save pipeline with backup and optimistic lock; success reloads the editor, while conflicts, read-only targets and unsupported cases are reported as-is. Manage mode supports creating, editing, deleting (confirmed), importing (conflict overwrite) and exporting **user** templates stored only in the plugin's own template directory; built-in templates are read-only.
- **More** — six compact category panels inside the page (an in-page segmented tab row, no sidebar or nested page groups); one panel is mounted at a time and loads its data on first open. Write actions are always confirmed:
  - **Tools** — `tools.list` inventory with search, source, visibility to the current agent, call counts, success rate and last call; `tools.detail` shows schema, three-layer visibility (registered / visible / called), definition checks, history and error clusters. Read-only: the plugin never executes or probes a tool.
  - **Runtime** — active agents, preset roster and preset detail (`meta.agents` / `meta.presets` / `meta.preset`, default model, composition rows, redacted YAML); `meta.export` downloads a redacted JSON snapshot; `meta.importPreview` shows a field-level diff and `meta.importApply` (confirmed) writes only a plugin-owned snapshot under `meta/imports/` — host presets, models and agents are never modified. Like every host-write method, it is refused while the compatibility verdict is read-only.
  - **Instruction preview** — `instruction.summary` / `instruction.chain` (budget, file chain, effective/dedup/omitted/truncated status), `instruction.preview` (files-side rendered text plus metadata, not an exact host injection), `instruction.session` / `instruction.compare` (exact blocks recorded in a session and the comparison; the session list must be loaded first), and `instruction.trend` (expanded on demand).
  - **Session analysis** — a read-only analysis view (archive/delete live in the host sidebar and Settings → Session manager via message-ops, avoiding a duplicate management surface): `sessions.list` search by title/ID, archived-only toggle, pagination and refresh; `sessions.detail` with deep stats, tool ranking, files, web activity and lineage. Neither deletion nor archive write buttons are offered.
  - **Workspace** — observed workspace roots and ignore rules (`workspace.pack.info`), a dry-run `workspace.pack.scan` with skip counters, saving ignore rules (`workspace.pack.setIgnore`), a confirmed background `workspace.pack.start`, progress polling plus cancel/clear confirmations, and a ZIP download from `GET /__agent-control-center/pack?token=…`. Limits: 5,000 files, 256 MiB total, 32 MiB per file, depth 24; one job at a time; reads go through the host `fs` service and the archive lives only in plugin storage.
  - **Remote access** — local status only at first (`remote.status`), save/clear Cloudflare API token (a password field that never echoes the stored token; clearing is confirmed), on-click `remote.zones` / `remote.tunnels`, and `remote.preview` → confirm → `remote.apply` for Cloudflare Tunnel/DNS changes. The plugin starts no local process: it returns the connector token and ready commands for `cloudflared`/Docker/systemd. `remote.apply` is a host-write method and is refused by the read-only compatibility gate; `remote.connector` and `remote.verify` remain available to read the connector command and probe the public hostname.
- **Diagnostics** — a plain conclusion (`All good` or `N items need attention`), only failing/warning checks expanded first, *All checks* folded and grouped with passing counts (`x/y`), and an **Open AGENTS.md** jump on the instruction group. Impact and suggested action appear as two weak-label columns; copy buttons announce via `aria-live`. Export previews over 60,000 characters show a clipping note while copy and download still contain the full report. *Technical details* loads `health.summary` lazily on first open with aggregate rows and sub-view pills — **Overview / Plugins / Settings / Sections / Drift / Compatibility / Origins** — each fetching its own method (`health.plugins`, `health.settings`, `health.sections`, `health.drift`, `health.compat`, `health.origins`) on selection, cached for that open and retryable independently. Drift displays *Not checked* when `checked=false` and offers an optional bundle deep-check button that sends `includeBundles:true` only when clicked; Origins offers an optional read-only probe button that sends `probe` only when clicked. Recent origin verdicts map the real `admitted` / `host-rejected` codes (legacy codes still render a label), and notes explain that `config.allowedOrigins` is kept only for old-config compatibility and no longer participates in source trust. “Generate AI follow-up”, report export (Markdown/JSON) and safe plugin-storage fixes remain available.

### Settings → Usage

- One row with date navigation, the collection switch (a lightweight pill that keeps `role=switch` and its visible label), the last update time and **Refresh**; Refresh reloads both usage and quotas.
- A single headline card in a four-metric grid: **spend**, total tokens, calls and cache-hit rate, with a peak/off-peak badge, a four-cell bucket row (input, cache read, cache write, output), the update time and a one-line price/peak footnote. An incomplete spend (some models unpriced) carries a visible `+N unpriced` badge, and a missing or multi-currency amount shows `—` instead of guessing USD.
- Subscription quotas appear as a compact card only when a quota source is available; its header shows the source count and a **Refresh quota** button, and each source uses a two-line layout (provider/plan/status plus a compact window summary). Full window names, progress bars, detection details and OpenDesign sign-in fold under *Quota details*.
- Model/Provider tables also show the blended rate per million tokens (`$/M`), cost change versus the previous window (`delta.cost`) and an outlier badge when a model costs far above the peer median (`usageOutlierFactor`) to catch wrong price units.
- Three collapsed sections in one container, each loaded on first open: *Trend and models* (a single-focus daily chart with `role=img` and a summary `aria-label`; a **Model / Provider** toggle where the Provider table lazily calls `usage.byProvider({days:30})` on first switch, has its own retry and follows refresh), *Usage records* (time, model/route, per-bucket breakdown, tokens and cost, with a 50/200 row toggle that keeps the chosen size), and *Advanced* (log-size limit, button-triggered ledger self-check via `usage.diagnose`, lazy quota-source catalog via `quota.catalog`, scope/price/consistency/replay details, and ledger rebuild with incremental `window` or full `full` modes — both require confirmation before `usage.recompute`, success refreshes the overview/self-check/limits, and failures are shown as-is).
- *Trend and models* adds a **Usage calendar** (`usage.calendar`): a 4/13/26/52-week heatmap with a Tokens / Cost switch, a selected-day readout and a keyboard-friendly range slider, plus summary stats for peak day, active days, current/longest streak and unpriced days.
- *Advanced* adds a **Pricing and peak** panel (`usage.prices`): price source, resolved rates, peak/holiday settings and recently unpriced models; fill an unpriced model with one click and add/edit/delete plugin-owned price overrides (`usage.prices.set`, stored in plugin state, subject to the read-only gate, confirmed and persisted, then costs are recalculated). Resolution order: `usagePrices` config > plugin overrides > local LiteLLM table > dated built-in DeepSeek rates; one override per provider+model, saved transactionally with immediate cost recalculation (no session-log replay), and mixed-currency days list per-currency amounts without summing.
- A chip at the bottom-left of the sidebar shows today's tokens and estimated spend, with peak state and price source in its tooltip.

### Settings → Models

- A compact **Temperature** strip at the bottom of the official Models page: one switch, quick levels (`0.00`–`1.00`), a custom 0–2 value in 0.05 steps, a visible warning line, and Save. When on, every `agent/request` carries that `temperature`; when off, only a value this plugin applied is removed so the provider default returns. State lives in the plugin's own `state.json`.
- **Time-context time zone override** (Models page **Model time zone** strip + `timezone.get`/`timezone.set`): rewrites the timestamp zone/offset and browser-zone policy line in the host `@deepseek-ai/dsh-time-context` reminder to one fixed IANA zone while keeping the real instant and elapsed duration. Toggle, pick or type any valid IANA zone (with autocomplete and live clock preview), or reset to `timeContextTimeZone` from `cordis.patch.yml`; saved in plugin `state.json` and effective on the **next model turn without restart**. Defaults to `timeContextTimeZone` (e.g. `America/Los_Angeles`).

### Which DSH versions it runs on

The plugin declares `>=0.2.1-rc.1 <0.3.0` and reports a verdict at runtime: `full`, `degraded` (readable reason), or `unavailable` (read-only fallback). Run the compatibility matrix before a release:

```bash
node scripts/compat-matrix.mjs --json /tmp/compat.json
```

---

## Install

Use the host's own plugin entry — never hand-edit the profile. `web` and `desktop` both load the same Web client.

```bash
# from npm (recommended)
dsh plugin --profile web add dsh-agent-control-center@0.40.0

# or from a packed tarball
npm pack                       # → dsh-agent-control-center-0.40.0.tgz
dsh plugin --profile web add ./dsh-agent-control-center-0.40.0.tgz

# or from a local checkout (absolute path)
dsh plugin --profile web add /home/me/dsh-agent-control-center
```

Pin an exact version when you need reproducibility. Then reload the Web GUI (or restart it when the host half mounts its route for the first time) and open **Settings → Agent Control Center**.

Check the channel without the browser:

```bash
curl -s http://127.0.0.1:3080/__agent-control-center/health
# → {"ok":true,"value":{"version":"0.40.0","modules":[ … 16 entries … ], …}}
```

### Upgrade

```bash
dsh plugin --profile web remove dsh-agent-control-center
dsh plugin --profile web add dsh-agent-control-center@<new version>
```

### Uninstall

```bash
dsh plugin --profile web remove dsh-agent-control-center
```

That removes the plugin, its HTTP route and its client bundle. Your data (`$DSH_HOME/dsh-agent-control-center/`: ledger, state, backups, templates, snapshots, temp packages, audit log) is kept — delete that directory yourself if you want it gone. Prefer to keep the plugin installed but silent? Set `enabled: false` in the profile's `cordis.patch.yml` entry: no route is mounted and nothing is collected.

### Verify what is installed

```bash
dsh plugin --profile web why dsh-agent-control-center
```

---

## First five minutes

1. **Settings → Agent Control Center → Overview** — check the attention strip, today's calls and the environment/status strip; expand *Technical details* only when you need the host and module summary.
2. **AGENTS.md** — pick a file, edit, save. Use **Templates** to insert a built-in or user template (or preview and apply a write through the save pipeline), **View effective instructions** under *Range and budget* to see the assembled text, and **Backups** to review or restore an earlier version.
3. **More** — open only the category you need: tools/runtime/instruction preview/sessions/workspace/remote. All are read-first, load on demand, and confirm writes.
4. **Diagnostics** — press **Recheck** when something looks wrong; expand *All checks* or *Technical details* (with its sub-views) for the full picture, or **Ask an AI** for a second opinion.
5. **Usage** — the ledger starts when the plugin is enabled; a day with no records shows dashes, never fabricated zeroes. Add prices in *Advanced* or configure `usagePrices` / `usagePriceTablePath`; otherwise the dated built-in DeepSeek rates apply. Use *Advanced* for ledger self-check/recompute, pricing and peak settings, and the quota-source guide.

---

## Screenshots

| | |
|---|---|
| ![Settings & About](docs/assets/about.png) | ![Model & time zone](docs/assets/about-model.png) |
| **Settings & About** — version and 16-module status card plus a left category list and right settings rows. | **Model & time zone** — temperature and time-context zone in one place, removed from the Models page footer. |
| ![Pricing & peak](docs/assets/about-pricing.png) | ![Toolbox](docs/assets/more.png) |
| **Pricing & peak** — peak windows (UTC with Beijing times), holidays, off-peak ratio and price overrides. | **Toolbox** — on-demand tools, runtime, session analysis, workspace and remote panels without a top-level tab. |
| ![AGENTS.md](docs/assets/agents.png) | ![Diagnostics](docs/assets/diagnostics.png) |
| **AGENTS.md** — editor, templates and scope/budget with session comparison and trend. | **Diagnostics** — problems first; passing checks omit boilerplate impact/action. |
| ![Usage](docs/assets/usage.png) | ![Usage calendar](docs/assets/usage-calendar.png) |
| **Usage** — pure analytics: spend, buckets, cache hit and quotas. | **Usage calendar** — 4/13/26/52-week heatmap, streaks, $/M average and period deltas. |

---

## How usage is counted

| Question | Answer |
| --- | --- |
| Where do the numbers come from? | `session/event` while the plugin runs, plus a bounded replay of the session log at boot; nothing is estimated and no remote API is used. |
| Why four buckets? | The host's own `TokenUsageProjection` defines uncached input, output, cache read and cache write as disjoint. Reasoning is already inside output, so it is shown but never added twice. |
| What stops double counting? | A per-session `seq` cursor, fork-inherited prefixes skipped, and a replay that is idempotent by construction. |
| Which prices are used? | `usagePrices` > plugin price overrides (edited in Usage → Advanced) > local LiteLLM table > dated built-in DeepSeek family rates. The built-in table matches by model family, so `deepseek/…`, `~deepseek/…` and suffixes such as `-1017`, `-eco`, `-latest` all bill at the published rate; `usagePrices` is how a route with a different or zero price is expressed. A provider-scoped entry always beats a model-only one. |
| Why is a huge token count so cheap? | Cache reads are billed at a fraction of the input rate; the headline card shows the cache-hit rate on a cache-capable scope. |
| Peak / off-peak? | DeepSeek's published UTC windows. Each fact is classified at fold time, so peak and off-peak tokens are priced separately instead of guessing per day. |
| Unpriced rows? | Reported as an unpriced count; an unpriced route is never rendered as `0`. |
| How do I verify or rebuild the ledger? | *Advanced* runs a read-only self-check (`usage.diagnose`) and, after confirmation, a `window` or `full` recompute (`usage.recompute`). |

---

## Configuration

Everything lives in the profile's `cordis.patch.yml` entry; a typo fails at load instead of silently disabling the plugin.

| Key | Default | Purpose |
| --- | --- | --- |
| `enabled` | `true` | Mount the section, its route and its client bundle |
| `storageDir` | `$DSH_HOME/dsh-agent-control-center` | Where the ledger, state, backups, templates and snapshots live |
| `usagePrices` | `[]` | Hand-written rates: `{provider?, model, currency?, input, output, cacheRead?, cacheWrite?, offPeak?, offPeakRatio?}` per 1M tokens |
| `usagePriceTablePath` | `''` | Local LiteLLM `model_prices_and_context_window.json` |
| `timeContextTimeZone` | `''` | Default IANA zone for the time-context override; editable live in the Models page time-zone card (state override stored in `state.json`) |
| `STATE settings.timezone` / `timezoneEnabled` | unset (follows `timeContextTimeZone`) | Switch and IANA zone saved by the Models page time-zone card, effective on the next model request |
| `usageRetentionDays` | `180` | Ledger retention window |
| `usageOffPeakRatio` | `0.5` | Off-peak fraction, applied only to prices that declare it |
| `quotaProviders` | `[]` | Explicit quota sources; empty means no explicit source |
| `quotaAutoDetect` | `true` | Adopt providers this profile actually routes |
| `STATE pricing.overrides` | `[]` | Plugin-owned price overrides edited in Usage → Advanced (`usage.prices.set`); resolved after config, before table/built-in |

Full list and semantics: [docs/19-FEATURE-MAP.md](docs/19-FEATURE-MAP.md).

---

## Security and privacy posture

- **No fabricated data.** A host service that is missing yields `PARTIAL` or an explicit reason; an unmeasured value is never shown as `0`.
- **Writes stay scoped and explicit.** Plugin state lives in its own storage directory. The only host-side or external writes are actions you confirm: saving/restoring instruction files (host `fs` with backup and version guard), applying a template to an existing instruction file, user-template create/update/delete/import (plugin template directory only), writing an import snapshot (plugin-owned `meta/imports/` only), time-zone override on the Models page (`timezone.set`, plugin `state.json` only), price overrides (`usage.prices.set`, plugin `state.json` only), and Cloudflare tunnel/DNS changes in Remote access. While the compatibility verdict is read-only, all host-write methods (`agents.save`/`agents.restore`, `sessions.archive`/`sessions.unarchive`, `templates.apply`/`templates.create`/`templates.update`/`templates.delete`/`templates.import`, `meta.importApply`, `diagnostics.fix`, `remote.apply`, `usage.prices.set`, `timezone.set`, `prefs.set`, `quota.opendesign.start`/`quota.opendesign.poll`/`quota.opendesign.signOut`) return `forbidden`; read-only inspection and previews remain available.
- **No credential handling beyond the host.** Quota keys resolve through `credentials`; the OpenDesign sign-in stores its control key there too. The Cloudflare API token is stored in plugin state or read from `CLOUDFLARE_API_TOKEN`, never echoed in responses or audit records; a connector token is shown once so you can start the connector yourself.
- **No source-trust fence of its own.** The host's `connection` admits every route first; the plugin only forwards and records that verdict. `config.allowedOrigins` is still accepted for old configurations and shown in Diagnostics, but it no longer participates in source-trust decisions — use the host's `--trusted-host` / `publicUrl` / BrowserAuth.
- **No subprocesses and no tool execution.** Workspace packaging reads through the host `fs` service and writes the archive only to plugin storage; tools are listed and analyzed, never executed. Sessions offer archive/unarchive only, never deletion. Remote access starts no local process and only returns connector instructions.
- **Network only on request.** Usage accounting makes no network calls; quota checking runs only for explicit sources or auto-detected routes; Remote access calls Cloudflare only after explicit clicks; the Diagnostics origin probe is a local read-only loopback request.

---

## Troubleshooting

| Symptom | Meaning |
| --- | --- |
| The section is absent from Settings | The host half did not mount: reload or restart the Web GUI after installing. |
| `unavailable` / `未知` on a probe | The host exposes no basis for a verdict; unavailable values carry a reason instead of a number. |
| Usage stays empty | The ledger starts when the plugin is enabled; a brand-new install has nothing to show until a model call happens. |
| A model shows “未定价” | No price matched: add it to `usagePrices` or point at a price table. |
| Quota section is missing | No quota source is configured; add `quotaProviders` in the profile and reload. |
| A write is refused as read-only | The compatibility verdict is `readOnly` (untested or unknown DSH version): host-write methods are blocked; check *Technical details → Compatibility* in Diagnostics. |
| Remote Apply or an import apply is refused | These are host-write methods covered by the same read-only gate; reads and previews still work. |
| Workspace package hits a limit | The archive is capped at 5,000 files, 256 MiB total, 32 MiB per file and depth 24; narrow the root or adjust ignore rules. |

---

## Documentation

| Topic | File |
| --- | --- |
| Contract, host integration, source-trust rules | [docs/01-CONTRACT.md](docs/01-CONTRACT.md) |
| User guide: one scenario per page/panel | [docs/07-GUIDE.md](docs/07-GUIDE.md) |
| Feature and API map | [docs/19-FEATURE-MAP.md](docs/19-FEATURE-MAP.md) |
| Usage analytics: buckets, prices, peak windows, audit | [docs/21-USAGE-ANALYTICS.md](docs/21-USAGE-ANALYTICS.md) |
| Which host service each feature uses | [docs/22-NATIVE-API.md](docs/22-NATIVE-API.md) |
| Architecture | [docs/09-ARCHITECTURE.md](docs/09-ARCHITECTURE.md) |
| Workspace packaging (and the retired session-export module) | [docs/11-EXPORT.md](docs/11-EXPORT.md) |

Requires DSH `>=0.2.1-rc.1 <0.3.0`.
[CHANGELOG.md](CHANGELOG.md) · MIT.
