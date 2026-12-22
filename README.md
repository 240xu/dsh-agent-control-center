# dsh-agent-control-center

[English](README.md) | [中文](README.zh.md)

**A control room for a DeepSeek Harness profile — `Settings → Agent Control Center` with 13
pages, plus `Settings → Usage` as its own first-level entry.** Edit and back up `AGENTS.md`, inspect tools, browse and export
sessions, read *real* token usage with costs and subscription windows, apply templates,
run 22 diagnostics, and keep interrupted turns resumable after a restart.

Built only on official host services. It never fabricates a number, never spawns a
subprocess, never executes a tool to probe it, and keeps all of its own state in one
directory under `$DSH_HOME`. Network access is opt-in: while `quotaProviders` is empty the
plugin sends no request at all.

![Agent Control Center · Overview](docs/assets/overview.png)

*Overview on a real deployment: environment, host capabilities, module state, and counts
that link to their pages.*

---

## What it gives you

**Edit instructions safely**

- Instruction-chain discovery across user-global and project `AGENTS.md`, byte-exact read
  (hash / bytes / EOL / BOM), version-guarded edit, pre-write backups, restore and a
  unified diff. 10 deterministic checks plus one heuristic conflict hint.
- Six bundled templates in five categories: source and rendered preview, variable fill,
  line diff, then apply through the same save pipeline (backup + read-back hash).
- Two-sided instruction preview: what the files say the model receives vs the bytes the
  host actually recorded, with a byte diff.

**Tune requests**

- A **Temperature** card on the official *Settings → Models* page (`settings.models.footer`): one switch plus a 0–2 level control with 0.05 steps and quick presets. Enabled, every `agent/request` carries that `temperature`; off only removes a value this engine previously applied so the provider default returns, leaving any foreign value untouched. The state lives in the plugin's own `state.json`.
- An optional **time-context zone override** (`timeContextTimeZone`): rewrites the host `@deepseek-ai/dsh-time-context` reminder's timestamp zone and browser-zone policy line to one fixed IANA zone, while keeping the real instant and elapsed duration. A remote phone/desktop browser zone therefore never reaches the model's clock context.

**Understand usage**

- Real token accounting from session events: uncached input / cache read / cache write /
  output / calls, aggregated as local day → provider → model, idempotent across restarts
  and repeated replays.
- Cost broken down by those four buckets, with the cache-hit rate, so a total that looks
  low for its token count explains itself. Price sources, most specific first: your
  `usagePrices`, a local LiteLLM table, the harness's own model catalog, the dated built-in
  DeepSeek rates. Provider-aware, so the same model id on two routes keeps two prices.
- Window-over-window deltas per total, provider and model; a `$/M` outlier flag against the
  window median (the usual symptom of a price typed in the wrong unit).
- DeepSeek peak / off-peak state from the published UTC windows, priced per event time
  (peak at the peak rate, off-peak at `usageOffPeakRatio`) rather than per day.
- A chip at the bottom-left of the sidebar: `今日 648.06M tok  $2.21`, with the peak state
  and price source in its tooltip.

**Watch subscriptions**

- 19 quota flavours: Claude, ChatGPT/Codex, Z.AI/GLM, MiniMax, Gemini Code Assist, GitHub
  Copilot, OpenRouter, DeepSeek, Moonshot/Kimi, xAI, Xiaomi MiMo, OpenCode Go, Command Code,
  ZenMux, LiteLLM, sub2api, new-api, and OpenDesign in both forms.
- **OpenDesign sign-in runs inside the plugin**: one browser jump to the official
  device-authorization page, then the plugin polls, stores the `controlKey` through the
  host's credential service, and reads the plan, wallet and 5-hour/weekly windows straight
  from the control plane — no OpenDesign instance required.
- **One OpenDesign path, and it is the authorized one.** A stored control key reads the plan,
  wallet and allowance windows from the account's control plane; there is no local-daemon
  fallback to configure, so a deployment either signed in once or it shows the sign-in button.

**Operate**

- 22 diagnostics with evidence / impact / action, Markdown and JSON export, repairs limited
  to the plugin's own storage, and post-repair re-checks.
- **“生成 AI 追问”** turns the live diagnostic snapshot into a prompt assembled *from this
  run* — only failing groups get a section, config lines list only what differs from the
  defaults, secrets are redacted — ready to paste into any AI for a second opinion.
- One switch for “continue interrupted turns after a restart”: the engine keeps three
  official continuation paths, an attempt/cooldown/stale/timeout budget and an audit trail;
  the page shows only the decision.
- **Workspace package**: scan a workspace, see exactly what would go in and what is skipped,
  then build one ZIP in process and download it. Session-log export is the host's own
  `/export`; this page covers the files it does not.
- Plugin health: inventory, settings namespaces with redacted secrets, `settings.section`
  id conflicts, and a live compatibility verdict.

### Which DSH versions it runs on

