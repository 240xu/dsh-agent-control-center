# dsh-agent-control-center

[English](README.md) | [中文](README.zh.md)

**A calm control room for a [DSH] profile.** `Settings → Agent Control Center` is streamlined into **three entries**: **Settings & About** (opens on *Model & time zone* by default, with a compact identity card and horizontal category tabs: Model & time zone / Usage / Pricing & peak / Quotas / Advanced & backups / Tools / Environment), **AGENTS.md** and **Diagnostics** — plus `Settings → Usage`, a dedicated first-level read-only analytics view.

Built only on official host services: it never fabricates a number, never spawns a subprocess and never executes a tool to probe it, and keeps its own state in one directory under `$DSH_HOME`. Usage accounting makes no network requests. Quota checking contacts only providers explicitly configured in `quotaProviders` or sources auto-detected from this profile's active routes while `quotaAutoDetect` is on (the default); set `quotaAutoDetect: false` and leave `quotaProviders` empty to keep quota checking fully offline. Since 0.41.0 the plugin **never modifies Cloudflare tunnels/DNS and never stores Cloudflare tokens** — it stays focused on local administration, read-only checks and plugin-owned storage.

![Agent Control Center · Settings & About](docs/assets/about.png)

*Settings & About on a real deployment: compact identity card, horizontal category tabs and a hot settings hub.*

---

## What it gives you

### Settings → Agent Control Center (three entries)

