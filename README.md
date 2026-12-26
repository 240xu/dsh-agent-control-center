# dsh-agent-control-center

[English](README.md) | [中文](README.zh.md)

**A calm control room for a DeepSeek Harness profile.** `Settings → Agent Control Center` has three pages — **Overview**, **AGENTS.md** and **Diagnostics** — and `Settings → Usage` is its own first-level entry. Edit and back up `AGENTS.md`, read real token usage and cost, watch subscription quotas, and check what needs attention. Everything else stays out of the way until you ask for it.

Built only on official host services. It never fabricates a number, never spawns a subprocess, never executes a tool to probe it, and keeps all of its own state in one directory under `$DSH_HOME`. Usage accounting makes no network calls. Quota checking contacts only providers explicitly configured in `quotaProviders`, or detected from this profile's active routes while `quotaAutoDetect` is on (the default); set `quotaAutoDetect: false` and leave `quotaProviders` empty to keep the plugin fully offline.

![Agent Control Center · Overview](docs/assets/overview.png)

*Overview on a real deployment: what needs attention, today's usage and two shortcuts.*

---

## What it gives you

### Settings → Agent Control Center

- **Overview** — one calm status line, today's calls and tokens, shortcuts into `AGENTS.md` and Diagnostics, and a collapsed *Technical details* drawer for environment and module state. An unreadable source shows an explicit unknown state instead of a green “all good”. No module tables, method counts or raw host text on the first screen.
- **AGENTS.md** — a file selector, the editor and one validation line. Save, insert a built-in template (fill its required variables first, then insert the rendered text into the editor for you to save), or open backups and restore a previous version from compact modals. Restoring warns when the editor has unsaved changes and never writes that draft back. Chain range and budget are folded under *Range and budget*. Changing files or leaving the page with unsaved edits asks first.
- **Diagnostics** — a plain conclusion (`All good` or `N items need attention`), only the failing/warning checks expanded first, *All checks* folded, and a *Technical details* drawer that loads plugin, settings, drift and compatibility summaries from the host on first open. Export (Markdown/JSON), “Generate AI follow-up” and safe plugin-storage fixes remain available.

### Settings → Usage

- A single headline card: **spend**, total tokens, calls, cache-hit rate, the four token buckets and a one-line peak/price footnote. An incomplete spend (some models unpriced) carries a visible `+N unpriced` badge, and a missing or multi-currency amount shows `—` instead of guessing USD. Day navigation and the collection switch sit in one row above it.
- Subscription quotas appear as a compact card only when a quota source is available; detection, per-provider windows and OpenDesign sign-in fold under *Quota details*.
- Three collapsed sections, each loaded on first open: *Trend and models*, *Usage records* (recent calls), and *Advanced* (log size limit, statistics scope, price source, consistency and replay details).
- A chip at the bottom-left of the sidebar shows today's tokens and estimated spend, with peak state and price source in its tooltip.

### Settings → Models

- A compact **Temperature** strip at the bottom of the official Models page: one switch, quick levels (`0.00`–`1.00`), a custom 0–2 value in 0.05 steps and Save. When on, every `agent/request` carries that `temperature`; when off, only a value this plugin applied is removed so the provider default returns. State lives in the plugin's own `state.json`.
- An optional **time-context zone override** (`timeContextTimeZone`): rewrites the host `@deepseek-ai/dsh-time-context` reminder's timestamp zone and browser-zone policy line to one fixed IANA zone while keeping the real instant and elapsed duration.

### Backend APIs stay