The plugin declares `>=0.2.1-rc.1 <0.3.0` and reports a verdict at runtime: `full`,
`degraded` (readable reason), or `unavailable` (read-only fallback). The verdict is a
claim until something exercises it, so `npm run compat:matrix` boots this package
against every installed host under `/opt/dsh-*`, authenticates with each host's own
pairing token, and records the verdict plus five core reads.

Last measured (`0.35.0`):

| Host | Verdict | Reads |
| --- | --- | --- |
| `0.2.2-rc.5` (npm `latest`) | full | 5/5 |
| `0.2.3-alpha.4` | full | 5/5 |
| `0.3.0-alpha.1` | full | 5/5 |

Run it before a release; a host that answers less than full is either made compatible or
moved out of the declared window. It exits non-zero, so it also works as a gate:

```bash
node scripts/compat-matrix.mjs --json /tmp/compat.json
```


---

## Install

Use the host's own plugin entry — never hand-edit the profile. `web` and `desktop` both load
the same Web client.

```bash
# from npm (recommended)
dsh plugin --profile web add dsh-agent-control-center

# or from a packed tarball
npm pack                       # in this repository → dsh-agent-control-center-0.36.0.tgz
dsh plugin --profile web add ./dsh-agent-control-center-0.36.0.tgz

# or from a local checkout (absolute path)
dsh plugin --profile web add /home/me/dsh-agent-control-center
```

Pin an exact version when you need reproducibility:

```bash
dsh plugin --profile web add dsh-agent-control-center@0.36.0
```

Then **restart the Web GUI** (the host half mounts its HTTP route at boot), and open
**Settings → Agent Control Center**. The section shows every page with a live state
(`FULL` / `PARTIAL`).

Check the channel without the browser:

```bash
curl -s http://127.0.0.1:3080/__agent-control-center/health
# → {"ok":true,"value":{"version":"0.36.0","modules":[ … 14 entries … ], …}}
```

### Upgrade

```bash
dsh plugin --profile web remove dsh-agent-control-center
dsh plugin --profile web add dsh-agent-control-center@<new version>
# restart the Web GUI, then reload the page
```

### Uninstall

```bash
dsh plugin --profile web remove dsh-agent-control-center
```

That removes the plugin, its HTTP route and its client bundle. Your data
(`$DSH_HOME/dsh-agent-control-center/`: ledger, state, backups, templates) is kept — delete
that directory yourself if you want it gone.

Prefer to keep the plugin installed but silent? Set `enabled: false` in the profile's
`cordis.patch.yml` entry: no route is mounted and nothing is collected.

### Verify what is installed

```bash
dsh plugin --profile web why dsh-agent-control-center
# → dsh-agent-control-center@0.36.0
```

---

## First five minutes

1. **Settings → Agent Control Center → 总览** — confirm every host capability is present
   (`21/21`) and that the diagnostics count is the one you expect.
2. **使用统计** — the ledger fills from the moment the plugin is enabled; a day with no
   records says so instead of showing zeroes. Configure prices when you want money:
   `usagePrices` for hand-written rates, `usagePriceTablePath` for a local LiteLLM
   `model_prices_and_context_window.json`, or nothing at all to use the harness catalog.
3. **诊断** — press 运行诊断, then 生成 AI 追问 when something looks wrong and you want a
   second opinion.
4. **中断续跑** — one switch. Off by default; on means "after a restart, resume a turn that
   was interrupted the way an official retry would".

---

## Screenshots

| | |
|---|---|
| ![Usage](docs/assets/usage.png) | ![Cost breakdown](docs/assets/usage-cost.png) |
| **Usage** — real token accounting by local day, provider and model; the four buckets stay disjoint, so a cache hit is never billed at the miss rate. | **Cost** — the same total broken down by bucket with the cache-hit rate, per-model `$/M`, deltas and the outlier flag. |
| ![Quota](docs/assets/usage-quota.png) | ![Diagnostics](docs/assets/diagnostics.png) |
| **Subscriptions** — each provider's windows with reset countdowns; OpenDesign reads the control plane directly, and its sign-in lives right here. | **Diagnostics** — 22 probes with evidence, impact and action, plus export and safe repairs. |
| ![AI prompt](docs/assets/diagnostics-prompt.png) | ![Health](docs/assets/health.png) |
| **AI prompt** — assembled from this run: only failing groups, honest defaults, secrets redacted, ready to paste. | **Workspace package** — scan, see what goes in, build one ZIP in process. |

More pages: [AGENTS.md editor](docs/assets/agents.png) ·
[instruction preview](docs/assets/instruction.png) · [templates](docs/assets/templates.png) ·
[tools](docs/assets/tools.png) ·
[agent info](docs/assets/meta.png) · [session export](docs/assets/export.png) ·
[plugin health](docs/assets/health.png) ·
[sidebar chip](docs/assets/sidebar-chip.png)

---

## How usage is counted