- **Settings & About** (default category: **Model & time zone**) — a compact identity card at the top (name, version badge, `11/11 modules ready`, read-only/writable state, DSH/Profile/Node line, today's tokens and estimated spend, plus **Refresh / AGENTS.md / Diagnostics** shortcuts), followed by horizontal category tabs:
  - **Model & time zone** — sampling temperature switch, quick levels and custom value (**Save temperature**, applied on the next model request) and model time-context zone override (**Save time zone**, rewriting the timestamp zone offset and browser-zone policy line in host `@deepseek-ai/dsh-time-context` reminders, applied on the next turn without restart, with one-click reset to `timeContextTimeZone`). Neither strip is duplicated on the official Models page footer.
  - **Usage** — live collection switch (instant via `usage.setEnabled`), per-session log size limit entered in **MiB** (converted to bytes and saved through `prefs.set`) and ledger retention days (7–730). Replay window days, max sessions per replay and records scan session cap fold under *Advanced replay parameters*.
  - **Pricing & peak** — built-in DeepSeek rate switch (with a persistent warning when turned off, since unmatched models become unpriced) and off-peak ratio (`0.1–1`). The *Advanced* disclosure holds the outlier threshold (`2–20`), holidays (`Asia/Shanghai` dates) and a peak-window editor (select **UTC** times with a live **Beijing** time preview; window edits only affect newly folded events — rebuild historical days from Usage → *Data maintenance*). **Manage overrides…** opens the price-override and unpriced-model modal (`usage.prices.set`, persisted in plugin state and recalculated immediately without replay).
  - **Quotas** — auto-detect quota sources (`quotaAutoDetect`) and probe local tool logins (`quotaDetectLocalLogins`, off by default). The *Advanced* disclosure holds cache seconds, `quotaProxy` and custom `quotaProviders` JSON (`apiKey` shows `[redacted]` and is preserved when unchanged; prefer `apiKeyEnv`), plus a collapsible read-only *Quota source catalog* (`quota.catalog`).
  - **Advanced & backups** — max backups per file `maxBackups` (`1–200`).
  - **Tools** — `src/client/components/tools-panel.js`: tool search, source filter, tool list and click-to-view description / Schema / visibility details (`tools.list` / `tools.detail`). Strictly read-only: tools are never executed or probed.
  - **Environment** — placed last and deduplicated from the card: install directory, working directory, storage root, capability/count summary and the 11-module status table (`overview.summary`).
  - **Unified settings interaction**: all `prefs` settings use a **single category draft** — incremental `edits` and staged `reset`s (row-level *Reset* stages rather than calling RPC immediately), per-row exact range errors with inline messages, and one sticky bottom save bar per category that submits one atomic `prefs.set({ entries, reset })`. Switching categories with unsaved edits opens a confirmation modal, and unrelated refreshes never clobber drafts. All **16** hot-editable fields (`EDITABLE_CONFIG_FIELDS`) live in `settings.configOverrides` inside `state.json` — `cordis.patch.yml` is never touched.
- **AGENTS.md** — file selector, editor, and toolbar with Templates, Backups and **View effective instructions** (moved onto the toolbar so no disclosure needs expanding). All 11 core validation rules always report in full (no *Ignore check* feature). Save uses confirmation, pre-write backup, optimistic locking (version/hash guard) and read-back verification; conflict dialogs offer reload or backed-up overwrite, and truncated diffs are flagged. The *Range and budget* disclosure shows working directory, project root, budget and the instruction chain (path, source, bytes and effective/duplicate/budget-omitted/truncated badges). **View effective instructions** calls `agents.render({ cwd })` directly and shows read-only text and metadata without writing files or trend samples to `state.json`. The **Templates** modal has *Use* / *Manage* modes: built-in and user templates, variable forms with required-field validation, *Preview write* (`templates.preview` diff → confirm → `templates.apply` through the backup + optimistic-lock pipeline), and user-template create/edit/delete (confirmed)/import/export JSON stored only in the plugin's own `templates/` directory. Built-in templates are read-only.
- **Diagnostics** — conclusion line (`All good` or `N items need attention`) with **Recheck** and **Export report** (the *Generate AI follow-up* prompt panel is removed). Problem cards carry a severity left border (`error` / `warn`) and stay expanded with impact, suggestion and evidence; instruction-chain issues link **Open AGENTS.md**. *All checks* groups passing checks by `x/y` without boilerplate impact/action copy. **Export report** produces Markdown or JSON (`diagnostics.export`); previews over 60,000 characters note truncation while copy/download remains full. *Technical details* lazily loads `health.summary` on first open and offers on-demand sub-views (Overview / Plugins / Settings / Sections / Drift / Compatibility / Origins) calling `health.plugins` / `health.settings` / `health.sections` / `health.drift` / `health.compat` / `health.origins`. Drift offers an optional `includeBundles:true` deep check; Origins shows local listener/address and recent verdicts only (no loopback self-probe). Safe fixes touch plugin-owned storage only and require confirmation.

### Settings → Usage (dedicated first-level read-only view)

- Top row: date navigation (`‹ date ›` plus *Back to today* when not today), the collection switch (`role=switch`), last update time and **Refresh** (reloads both usage and quotas).
- One headline card: **four metric columns and four bucket cells stay in a 4-column grid** (`.acc-metric-grid` / `.acc-bucket-grid`, with a `.acc-usage-page` container query falling back to 2×2 on narrow widths). Metrics are spend, total tokens, calls and cache-hit rate (peak badge and `+N unpriced` badge); buckets are uncached input, cache read, cache write and output. Missing or multi-currency totals show `—`, never a guessed USD amount.
- The quota card appears only when `quota.list` returns available sources: source count and **Refresh quota** in the header, two-line source rows, with full window bars, detection details and OpenDesign sign-in under *Quota details*.
- Three collapsed disclosures, loaded on first expand:
  - **Trend and models**: the **Usage calendar** (`usage.calendar`, 4/13/26/52-week heatmap, Tokens/Cost toggle, a compact range slider `.acc-heatmap-range` next to the selected-day readout, peak/streak/unpriced stats), the Model / Provider toggle (Provider lazily calls `usage.byProvider` on first switch), and a **3-column model table**: ① Model (name, provider subline and `$/M` average) ② Tokens (tokens and calls subline) ③ Cost (amount, period delta and outlier badge).
  - **Usage records**: time, model/route, bucket breakdown, tokens and cost (50 / 200 row toggle).
  - **Data maintenance** (renamed from *Advanced* — log-limit and price settings moved to *Settings & About*): ledger self-check (`usage.diagnose` button), scope/retention/caliber/replay/consistency key-values, and confirmed incremental `window` or full `full` rebuild (`usage.recompute`).
- A chip at the bottom-left of the sidebar shows today's tokens and estimated spend (polled every 60s; server `usage.today` cache TTL is 90s and is invalidated immediately after price edits).

### Which DSH versions it runs on

The plugin declares `>=0.2.1-rc.1 <0.3.0` and reports a runtime verdict: `full`, `degraded` (with readable reasons) or `unavailable` (read-only fallback). Run the compatibility matrix before a release:

```bash
node scripts/compat-matrix.mjs --json /tmp/compat.json
```

---

## Upgrading from an older version: what was retired in 0.41.0

0.41.0 removes features ordinary users rarely need. Backend modules drop from 16 to **11**, RPC methods drop from 105 to **56** (49 removed), and `client.js` shrinks from ~983 KB to ~685 KB. Where the old features went:

| Retired feature | Removed module / RPC | Why and what to use now |
| --- | --- | --- |
| Workspace ZIP packaging and download | `workspace` module, `workspace.pack.*`, `GET /pack?token=…` | Ordinary archiving is handled by `git` or OS tools. The ZIP route and `lib/core/zip.js` were removed too. |
| Cloudflare tunnel/DNS creation and token custody | `remote` module, `remote.*`, `remoteProxy` | Modified external Cloudflare infrastructure and stored an API token in `state.json`, conflicting with a read-only-first plugin. Source trust belongs to the host (`--trusted-host` / `publicUrl` / BrowserAuth); manage nps/cloudflared/nginx with your existing ops tooling. On upgrade, old `state.remote` (including any token) is **automatically wiped**. |
| Runtime Agent/Preset roster and config snapshot "import/export" | `meta` module, `meta.*` | The roster duplicated host *Settings → Agent presets*, and "import" only wrote a plugin-owned snapshot under `meta/imports/` without changing host configuration. |
| Session management / analysis panel | `sessions` module, `sessions.*` | Session listing, archive and deletion already live in the official sidebar and *Settings → Session manager* (message-ops). Session health checks in Diagnostics remain (read-only queries against host `sessionQuery`). |
| Standalone instruction-preview module and More page | `instruction` module, `instruction.*`, More instruction tab | Duplicated AGENTS' `agents.render`. *View effective instructions* now lives on the AGENTS toolbar, calls `agents.render`, and writes no trend samples. |
| AGENTS.md *Ignore check* | `agents.ignored`, persisted `ignoredIssues` | All 11 core rules always report in full; fingerprint ignore lists that go stale on edits are gone (`ignoredIssues` is cleaned up). |
| Diagnostics *Generate AI follow-up* | `diagnostics.prompt`, `PromptPanel` | Copy-paste prompt assembly is a transitional workflow inside a native Agent GUI. Use **Export report** (Markdown / JSON, `diagnostics.export`) to share or archive. |
| Diagnostics loopback origin self-probe & `allowedOrigins` | `health.origins({ probe: true })`, loopback self-requests | If Settings opens, host origin admission already passed. `health.origins` now returns only local listener/address and recent verdicts. |
| Dead RPCs and boilerplate `<id>.summary` methods | See list below | Every remaining one of the 56 RPCs has a real consumer. |
| 4 dead config fields | `exposeDelete`, `aiAnalysisEnabled`, `allowedOrigins`, `remoteProxy` | Removed from `CONFIG_DEFAULTS` and added to `REMOVED_FIELDS`: leftover entries in `cordis.patch.yml` are **warned about and ignored, never fail loading**. |

**Other removed dead RPCs**: `agents.list` (use `agents.files`), `agents.summary` (use `agents.files` or `overview.summary`), `diagnostics.summary`, `overview.summary.short`, `templates.render` (internal `renderTemplate` still powers `templates.get` / `preview` / `apply`), and `tools.summary` / `quota.summary` / `prefs.summary` / `temperature.summary` / `timezone.summary` / `templates.summary` (`templates.list` already returns `builtin`/`user`/`problem` counts).

**Preserved data**: historical AGENTS.md backups, built-in templates and your user templates (`templates/` plus `templates.export`/`templates.import` for template files — unrelated to the removed `meta` snapshot export) are untouched. On `state.json` read, legacy `settings.limits.maxLogBytes` is migrated into `settings.configOverrides.usageMaxLogBytes` and removed, and stale keys such as `settings.workspacePack`, `state.trend` and `state.meta` are cleaned up.

---

## Install

Use the host's own plugin entry — never hand-edit the profile. `web` and `desktop` both load the same Web client.

```bash
# from npm (recommended)
dsh plugin --profile web add dsh-agent-control-center@0.41.0

# or from a packed tarball
npm pack                       # → dsh-agent-control-center-0.41.0.tgz
dsh plugin --profile web add ./dsh-agent-control-center-0.41.0.tgz

# or from a local checkout (absolute path)
dsh plugin --profile web add /home/me/dsh-agent-control-center
```

Pin an exact version when you need reproducibility. Reload the Web GUI (restart it when the host half mounts its route for the first time) and open **Settings → Agent Control Center**.

Check the channel without the browser:

```bash
curl -s http://127.0.0.1:3080/__agent-control-center/health
# → {"ok":true,"value":{"version":"0.41.0","modules":[ … 11 entries … ], …}}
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

That removes the plugin, its HTTP routes and its client bundle. Your data (`$DSH_HOME/dsh-agent-control-center/`: ledger, `state.json`, backups, user templates, audit log) is kept — delete that directory yourself if you want it gone. Prefer to keep the plugin installed but silent? Set `enabled: false` in the profile's `cordis.patch.yml` entry: no route is mounted and nothing is collected.

### Verify what is installed

```bash
dsh plugin --profile web why dsh-agent-control-center
```

---

## First five minutes

1. **Settings → Agent Control Center → Settings & About** — starts on *Model & time zone*; switch among the horizontal tabs for usage, pricing & peak, quotas, backups, tools and environment, then press the single sticky save bar once.
2. **AGENTS.md** — pick a file and save; **Templates** inserts or applies built-in/user templates with variable forms and diff preview; **View effective instructions** on the toolbar calls `agents.render` directly, and *Range and budget* shows the chain and budget meter; **Backups** restores older versions.
3. **Diagnostics** — press **Recheck** when something looks wrong; expand problem cards or *All checks* / *Technical details*, and use **Export report** (Markdown / JSON) to share or archive.
4. **Usage** (first-level entry in the left settings nav) — the ledger starts recording once enabled. Read spend and buckets, check quotas, and expand *Trend and models*, *Usage records* or *Data maintenance* on demand. Prices and overrides live under *Settings & About → Pricing & peak*.

---

## Screenshots

| | |
|---|---|
| ![Settings & About](docs/assets/about.png) | ![Model & time zone](docs/assets/about-model.png) |
| **Settings & About** — compact identity card, horizontal category tabs and unified settings rows. | **Model & time zone** — temperature and time-context zone in one place, off the Models footer. |
| ![Pricing & peak](docs/assets/about-pricing.png) | ![Tool inventory](docs/assets/tools.png) |
| **Pricing & peak** — off-peak ratio, peak windows (UTC with Beijing preview), holidays and overrides. | **Tool inventory** — search, source filter and description/Schema/visibility details, read-only. |
| ![AGENTS.md](docs/assets/agents.png) | ![Diagnostics](docs/assets/diagnostics.png) |
| **AGENTS.md** — editor, templates, backups, toolbar preview and scope/budget. | **Diagnostics** — issues first with severity accent, export and technical sub-views. |
| ![Usage](docs/assets/usage.png) | ![Usage calendar](docs/assets/usage-calendar.png) |
| **Usage** — pure analytics: 4-column metrics/buckets, quotas and records. | **Usage calendar** — 4/13/26/52-week heatmap, streaks and the 3-column model table. |

---

## How usage is counted

| Question | Answer |
| --- | --- |
| Where do the numbers come from? | `session/event` while the plugin runs, plus a bounded replay of session logs at boot; nothing is estimated and no remote API is used. |
| Why four buckets? | The host's `TokenUsageProjection` defines uncached input, output, cache read and cache write as disjoint. Reasoning is already inside output, so it is never added twice. |
| What stops double counting? | A per-session `seq` cursor, fork-inherited prefixes skipped, and an idempotent replay. |
| Which prices are used? | `usagePrices` config > plugin-owned price overrides (*Settings & About → Pricing & peak → Manage overrides…*) > local LiteLLM table (YAML `usagePriceTablePath`) > dated built-in DeepSeek family rates. Built-ins match by model family (`deepseek/…`, `~deepseek/…`, `-1017`, `-eco`, `-latest`), and provider-scoped entries beat model-only entries. |
| Why is a huge token count so cheap? | Cache reads cost a fraction of input; the headline card shows cache-hit rate on a cache-capable scope. |
| Peak / off-peak? | DeepSeek's published UTC windows classified per event time, plus `Asia/Shanghai` calendar holidays billed fully off-peak. |
| Unpriced rows? | Reported as a `+N unpriced` count, never as `0` (if many models become unpriced, check whether *Built-in DeepSeek rates* was turned off). |
| How do I verify or rebuild the ledger? | *Data maintenance* runs a read-only self-check (`usage.diagnose`) and, after confirmation, a `window` or `full` rebuild (`usage.recompute`). |

---

## Configuration

Written in the profile's `cordis.patch.yml` entry. Unknown keys or invalid types/ranges fail at load, **except** keys in `REMOVED_FIELDS` (the four retired fields below plus legacy `autoContinue*`), which are warned about and ignored.

| Key | Default | Purpose | Hot-editable in Settings & About? |
| --- | --- | --- | --- |
| `enabled` | `true` | Mount sections, HTTP routes and client bundle | No (`cordis.patch.yml`) |
| `storageDir` | `$DSH_HOME/dsh-agent-control-center` | Location of ledger, `state.json`, backups, templates and audit log | No |
| `maxBackups` | `20` | Max backups per file (`1–200`) | Yes |
| `usageMaxLogBytes` | `134217728` (128 MiB) | Per-session log size limit in bytes (entered as MiB in UI) | Yes |
| `usageRetentionDays` | `180` | Ledger retention days (`7–730`) | Yes |
| `usageReplayDays` / `usageReplaySessions` | `30` / `200` | Replay window days and max sessions per replay | Yes (advanced) |
| `usageRecordsSessions` | `20` | Session logs scanned for Usage records | Yes (advanced) |
| `usageBuiltinPrices` / `usageOutlierFactor` | `true` / `3` | Built-in DeepSeek rates toggle and price outlier factor (`2–20`) | Yes |
| `usageOffPeakRatio` / `usagePeakWindows` / `usagePeakHolidays` | `0.5` / DeepSeek UTC windows / `[]` | Off-peak ratio, peak windows (UTC) and holidays (`Asia/Shanghai`) | Yes |
| `quotaProviders` / `quotaAutoDetect` / `quotaDetectLocalLogins` / `quotaCacheSeconds` / `quotaProxy` | `[]` / `true` / `false` / `300` / `''` | Quota sources, auto-detect, cache and proxy | Yes |
| `usagePrices` | `[]` | Hand-written rates: `{provider?, model, currency?, input, output, cacheRead?, cacheWrite?, offPeak?, offPeakRatio?}` per 1M | No (YAML `usagePrices` has top priority) |
| `usagePriceTablePath` | `''` | Local LiteLLM `model_prices_and_context_window.json` (bounded 20 MiB read; rejects `/proc`, `/sys`, `/dev`) | No (YAML only) |
| `cacheTtlMs` | `null` | Read-through cache TTL (ms integer, null or per-module map; dynamic TTL applies immediately) | No (YAML only) |
| `timeContextTimeZone` | `''` | Default IANA zone for model time-context override (UI override stored via `timezone.set`) | Via `timezone.set` |

`EDITABLE_CONFIG_FIELDS` contains **16** entries: `maxBackups`, `usageMaxLogBytes`, `usageRetentionDays`, `usageReplayDays`, `usageReplaySessions`, `usageRecordsSessions`, `usageBuiltinPrices`, `usageOutlierFactor`, `usageOffPeakRatio`, `usagePeakWindows`, `usagePeakHolidays`, `quotaAutoDetect`, `quotaDetectLocalLogins`, `quotaCacheSeconds`, `quotaProxy`, `quotaProviders`. Overrides are stored in `state.json` under `settings.configOverrides` and applied in place on `core.config`, so the next read sees the new value.

**Read-only gate `HOST_WRITE_METHODS` (16 entries)**: `agents.save`, `agents.restore`, `templates.apply`, `templates.create`, `templates.update`, `templates.delete`, `templates.import`, `diagnostics.fix`, `usage.prices.set`, `timezone.set`, `temperature.set`, `usage.setEnabled`, `prefs.set`, `quota.opendesign.start`, `quota.opendesign.poll`, `quota.opendesign.signOut`. All 16 return HTTP 403 `forbidden` when compatibility is not ready or `readOnly === true`.

---

## Security and privacy posture

- **No fabricated data.** Missing services yield `PARTIAL` or a reason; unmeasured values render `—` or a reason, never `0`.
- **Writes stay scoped and explicit.** Host-side writes happen only when you confirm them: saving/restoring instruction files (host `fs` with backup and version guard) and applying templates to an existing instruction file. Other writes touch only plugin-owned storage: `prefs.set` overrides, `timezone.set`, `usage.setEnabled`, `usage.prices.set`, user templates, `diagnostics.fix` on plugin-owned storage and OpenDesign login credentials (`quota.opendesign.*`).
- **No external infrastructure credential custody.** Quota keys resolve through host `credentials`; OpenDesign stores its control key there too. Cloudflare API tokens are no longer stored (legacy `state.remote` is wiped).
- **No source-trust fence of its own.** Source trust belongs to host `connection` and `--trusted-host` / `publicUrl` / BrowserAuth. `allowedOrigins` is retired into `REMOVED_FIELDS` (warned and ignored); `health.origins` only reads local listener/recent-request state and makes no self-probe requests.
- **No subprocesses and no tool execution.** Tools are listed and inspected, never executed; diagnostic session checks are read-only queries against `sessionQuery`; no workspace archives are built.
- **Network only when needed.** Usage accounting makes no network requests; quota checks contact only explicit sources or auto-detected routes (offline completely when `quotaAutoDetect: false` and `quotaProviders: []`).

---

## Troubleshooting

| Symptom | Meaning |
| --- | --- |
| The section is absent from Settings | The host half did not mount: reload or restart the Web GUI after installing. |
| `unavailable` / `unknown` on a check | The host exposes no basis for a verdict; unavailable values carry a reason. |
| Usage stays empty | The ledger starts when the plugin is enabled; nothing shows until a model call happens. |
| Many models show unpriced | Check whether *Built-in DeepSeek rates* is turned off in *Settings & About → Pricing & peak*, or add overrides via *Manage overrides…*. |
| Quota card is missing | No quota source is configured or detected; enable auto-detect or add sources under *Settings & About → Quotas*. |
| A write is refused as read-only | Compatibility verdict is `readOnly` (untested/unknown DSH version): the 16 `HOST_WRITE_METHODS` are blocked; check *Diagnostics → Technical details → Compatibility*. |
| Startup log warns about removed config keys | `exposeDelete` / `aiAnalysisEnabled` / `allowedOrigins` / `remoteProxy` (or legacy `autoContinue*`) are retired. The warning is harmless; you can delete those lines from `cordis.patch.yml`. |

---

## Documentation

| Topic | File |
| --- | --- |
| Contract, host integration, source-trust rules | [docs/01-CONTRACT.md](docs/01-CONTRACT.md) |
| User guide: scenario per page | [docs/07-GUIDE.md](docs/07-GUIDE.md) |
| Feature and API map | [docs/19-FEATURE-MAP.md](docs/19-FEATURE-MAP.md) |
| Usage analytics: buckets, prices, peak windows, audit | [docs/21-USAGE-ANALYTICS.md](docs/21-USAGE-ANALYTICS.md) |
| Which host service each feature uses | [docs/22-NATIVE-API.md](docs/22-NATIVE-API.md) |
| Architecture | [docs/09-ARCHITECTURE.md](docs/09-ARCHITECTURE.md) |

Requires DSH `>=0.2.1-rc.1 <0.3.0`.
[CHANGELOG.md](CHANGELOG.md) · MIT.
