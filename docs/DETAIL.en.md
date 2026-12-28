# Agent Control Center · plugin details

> Read by the DSH plugin manager through `locale/en.json` → `meta.detail`.

## What it is (0.41.0 streamlined edition)

`dsh-agent-control-center` is a calm, local-first DSH plugin: **3 console entries + 1 dedicated Usage analytics view** for managing `AGENTS.md` files and templates, everyday plugin preferences (temperature, model time zone, usage, pricing/peak, quotas and backups), a read-only tool inventory, real token spend and subscription quotas, and health diagnostics.

- **Official DSH services only**: no third-party plugin dependencies, no child processes, no tool execution for probing, no edits to `cordis.patch.yml` and no writes to session logs.
- **No external infrastructure writes**: since 0.41.0 it does **not** create Cloudflare tunnels/DNS records and does **not** store Cloudflare tokens. Source trust belongs to the host (`--trusted-host` / `publicUrl` / BrowserAuth).
- **No fabricated numbers**: missing values show `—` or an explicit reason, never `0`; mixed currencies are never summed into a guessed total.
- **Hot preferences**: **16** config fields can be edited in *Settings & About*, stored in `settings.configOverrides` inside plugin-owned `state.json`, taking effect on the next read without touching YAML.

## Entries

### `Settings → Agent Control Center` (three entries)

| Entry | What it does |
|---|---|
| **Settings & About** (opens on *Model & time zone*) | Compact identity card at the top (version, `11/11 modules ready`, read-only/writable badge, today's tokens/spend) + horizontal category tabs:<br>• **Model & time zone**: sampling temperature (*Save temperature*) and model time-context IANA zone override (*Save time zone*, next-turn effect, resets to `timeContextTimeZone`).<br>• **Usage**: live collection switch (instant), per-session log limit in **MiB**, retention days; replay/scan knobs fold under *Advanced replay parameters*.<br>• **Pricing & peak**: built-in DeepSeek rates switch (with a warning when off) and off-peak ratio; *Advanced* holds outlier factor, `Asia/Shanghai` holidays and peak windows (UTC input with Beijing time preview); *Manage overrides…* modal adds/edits/deletes price overrides.<br>• **Quotas**: auto-detect and local-login switches; *Advanced* holds cache seconds, `quotaProxy` and custom `quotaProviders` JSON (`apiKey` displays `[redacted]`).<br>• **Advanced & backups**: max backups per file.<br>• **Tools**: search, source filter and tool description/Schema/visibility details (read-only).<br>• **Environment**: install/cwd/storage paths and the 11-module status table.<br><br>All `prefs` settings in a category share **one sticky bottom save bar** that submits a single atomic `prefs.set({ entries, reset })`. Row-level reset is staged, invalid inputs show inline range errors without clearing drafts, and switching tabs with unsaved edits asks for confirmation. |
| **AGENTS.md** | Chain discovery and editor, all 11 validation rules reported in full, pre-save backup + optimistic-lock conflict diff + backup restore, toolbar **View effective instructions** (calls `agents.render` directly, read-only), *Range and budget* chain/budget meter, and a *Use / Manage* templates modal (built-in + user templates, variable forms, `templates.preview` → `templates.apply` write preview, user template CRUD and template JSON import/export via `templates.import` / `templates.export`). |
| **Diagnostics** | Issue-first cards with severity left borders, *All checks* folded with passing counts and no boilerplate noise on passing checks, safe fixes for plugin-owned storage only, **Export report** (Markdown / JSON, redacted), and on-demand lazy-loaded *Technical details* (plugins / settings / sections / drift / compatibility / local origins view). |

### `Settings → Usage` (separate first-level view, read-only dashboard)

- **Headline card**: spend, total tokens, calls and cache-hit rate in a 4-column grid, with input / cache read / cache write / output buckets also in 4 columns (auto 2×2 in narrow containers); `+N unpriced` badges and `—` for mixed currencies.
- **Quota card**: appears only when sources are available; full progress bars and OpenDesign sign-in live under *Quota details*.
- **Three disclosures** (lazy-loaded on first expand):
  - **Trend and models**: 4/13/26/52-week usage calendar heatmap (Tokens/Cost toggle, compact day-picker slider) plus a **3-column model table** (Model & `$/M` rate / tokens & calls / cost, period delta and outlier badge), with a Provider toggle.
  - **Usage records**: per-call rows (50/200 toggle).
  - **Data maintenance**: ledger self-check (`usage.diagnose`) and confirmed `window`/`full` rebuild (`usage.recompute`) plus accounting scope facts. Log-limit and price settings now live in *Settings & About*.

## What was retired in 0.41.0 (for existing users)

Backend modules drop from 16 to **11** and RPC methods from 105 to **56**:

- **Workspace ZIP packaging**: removed (use `git` or OS archive tools), along with the `/pack` download route.
- **Cloudflare tunnel/DNS provisioning and token custody**: removed (no external Cloudflare mutations, no stored CF token; legacy `state.remote` tokens are wiped on first state read). Use host `--trusted-host` / `publicUrl` for public exposure and your existing nps/cloudflared/nginx setup for tunnels.
- **Runtime Agent/Preset roster and snapshot "import/export"**: removed (roster lives in official *Settings → Agent presets*; the old "import" only wrote plugin-owned snapshots and never changed host config). Note that **AGENTS.md user-template import/export (`templates.import` / `templates.export`) is still included!**
- **Session management/analysis panel**: removed (use the host sidebar or *Settings → Session manager*). Read-only session health checks in Diagnostics remain.
- **Standalone instruction-preview panel and *Ignore check***: removed/merged. Preview lives on the AGENTS toolbar via `agents.render`; all 11 rules report in full.
- **Diagnostics *Generate AI follow-up***: removed — use **Export report** to share with an Agent or archive.
- **4 dead config fields** (`exposeDelete`, `aiAnalysisEnabled`, `allowedOrigins`, `remoteProxy`): removed into `REMOVED_FIELDS`. Old `cordis.patch.yml` files containing them only log a **warning** and continue loading normally.

## Data, privacy and limits

- Plugin data lives in `$DSH_HOME/dsh-agent-control-center/` (configurable via `storageDir`): `state.json`, `usage-ledger.json`, `backups/`, `templates/` and `audit.jsonl`. Audits record only operation, target and outcome — never file bodies or credential values.
- Usage accounting makes **no** network requests. Quota checks contact only explicit `quotaProviders` or auto-detected routes (set `quotaAutoDetect: false` and leave `quotaProviders: []` for complete offline mode). The plugin never issues model calls.
- Price precedence: `usagePrices` (YAML) > plugin price overrides (*Pricing & peak → Manage overrides…*) > local LiteLLM table (YAML `usagePriceTablePath`, capped at 20 MiB) > built-in dated DeepSeek rates.
- Templates apply only to existing instruction files through the backup + optimistic-lock save pipeline; built-in templates are read-only.
- When compatibility is `readOnly`, the 16 `HOST_WRITE_METHODS` (`agents.save`/`agents.restore`, `templates.apply`/`create`/`update`/`delete`/`import`, `diagnostics.fix`, `usage.prices.set`, `timezone.set`, `temperature.set`, `usage.setEnabled`, `prefs.set`, `quota.opendesign.start`/`poll`/`signOut`) return 403 `forbidden`; read-only pages still work.
- Host range: `dsh >=0.2.1-rc.1 <0.3.0`.

## Uninstall

`dsh plugin --profile <name> remove dsh-agent-control-center`. The plugin's data directory (including backups and templates) is left in place; delete it manually to remove it.