| Question | Answer |
| --- | --- |
| Where do the numbers come from? | `session/event` while the plugin runs, plus a bounded replay of the session log at boot; nothing is estimated and no remote API is used. |
| Why four buckets? | The host's own `TokenUsageProjection` defines uncached input, output, cache read and cache write as disjoint. Reasoning is already inside output, so it is shown but never added twice. |
| What stops double counting? | A per-session `seq` cursor, fork-inherited prefixes skipped, and a replay that is idempotent by construction. |
| Which prices are used? | `usagePrices` > local LiteLLM table > dated built-in DeepSeek family rates. The built-in table matches by model family, so `deepseek/…`, `~deepseek/…` and suffixes such as `-1017`, `-eco`, `-latest` all bill at the published rate; `usagePrices` is how a route with a different or zero price is expressed. A provider-scoped entry always beats a model-only one. |
| Why is a huge token count so cheap? | Cache reads are billed at a fraction of the input rate. The cost card shows that share, so the number explains itself. |
| Peak / off-peak? | DeepSeek's published UTC windows. Each fact is classified at fold time, so peak and off-peak tokens are priced separately instead of guessing per day. |
| Unpriced rows? | Listed explicitly (“未定价模型 7”). An unpriced row is never rendered as `0`. |

---

## Configuration

Everything lives in the profile's `cordis.patch.yml` entry; a typo fails at load instead of
silently disabling a page.

| Key | Default | Purpose |
| --- | --- | --- |
| `enabled` | `true` | Mount the section, its route and its client bundle |
| `storageDir` | `$DSH_HOME/dsh-agent-control-center` | Where the ledger, state, backups and templates live |
| `usagePrices` | `[]` | Hand-written rates: `{provider?, model, currency?, input, output, cacheRead?, cacheWrite?, offPeak?, offPeakRatio?}` per 1M tokens; `offPeak: true` opts the price into DeepSeek's off-peak window at `usageOffPeakRatio`, and a numeric `offPeakRatio` sets that price's own ratio |
| `usagePriceTablePath` | `''` | Local LiteLLM `model_prices_and_context_window.json` |
| `timeContextTimeZone` | `''` | IANA zone for the host time-context reminder (timestamp label/offset and browser-zone line); empty leaves the host message untouched |

| `usageRetentionDays` | `180` | Ledger retention window |
| `usageOffPeakRatio` | `0.5` | Off-peak fraction, applied only to prices that declare it |
| `quotaProviders` | `[]` | Explicit quota sources; empty means “no request at all” |
| `quotaAutoDetect` | `true` | Adopt providers this profile actually routes |
| `STATE settings.endpoints` | `{}` | Port overrides edited in the Usage page (`opendesignPortal`) |

Full list and semantics: [docs/19-FEATURE-MAP.md](docs/19-FEATURE-MAP.md).

---

## Security and privacy posture

- **No fabricated data.** A host service that is missing yields `PARTIAL` or an explicit
  reason; an unmeasured value is never shown as `0`.
- **No writes outside the plugin's own storage**, except instruction files you explicitly
  save — and those go through the host's `fs` service with its version guard, after a backup.
- **No credential handling beyond the host.** Quota keys resolve through `credentials`;
  the OpenDesign sign-in stores its key there too. The plugin never reads `~/.amr`, never
  reads a browser cookie, and never logs a secret.
- **No source-trust fence of its own.** The host's `connection` admits every route first; the
  plugin only forwards that verdict (see the profile's plugin rules).
- **No subprocesses, no tool execution, no network unless you configured a quota source.**

---

## Troubleshooting

| Symptom | Meaning |
| --- | --- |
| The section is absent from Settings | The host half did not mount: restart the Web GUI after installing. |
| `冻结` / `unknown` on a probe | The host exposes no basis for a verdict (egress probing is `unknown` by design — the plugin never sends a network request to find out). |
| Usage stays empty | The ledger starts when the plugin is enabled; a brand-new install has nothing to show until a model call happens. |
| A model shows “未定价” | No price matched: add it to `usagePrices`, point at a table, or pin a catalog alias. |
| Quota card says “未登录” / “daemon 未运行” | For OpenDesign either sign in with the button or start the local daemon. |

---

## Documentation

| Topic | File |
| --- | --- |
| Contract, host integration, source-trust rules | [docs/01-CONTRACT.md](docs/01-CONTRACT.md) |
| Acceptance evidence per page (what was actually proven) | [docs/05-ACCEPTANCE-EVIDENCE.md](docs/05-ACCEPTANCE-EVIDENCE.md) |
| User guide: one scenario per page | [docs/07-GUIDE.md](docs/07-GUIDE.md) |
| Feature and API map | [docs/19-FEATURE-MAP.md](docs/19-FEATURE-MAP.md) |
| Usage analytics: buckets, prices, peak windows, audit | [docs/21-USAGE-ANALYTICS.md](docs/21-USAGE-ANALYTICS.md) |
| Which host service each feature uses (and why some are self-built) | [docs/22-NATIVE-API.md](docs/22-NATIVE-API.md) |
| Interrupted turns and automatic continuation | [docs/20-AUTO-CONTINUE.md](docs/20-AUTO-CONTINUE.md) |

Requires DSH `>=0.2.1-rc.1 <0.3.0`; developed and verified against **DSH 0.2.3-alpha.3**.
[CHANGELOG.md](CHANGELOG.md) · MIT.