The client no longer shows pages for tools, agent metadata, instruction preview, workspace packaging, plugin health, remote access or a standalone template center. Their HTTP methods (and every other module's methods) remain available for callers that need them; only the UI entries were removed.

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
dsh plugin --profile web add dsh-agent-control-center@0.38.1

# or from a packed tarball
npm pack                       # → dsh-agent-control-center-0.38.1.tgz
dsh plugin --profile web add ./dsh-agent-control-center-0.38.1.tgz

# or from a local checkout (absolute path)
dsh plugin --profile web add /home/me/dsh-agent-control-center
```

Pin an exact version when you need reproducibility. Then reload the Web GUI (or restart it when the host half mounts its route for the first time) and open **Settings → Agent Control Center**.

Check the channel without the browser:

```bash
curl -s http://127.0.0.1:3080/__agent-control-center/health
# → {"ok":true,"value":{"version":"0.38.1","modules":[ … 14 entries … ], …}}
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

That removes the plugin, its HTTP route and its client bundle. Your data (`$DSH_HOME/dsh-agent-control-center/`: ledger, state, backups, templates) is kept — delete that directory yourself if you want it gone. Prefer to keep the plugin installed but silent? Set `enabled: false` in the profile's `cordis.patch.yml` entry: no route is mounted and nothing is collected.

### Verify what is installed

```bash
dsh plugin --profile web why dsh-agent-control-center
```

---

## First five minutes

1. **Settings → Agent Control Center → 总览** — check the status line and today's calls; expand *Technical details* only when you need the host and module summary.
2. **AGENTS.md** — pick a file, edit, save. Use **模板** to insert a built-in template into the editor and **备份** to review or restore an earlier version.
3. **诊断** — press **重新检查** when something looks wrong; expand *All checks* or *Technical details* for the full picture, or **生成 AI 追问** for a second opinion.
4. **使用统计** — the ledger starts when the plugin is enabled; a day with no records shows dashes, never fabricated zeroes. Configure prices with `usagePrices` or `usagePriceTablePath`; otherwise the dated built-in DeepSeek rates apply.

---

## Screenshots

| | |
|---|---|
| ![Overview](docs/assets/overview.png) | ![Usage](docs/assets/usage.png) |
| **Overview** — status, today's usage and shortcuts; technical details folded. | **Usage** — one headline card with cost, four buckets and the collection switch. |
| ![AGENTS.md](docs/assets/agents.png) | ![Diagnostics](docs/assets/diagnostics.png) |
| **AGENTS.md** — editor-first with template and backup modals. | **Diagnostics** — conclusion and failing checks first; everything else folded. |

---

## How usage is counted

| Question | Answer |
| --- | --- |
| Where do the numbers come from? | `session/event` while the plugin runs, plus a bounded replay of the session log at boot; nothing is estimated and no remote API is used. |
| Why four buckets? | The host's own `TokenUsageProjection` defines uncached input, output, cache read and cache write as disjoint. Reasoning is already inside output, so it is shown but never added twice. |
| What stops double counting? | A per-session `seq` cursor, fork-inherited prefixes skipped, and a replay that is idempotent by construction. |
| Which prices are used? | `usagePrices` > local LiteLLM table > dated built-in DeepSeek family rates. The built-in table matches by model family, so `deepseek/…`, `~deepseek/…` and suffixes such as `-1017`, `-eco`, `-latest` all bill at the published rate; `usagePrices` is how a route with a different or zero price is expressed. A provider-scoped entry always beats a model-only one. |
| Why is a huge token count so cheap? | Cache reads are billed at a fraction of the input rate; the headline card shows the cache-hit rate on a cache-capable scope. |
| Peak / off-peak? | DeepSeek's published UTC windows. Each fact is classified at fold time, so peak and off-peak tokens are priced separately instead of guessing per day. |
| Unpriced rows? | Reported as an unpriced count; an unpriced route is never rendered as `0`. |

---

## Configuration

Everything lives in the profile's `cordis.patch.yml` entry; a typo fails at load instead of silently disabling the plugin.

| Key | Default | Purpose |
| --- | --- | --- |
| `enabled` | `true` | Mount the section, its route and its client bundle |
| `storageDir` | `$DSH_HOME/dsh-agent-control-center` | Where the ledger, state, backups and templates live |
| `usagePrices` | `[]` | Hand-written rates: `{provider?, model, currency?, input, output, cacheRead?, cacheWrite?, offPeak?, offPeakRatio?}` per 1M tokens |
| `usagePriceTablePath` | `''` | Local LiteLLM `model_prices_and_context_window.json` |
| `timeContextTimeZone` | `''` | IANA zone for the host time-context reminder (timestamp label/offset and browser-zone line); empty leaves the host message untouched |
| `usageRetentionDays` | `180` | Ledger retention window |
| `usageOffPeakRatio` | `0.5` | Off-peak fraction, applied only to prices that declare it |
| `quotaProviders` | `[]` | Explicit quota sources; empty means no explicit source |
| `quotaAutoDetect` | `true` | Adopt providers this profile actually routes |
| `STATE settings.endpoints` | `{}` | Port overrides edited in the Usage page (`opendesignPortal`) |

Full list and semantics: [docs/19-FEATURE-MAP.md](docs/19-FEATURE-MAP.md).

---

## Security and privacy posture

- **No fabricated data.** A host service that is missing yields `PARTIAL` or an explicit reason; an unmeasured value is never shown as `0`.
- **No writes outside the plugin's own storage**, except instruction files you explicitly save — through the host's `fs` service with its version guard, after a backup.
- **No credential handling beyond the host.** Quota keys resolve through `credentials`; the OpenDesign sign-in stores its key there too. The plugin never logs a secret.
- **No source-trust fence of its own.** The host's `connection` admits every route first; the plugin only forwards that verdict.
- **No subprocesses, no tool execution, no network unless quota checking is configured.**

---

## Troubleshooting

| Symptom | Meaning |
| --- | --- |
| The section is absent from Settings | The host half did not mount: reload or restart the Web GUI after installing. |
| `unavailable` / `未知` on a probe | The host exposes no basis for a verdict; unavailable values carry a reason instead of a number. |
| Usage stays empty | The ledger starts when the plugin is enabled; a brand-new install has nothing to show until a model call happens. |
| A model shows “未定价” | No price matched: add it to `usagePrices` or point at a price table. |
| Quota section is missing | No quota source is configured; add `quotaProviders` in the profile and reload. |

---

## Documentation

| Topic | File |
| --- | --- |
| Contract, host integration, source-trust rules | [docs/01-CONTRACT.md](docs/01-CONTRACT.md) |
| User guide: one scenario per remaining page | [docs/07-GUIDE.md](docs/07-GUIDE.md) |
| Feature and API map | [docs/19-FEATURE-MAP.md](docs/19-FEATURE-MAP.md) |
| Usage analytics: buckets, prices, peak windows, audit | [docs/21-USAGE-ANALYTICS.md](docs/21-USAGE-ANALYTICS.md) |
| Which host service each feature uses | [docs/22-NATIVE-API.md](docs/22-NATIVE-API.md) |
| Architecture | [docs/09-ARCHITECTURE.md](docs/09-ARCHITECTURE.md) |

Requires DSH `>=0.2.1-rc.1 <0.3.0`.
[CHANGELOG.md](CHANGELOG.md) · MIT.
