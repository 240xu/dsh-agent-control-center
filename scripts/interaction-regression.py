#!/usr/bin/env python3
"""Per-page interaction regression for the simplified Agent Control Center UI.

Drives a real Chrome against a running verification instance and asserts one or
two concrete interactions for each current surface: the four console pages
(Overview, AGENTS.md, Diagnostics and the More hub), the Usage first-level
section (including the 0.39.x usage calendar heatmap and the pricing/peak
panel), and the removed pages' absence from the console navigation. The More
hub is exercised read-only across its six panels (tools, runtime, instruction
preview, sessions, workspace, remote) without invoking any write action. It is
read-only (never saves a file, never restores a backup, never applies a fix,
never archives a session, never writes/clears the remote token, never packages a
workspace, never applies a Cloudflare change, never rebuilds the usage ledger,
never saves or deletes a price override) and is intentionally not part of
`node scripts/verify.mjs`: it needs Playwright, a Chrome binary, and a live
host, so it runs on demand instead of on every gate.

The run is locked to the English UI: it aborts before any interaction when the
host document language is not English and aborts immediately if the host
switches locale mid-run, so it never reports a mixed English/Chinese run. One
process at a time owns an `--out` directory (`run.lock`); `results.json` is
written atomically and the browser/Playwright are always torn down in `finally`.

Usage:
    python3 scripts/interaction-regression.py --token <web token> [--base http://127.0.0.1:38080] [--out /tmp/acc-interaction]

Exit code 0 means every assertion passed; 1 means at least one failed (the JSON
result file lists them and failed steps are printed before RESULT); 2 means
another regression instance holds the output directory lock.
"""
import argparse
import errno
import fcntl
import json
import os
import re
import signal
import sys
import time

from playwright.sync_api import sync_playwright

CJK_RE = re.compile(r"[\u4e00-\u9fff]")
DATE_READOUT_RE = re.compile(r"^\d{4}-\d{2}-\d{2} · .+")

# Long or distinctive Chinese control labels. Running the plugin in English
# strips CJK host text, so seeing any of these means the host locale switched
# to Chinese (usually a live reload of @deepseek-ai/dsh-client-locale).
ZH_UI_MARKERS = [
    "Agent 控制台",
    "控制台页面导航",
    "打开配置文件",
    "用量概览",
    "趋势与模型",
    "用量记录",
    "用量日历",
    "价格与峰谷",
    "添加价格覆盖",
    "没有未定价的模型",
    "更多功能分类",
    "工具清单",
    "运行时概览",
    "指令预览与文件链",
    "会话管理",
    "工作区打包",
    "远程访问与隧道",
    "使用统计",
]

EXPECTED_TABS = ["Overview", "AGENTS.md", "Diagnostics", "More"]
EXPECTED_MORE_TABS = ["Tools", "Runtime", "Instructions", "Session analysis", "Workspace", "Remote"]

PRICING_STEPS = [
    "Pricing and peak panel renders with source and rule facts",
    "pricing shows resolved price table or empty state",
    "pricing shows unpriced models or No unpriced models",
    "Add price override form renders Model ID, Input and Output inputs",
    "price override form renders optional controls and Save price",
    "empty Save price shows local validation without usage.prices.set",
    "price override fields accept input without usage.prices.set",
]

TREND_HEATMAP_STEPS = [
    "Cost metric button sets aria-pressed and Cost aria-label",
    "Tokens metric button restores the Tokens view",
    "range slider selection updates readout to a valid day",
    "weeks select switches to 4 weeks (28 rects)",
    "weeks select returns to 26 weeks (182 rects)",
]


class LanguageDriftError(RuntimeError):
    """Raised when the host UI is not English or switches language mid-run."""


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--token", required=True)
    parser.add_argument("--base", default="http://127.0.0.1:38080")
    parser.add_argument("--out", default="/tmp/acc-interaction")
    parsed = parser.parse_args()
    os.makedirs(parsed.out, exist_ok=True)
    return parsed


args = parse_args()

results, console, api_requests, api_methods, bad_responses = [], [], [], [], []


def rec(page, step, ok, detail=""):
    results.append({"page": page, "step": step, "ok": bool(ok), "detail": str(detail)[:300]})
    print(f"  {'PASS' if ok else 'FAIL'} {page} / {step}{'' if detail == '' else ' — ' + str(detail)[:120]}")


def rec_missing(group, steps, detail):
    for step in steps:
        rec(group, step, False, detail)


def text(page):
    """Text of the current plugin page root (inside the host settings dialog)."""
    return page.evaluate("() => document.querySelector('.acc-root')?.innerText || ''")


def wait_for(page, needle, seconds=30):
    end = time.time() + seconds
    while time.time() < end:
        document_lang_guard(page, f"waiting for {needle!r}")
        if needle in text(page):
            return True
        page.wait_for_timeout(400)
    return False


def wait_for_any(page, needles, seconds=30):
    """Wait until any needle appears in the page text; returns the matched needle."""
    end = time.time() + seconds
    while time.time() < end:
        document_lang_guard(page, "waiting for any expected UI text")
        current = text(page)
        for needle in needles:
            if needle in current:
                return needle
        page.wait_for_timeout(400)
    return None


def wait_until(page, predicate, seconds=30):
    end = time.time() + seconds
    while time.time() < end:
        document_lang_guard(page, "waiting for a UI predicate")
        if predicate():
            return True
        page.wait_for_timeout(400)
    return False


def method_requests(method):
    """Number of plugin API POSTs whose JSON body named `method`."""
    count = api_methods.count(method)
    if count:
        return count
    needle = f'"method":"{method}"'
    return sum(1 for body in api_requests if needle in body)


def html_lang(page):
    return str(page.evaluate("() => String(document.documentElement.lang || '')")).strip().lower()


def document_lang_guard(page, where="wait loop"):
    """Cheap per-poll language check so a mid-wait locale switch aborts at once."""
    lang = html_lang(page)
    if not lang.startswith("en"):
        raise LanguageDriftError(
            f"{where}: host UI language drifted to {lang!r} while waiting; aborting the run. "
            "Set @deepseek-ai/dsh-client-locale preference to 'en', wait for the reload to settle, then rerun."
        )


def scoped_text(page, selector):
    return page.evaluate(
        """(selector) => {
          const nodes = [...document.querySelectorAll(selector)];
          return nodes.map(node => node.innerText || '').join('\\n');
        }""",
        selector,
    )


def ensure_english(page, where, scope_selector=".acc-root"):
    """Fail the whole run when the host UI is not English.

    The plugin picks its dictionary from `document.documentElement.lang` and
    the host locale plugin rewrites that attribute on a live locale change.
    Checking both the attribute and a set of distinctive Chinese control labels
    catches a mid-run switch before hardcoded English selectors time out.
    """
    lang = html_lang(page)
    if not lang.startswith("en"):
        excerpt = scoped_text(page, scope_selector)[:140].replace("\n", " / ")
        raise LanguageDriftError(
            f"{where}: host UI is not English (document.documentElement.lang={lang!r}, expected a tag starting with 'en'). "
            "The regression only runs against the English UI; set the profile's @deepseek-ai/dsh-client-locale "
            f"preference to 'en', wait for the host reload to settle, then rerun. Visible text: {excerpt!r}"
        )
    scope_text = scoped_text(page, scope_selector)
    markers = [marker for marker in ZH_UI_MARKERS if marker in scope_text]
    if markers:
        excerpt = scope_text[:140].replace("\n", " / ")
        raise LanguageDriftError(
            f"{where}: host UI language drifted to Chinese mid-run (document.lang={lang!r}, Chinese UI markers: {markers}). "
            "Aborting this run so it never mixes English and Chinese assertions; set @deepseek-ai/dsh-client-locale "
            f"preference to 'en', wait for the reload to settle, then rerun. Visible text: {excerpt!r}"
        )


def settings_dialog_text(page):
    return page.evaluate("""() => {
      const dialogs = [...document.querySelectorAll('[role=dialog]')];
      const dlg = dialogs.find(d => (d.innerText || '').includes('Open configuration file'));
      return dlg ? dlg.innerText : '';
    }""")


def click_settings_nav(page, label):
    """Click one first-level settings navigation button by exact label."""
    clicked = page.evaluate("""(label) => {
      const dialogs = [...document.querySelectorAll('[role=dialog]')];
      const dlg = dialogs.find(d => (d.innerText || '').includes('Open configuration file'));
      if (!dlg) return false;
      const btn = [...dlg.querySelectorAll('button')].find(b => b.textContent.trim() === label);
      if (!btn) return false;
      btn.click();
      return true;
    }""", label)
    page.wait_for_timeout(900)
    return clicked


def nested_modal_text(page):
    """Text of a plugin modal layered above the host Settings dialog, or ''."""
    return page.evaluate("""() => {
      const dialogs = [...document.querySelectorAll('[role=dialog]')];
      if (dialogs.length <= 1) return '';
      return dialogs[dialogs.length - 1].innerText || '';
    }""")


def close_nested_dialog(page):
    try:
        if page.locator('[role=dialog]').count() <= 1:
            return
        dlg = page.locator('[role=dialog]').last
        for selector in ('button[aria-label="Close"]', 'button[aria-label="Cancel"]'):
            button = dlg.locator(selector)
            if button.count() > 0:
                try:
                    button.last.click(timeout=3000)
                    page.wait_for_timeout(400)
                    return
                except Exception:
                    pass
        for label in ("Close", "Cancel"):
            button = dlg.locator('button').filter(has_text=label)
            if button.count() > 0:
                try:
                    button.last.click(timeout=3000)
                    page.wait_for_timeout(400)
                    return
                except Exception:
                    pass
        page.keyboard.press("Escape")
        page.wait_for_timeout(400)
    except Exception:
        pass


def console_tab(page, label):
    """Click one of the four single-row console tabs (Overview/AGENTS.md/Diagnostics/More)."""
    item = page.locator('.acc-root nav.acc-tabs button').filter(has_text=label)
    if item.count() == 0:
        return False
    item.first.click(timeout=5000)
    page.wait_for_timeout(900)
    return True


def click_root_button(page, label):
    button = page.locator('.acc-root button').filter(has_text=label)
    if button.count() == 0:
        return False
    button.first.click(timeout=6000)
    page.wait_for_timeout(700)
    return True


def disclosure(page, label):
    """Host button of a C.Disclosure (aria-expanded state is on the button)."""
    return page.locator('.acc-root button.acc-disclosure-head').filter(has_text=label).first


def disclosure_count(page, label):
    return page.locator('.acc-root button.acc-disclosure-head').filter(has_text=label).count()


def by_aria(page, tag, label):
    return page.locator(f'.acc-root {tag}[aria-label={json.dumps(label)}]')


def health_summary_requests():
    return method_requests("health.summary")


def more_tab_button(page, label):
    return page.locator('.acc-root [role="tablist"][aria-label="More sections"] button').filter(has_text=label)


def run_section(group, name, fn):
    """Isolate one sub-step of a page block; LanguageDriftError is fatal."""
    try:
        fn()
    except LanguageDriftError:
        raise
    except Exception as exc:
        rec(group, f"{name} interaction", False, f"{type(exc).__name__}: {exc}")


def run_block(group, fn):
    """Isolate one page block so an unexpected error still lets later blocks run."""
    try:
        fn()
    except LanguageDriftError:
        raise
    except Exception as exc:
        rec(group, "interaction", False, f"{type(exc).__name__}: {exc}")


def acquire_run_lock(out_dir):
    path = os.path.join(out_dir, "run.lock")
    handle = open(path, "a+", encoding="utf-8")
    try:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as exc:
        handle.seek(0)
        holder = handle.read().strip()
        handle.close()
        if exc.errno in (errno.EACCES, errno.EAGAIN):
            print(
                f"ERROR: another interaction regression already holds {path!r} ({holder or 'unknown holder'}). "
                "Refusing to run concurrently so results.json and final.png are not overwritten.",
                file=sys.stderr,
            )
            sys.exit(2)
        raise
    handle.seek(0)
    handle.truncate()
    handle.write(json.dumps({
        "pid": os.getpid(),
        "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "base": args.base,
    }))
    handle.flush()
    return handle


def atomic_write_text(path, payload):
    tmp = f"{path}.tmp.{os.getpid()}"
    try:
        with open(tmp, "w", encoding="utf-8") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def save_screenshot_atomic(page, out_dir):
    final = os.path.join(out_dir, "final.png")
    tmp = os.path.join(out_dir, f"final.tmp.{os.getpid()}.png")
    try:
        page.screenshot(path=tmp)
        os.replace(tmp, final)
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def handle_termination_signal(signum, _frame):
    raise KeyboardInterrupt(f"received signal {signum}")


for _signal in (signal.SIGTERM, getattr(signal, "SIGHUP", None)):
    if _signal is not None:
        try:
            signal.signal(_signal, handle_termination_signal)
        except Exception:
            pass


lock_handle = acquire_run_lock(args.out)
for _stale in ("results.json", "final.png"):
    try:
        os.remove(os.path.join(args.out, _stale))
    except FileNotFoundError:
        pass
    except OSError:
        pass

playwright = None
browser = None
context = None
page = None
exit_code = 1

try:
    playwright = sync_playwright().start()
    browser = playwright.chromium.launch(
        executable_path="/usr/bin/google-chrome",
        headless=True,
        args=["--no-sandbox", "--disable-dev-shm-usage"],
    )
    context = browser.new_context(viewport={"width": 1440, "height": 1000}, locale="en-US")
    page = context.new_page()
    page.set_default_timeout(15000)

    # Pre-acknowledge third-party first-run overlays (dsh-purge's welcome notice)
    # inside THIS browser context only, so they never mount over the Settings
    # modal mid-run. Does not write server-side plugin state.
    context.add_init_script(
        "try { window.localStorage.setItem('dsh-purge-user-notice-v1', '1'); } catch (e) {}"
    )

    def intercept_purge_notice(route):
        if route.request.method == "GET":
            route.fulfill(status=200, content_type="application/json", body='{"ok":true,"acknowledged":true,"ack":true}')
        else:
            route.fulfill(status=200, content_type="application/json", body='{"ok":true}')

    page.route(re.compile(r"/dsh-purge/notice-v1(?:\?|$)"), intercept_purge_notice)

    # Keep this regression browser session in English without mutating the
    # server's profile/settings document (which would hot-reload every live
    # browser and can bounce back to the stored locale mid-run). The host
    # resolves locale.preference via POST /api/settings/describe; overriding
    # that single response in this page keeps <html lang="en"> stable even if
    # settings/document-updated fires during the run.
    intercept_errors = []

    def intercept_locale_settings(route):
        # NEVER fall back to route.continue_() on a transient fetch/parse hiccup:
        # forwarding the unmodified server response would silently switch this
        # session to the server's Chinese locale mid-run. Retry, then abort so
        # the failure surfaces immediately instead of corrupting the run.
        for attempt in range(3):
            try:
                response = route.fetch(timeout=60000)
                if response.status == 200:
                    payload = response.json()
                    value = (payload.get("result") or {}).get("value")
                    if isinstance(value, dict) and isinstance(value.get("namespaces"), list):
                        for ns in value["namespaces"]:
                            if isinstance(ns, dict) and ns.get("ns") == "locale" and isinstance(ns.get("value"), dict):
                                ns["value"]["preference"] = "en"
                    route.fulfill(response=response, body=json.dumps(payload))
                else:
                    route.fulfill(response=response)
                return
            except Exception as exc:
                last_error = f"{type(exc).__name__}: {exc}"
                if attempt < 2:
                    time.sleep(0.5)
        intercept_errors.append(last_error)
        try:
            route.abort()
        except Exception:
            pass

    page.route(re.compile(r"/api/settings/describe(?:\?|$)"), intercept_locale_settings)

    def on_console(message):
        if message.type in ("error", "warning"):
            console.append((message.type, message.text[:200]))

    page.on("console", on_console)
    page.on("pageerror", lambda error: console.append(("pageerror", str(error)[:300])))

    def on_request(request):
        if "/__agent-control-center/api" in request.url and request.method == "POST":
            try:
                body = request.post_data or ""
            except Exception:
                body = ""
            api_requests.append(body)
            match = re.search(r'"method"\s*:\s*"([^"]+)"', body)
            if match:
                api_methods.append(match.group(1))

    page.on("request", on_request)

    def on_response(response):
        if response.status >= 400:
            try:
                body = response.text()[:160]
            except Exception:
                body = ""
            bad_responses.append((response.status, response.url, body))

    page.on("response", on_response)

    page.goto(f"{args.base}/?token={args.token}", wait_until="domcontentloaded", timeout=60000)
    end = time.time() + 60
    while time.time() < end:
        if page.evaluate("() => document.querySelector('[data-dsh-boot]') === null"):
            break
        page.wait_for_timeout(400)
    page.wait_for_timeout(2500)
    # At this point the plugin root is not mounted; this checks html lang.
    ensure_english(page, "startup")

    for _ in range(10):
        if page.evaluate("() => document.querySelectorAll('[role=dialog]').length") == 0:
            break
        try:
            checkbox = page.locator('[role=dialog] input[type=checkbox]').first
            if checkbox.count() > 0 and not checkbox.is_checked():
                checkbox.check(timeout=2000, force=True)
                page.wait_for_timeout(300)
        except Exception:
            pass
        clicked = False
        for label in ("I understand", "Continue"):
            try:
                button = page.locator(f'[role=dialog] button:has-text("{label}")').first
                if button.count() > 0 and not button.is_disabled():
                    button.click(timeout=2000, force=True)
                    page.wait_for_timeout(500)
                    clicked = True
                    break
            except Exception:
                pass
        if clicked:
            continue
        try:
            close = page.locator('[role=dialog] [aria-label="Close"]').first
            if close.count() > 0:
                close.click(timeout=1000, force=True)
                page.wait_for_timeout(500)
                continue
            page.keyboard.press("Escape")
            page.wait_for_timeout(300)
        except Exception:
            page.keyboard.press("Escape")
            page.wait_for_timeout(300)

    settings_opened = False
    settings_error = None
    for _attempt in range(3):
        try:
            page.locator('[aria-label="Account menu"]').first.click(timeout=5000, force=True)
            page.wait_for_timeout(700)
            page.locator('[role=menuitem]:has-text("Settings")').first.click(timeout=5000)
            page.wait_for_timeout(1400)
            if "Open configuration file" in settings_dialog_text(page):
                settings_opened = True
                break
            dialog_text = scoped_text(page, "[role=dialog]")
            if "打开配置文件" in dialog_text:
                raise LanguageDriftError(
                    "settings dialog: expected English Settings but found the Chinese dialog "
                    "(打开配置文件). Set @deepseek-ai/dsh-client-locale preference to 'en', wait for "
                    "the host reload to settle, then rerun."
                )
            ensure_english(page, "settings dialog", scope_selector="[role=dialog]")
        except LanguageDriftError:
            raise
        except Exception as exc:
            settings_error = exc
            try:
                page.keyboard.press("Escape")
                page.wait_for_timeout(400)
            except Exception:
                pass
    if not settings_opened:
        detail = f"{type(settings_error).__name__}: {settings_error}" if settings_error else "Settings dialog did not expose the English settings anchor"
        raise RuntimeError(f"could not open the host Settings dialog in English — {detail}")

    ensure_english(page, "settings dialog", scope_selector="[role=dialog]")
    rec("setup", "English host UI and Settings dialog confirmed", True, f"html lang={html_lang(page)!r}")
    if not click_settings_nav(page, "Agent Control Center"):
        raise RuntimeError("Agent Control Center settings nav button is missing from the English settings dialog")
    page.wait_for_timeout(2200)
    if not wait_for(page, "Overview", 20):
        ensure_english(page, "Agent Control Center entry")
        raise RuntimeError("Agent Control Center did not render the English Overview page")
    rec("setup", "Agent Control Center opens on Overview", True)

    # --- Navigation: one row with four tabs; removed pages are gone from Overview ---
    def navigation_block():
        ensure_english(page, "navigation")
        click_settings_nav(page, "Agent Control Center")
        wait_for(page, "Overview", 15)
        tabs = page.evaluate("() => [...document.querySelectorAll('.acc-root nav.acc-tabs button')].map(b => b.textContent.trim())")
        if tabs != EXPECTED_TABS and any(CJK_RE.search(str(tab)) for tab in tabs):
            raise LanguageDriftError(
                f"navigation tabs switched to Chinese while document.lang={html_lang(page)!r}: {tabs}. "
                "Set the @deepseek-ai/dsh-client-locale preference to 'en', wait for the reload to settle, then rerun."
            )
        rec("navigation", "single-row tabs are Overview/AGENTS.md/Diagnostics/More", tabs == EXPECTED_TABS, tabs)
        root = text(page)
        removed = ["Agent info", "Instruction preview", "Templates", "Health check", "Remote access", "Restart & Resume"]
        present = [label for label in removed if label in root]
        rec("navigation", "removed pages are absent from the Overview first screen", len(present) == 0, present)
        rec("navigation", "no group labels or module badges", page.locator('.acc-root .acc-group-tabs').count() == 0)

    run_block("navigation", navigation_block)

    # --- Overview: calm first screen, today card, meta strip and folded technical details ---
    def overview_page():
        ensure_english(page, "Overview")
        opened = console_tab(page, "Overview")
        rec("Overview", "console tab Overview opens", opened, "" if opened else "Overview tab button missing")
        got = wait_for(page, "Today's usage", 30)
        rec("Overview", "today card renders", got, text(page)[:140] or f"root text empty; dialog={scoped_text(page, '[role=dialog]')[:180]!r}; lang={html_lang(page)!r}")
        if not got:
            return
        wait_until(page, lambda: any(needle in text(page) for needle in ["Calls", "Replaying usage", "Usage is off", "Today's usage is unavailable"]), 60)
        ensure_english(page, "Overview today card")
        root = text(page)
        metrics_ok = "Tokens" in root and "Calls" in root and "Cache hit" in root
        pending_ok = "Replaying usage" in root and "Calls" not in root
        rec("Overview", "today card metrics render", metrics_ok or pending_ok, root[:140])
        rec("Overview", "shortcuts are present", "Edit AGENTS.md" in root and "Open diagnostics" in root)
        rec("Overview", "environment strip renders", "Environment and status" in root and "Module status" in root)
        rec("Overview", "static stat tiles are gone", page.locator(".acc-root .acc-stat").count() == 0)
        tech = disclosure(page, "Technical details")
        tech_present = tech.count() > 0
        collapsed = tech_present and tech.get_attribute("aria-expanded") == "false"
        rec("Overview", "technical details starts collapsed", collapsed, "" if tech_present else "Technical details disclosure missing")
        if collapsed:
            tech.click(timeout=5000)
            page.wait_for_timeout(700)
            ensure_english(page, "Overview technical details")
            rec("Overview", "technical details expands", "Plugin version" in text(page) and "Module status" in text(page))
        else:
            rec("Overview", "technical details expands", False, "disclosure missing or not collapsed")
        shortcut = page.locator('.acc-root button').filter(has_text="Edit AGENTS.md")
        if shortcut.count() > 0:
            shortcut.first.click(timeout=6000)
            page.wait_for_timeout(900)
            ensure_english(page, "Overview shortcut target")
            page_id = page.evaluate("() => document.querySelector('.acc-root')?.getAttribute('data-acc-page')")
            rec("Overview", "shortcut navigates to AGENTS.md", page_id == "agents", page_id)
        else:
            rec("Overview", "shortcut navigates to AGENTS.md", False, "Edit AGENTS.md button missing")
        console_tab(page, "Overview")

    run_block("Overview", overview_page)

    # --- More: six read-only panels, lazy per-panel loads, no write actions ---
    def more_page():
        ensure_english(page, "More entry")
        before_tools = method_requests("tools.list")
        before_remote = method_requests("remote.status")
        opened = console_tab(page, "More")
        rec("More", "console nav opens More", opened, "" if opened else "More tab button missing")
        if not opened:
            return
        got = wait_for_any(page, ["Global tools", "Tool inventory unavailable"], 25)
        ensure_english(page, "More tools panel")
        rec("More", "default tools panel loads", got == "Global tools", got or text(page)[:140])
        category_tabs = page.evaluate("""() => [...document.querySelectorAll('.acc-root [role="tablist"][aria-label="More sections"] button')].map(b => b.textContent.trim())""")
        if category_tabs != EXPECTED_MORE_TABS and any(CJK_RE.search(str(tab)) for tab in category_tabs):
            raise LanguageDriftError(
                f"More category tabs switched to Chinese while document.lang={html_lang(page)!r}: {category_tabs}. "
                "Set the @deepseek-ai/dsh-client-locale preference to 'en', wait for the reload to settle, then rerun."
            )
        rec("More", "six category tabs render", category_tabs == EXPECTED_MORE_TABS, category_tabs)
        rec("More", "only tools.list was requested on entering More", method_requests("tools.list") > before_tools and method_requests("remote.status") == before_remote, f"tools +{method_requests('tools.list') - before_tools}")
        prefetched = [name for name in ["meta.agents", "meta.presets", "instruction.summary", "instruction.chain", "sessions.list", "workspace.pack.info", "remote.status"] if method_requests(name) > 0]
        rec("More", "inactive panels are not prefetched", len(prefetched) == 0, prefetched)

        def tools_section():
            ensure_english(page, "More tools")
            search = page.locator('.acc-root input[aria-label="Filter tools"]')
            rec("More", "tool search input renders", search.count() > 0)
            if search.count() > 0:
                search.first.fill("a")
                page.wait_for_timeout(700)
                ensure_english(page, "More tools filter")
                filtered = text(page)
                filtered_ok = re.search(r"\d+ / \d+", filtered) is not None or "No tools match the filter" in filtered or "No tools to show" in filtered
                rec("More", "tool search filters the table", filtered_ok, filtered[:120])
                search.first.fill("")
                page.wait_for_timeout(400)
            else:
                rec("More", "tool search filters the table", False, "Filter tools input missing")
            details = page.locator('.acc-root button').filter(has_text="Details")
            if details.count() > 0:
                details.first.click(timeout=5000)
                page.wait_for_timeout(500)
                end = time.time() + 25
                detail_text = ""
                while time.time() < end:
                    detail_text = nested_modal_text(page)
                    if "Tool details:" in detail_text or "Could not load tool details" in detail_text or "Tool detail" in detail_text:
                        break
                    page.wait_for_timeout(400)
                rec("More", "tool details open read-only", "Tool details:" in detail_text, detail_text[:140] or "no detail dialog")
                close_nested_dialog(page)
            else:
                no_tools = "No tools to show" in text(page)
                rec("More", "tool details open read-only", no_tools, "Details button missing; " + ("no tools to show" if no_tools else text(page)[:100]))

        run_section("More", "tools", tools_section)

        def runtime_section():
            ensure_english(page, "More Runtime panel")
            tab = more_tab_button(page, "Runtime")
            if tab.count() == 0:
                rec("More", "runtime panel renders read-only", False, "Runtime tab missing")
                return
            tab.first.click(timeout=5000)
            page.wait_for_timeout(700)
            runtime = wait_for_any(page, ["Default model", "Could not load runtime information"], 45)
            wait_until(page, lambda: "Presets" in text(page) or "Could not load runtime information" in text(page), 30)
            ensure_english(page, "More Runtime panel")
            rec("More", "runtime panel renders read-only", runtime == "Default model" and "Presets" in text(page), runtime or text(page)[:120])

        run_section("More", "runtime", runtime_section)

        def instructions_section():
            ensure_english(page, "More Instructions panel")
            tab = more_tab_button(page, "Instructions")
            if tab.count() == 0:
                rec("More", "instruction panel renders read-only", False, "Instructions tab missing")
                rec("More", "file-side instruction preview loads", False, "Instructions tab missing")
                return
            tab.first.click(timeout=5000)
            page.wait_for_timeout(700)
            instruction = wait_for_any(page, ["AGENTS.md module", "Instruction chain unavailable"], 25)
            ensure_english(page, "More Instructions panel")
            rec("More", "instruction panel renders read-only", instruction == "AGENTS.md module" and "Instruction preview" in text(page), instruction or text(page)[:120])
            preview_button = page.locator('.acc-root button').filter(has_text="Preview files side")
            if preview_button.count() > 0 and not preview_button.first.is_disabled():
                preview_button.first.click(timeout=6000)
                preview = wait_for_any(page, ["Text bytes", "Copy text", "Files-side preview unavailable", "Could not build the preview"], 60)
                ensure_english(page, "More Instructions panel")
                rec("More", "file-side instruction preview loads", preview in ("Text bytes", "Copy text"), preview or text(page)[:120])
            else:
                rec("More", "file-side instruction preview loads", False, "Preview files side button missing or disabled")

        run_section("More", "instructions", instructions_section)

        def sessions_section():
            ensure_english(page, "More Sessions panel")
            tab = more_tab_button(page, "Session analysis")
            if tab.count() == 0:
                rec("More", "sessions panel lists read-only", False, "Sessions tab missing")
                return
            tab.first.click(timeout=5000)
            page.wait_for_timeout(700)
            sessions = wait_for_any(page, ["Showing ", "No matching sessions", "Could not load"], 25)
            ensure_english(page, "More Sessions panel")
            rec("More", "sessions panel lists read-only", sessions in ("Showing ", "No matching sessions") and "Could not load" not in text(page), sessions or text(page)[:120])

        run_section("More", "sessions", sessions_section)

        def workspace_section():
            ensure_english(page, "More Workspace panel")
            tab = more_tab_button(page, "Workspace")
            if tab.count() == 0:
                rec("More", "workspace panel shows info", False, "Workspace tab missing")
                rec("More", "workspace Scan loads the scan result", False, "Workspace tab missing")
                return
            tab.first.click(timeout=5000)
            page.wait_for_timeout(700)
            workspace = wait_for_any(page, ["Workspace root", "Could not load workspace info"], 25)
            ensure_english(page, "More Workspace panel")
            rec("More", "workspace panel shows info", workspace == "Workspace root", workspace or text(page)[:120])
            scan = page.locator('.acc-root button').filter(has_text="Scan")
            if scan.count() > 0 and not scan.first.is_disabled():
                before_scan = method_requests("workspace.pack.scan")
                scan.first.click(timeout=6000)
                scanned = wait_for_any(page, ["Scan result", "Scan failed"], 30)
                ensure_english(page, "More Workspace panel")
                rec("More", "workspace Scan loads the scan result", scanned == "Scan result" and method_requests("workspace.pack.scan") > before_scan, f"{scanned or 'none'} scan +{method_requests('workspace.pack.scan') - before_scan}")
            else:
                rec("More", "workspace Scan loads the scan result", False, "Scan button missing or disabled")

        run_section("More", "workspace", workspace_section)

        def remote_section():
            ensure_english(page, "More Remote panel")
            before_status = method_requests("remote.status")
            before_zones = method_requests("remote.zones")
            tab = more_tab_button(page, "Remote")
            if tab.count() == 0:
                rec("More", "remote panel shows local status read-only", False, "Remote tab missing")
                rec("More", "remote reads status lazily and prefetches no zones", False, "Remote tab missing")
                return
            tab.first.click(timeout=5000)
            page.wait_for_timeout(700)
            remote = wait_for_any(page, ["Cloudflare token", "Could not load remote status"], 25)
            ensure_english(page, "More Remote panel")
            rec("More", "remote panel shows local status read-only", remote == "Cloudflare token" and "Remote access" in text(page), remote or text(page)[:120])
            rec("More", "remote reads status lazily and prefetches no zones", method_requests("remote.status") > before_status and method_requests("remote.zones") == before_zones and method_requests("remote.apply") == 0 and method_requests("remote.setToken") == 0, f"status +{method_requests('remote.status') - before_status} zones +{method_requests('remote.zones') - before_zones}")

        run_section("More", "remote", remote_section)
        ensure_english(page, "More after panels")

    run_block("More", more_page)

    # --- AGENTS.md: toolbar + editor + modals + folded scope; never saves ---
    def agents_page():
        ensure_english(page, "AGENTS.md")
        console_tab(page, "AGENTS.md")
        for _ in range(40):
            if page.locator('.acc-root textarea[aria-label="Editor"]').count() > 0:
                break
            page.wait_for_timeout(500)
        ensure_english(page, "AGENTS.md editor")
        editor = page.locator('.acc-root textarea[aria-label="Editor"]')
        rec("AGENTS.md", "editor renders", editor.count() > 0, text(page)[:140])
        if editor.count() == 0:
            rec_missing(
                "AGENTS.md",
                [
                    "editor holds text",
                    "file picker renders",
                    "save disabled when pristine",
                    "save enabled after edit",
                    "Templates button renders",
                    "template modal lists built-in and user templates",
                    "required variable disables replace",
                    "required variable input renders",
                    "filling the variable enables replace",
                    "template modal Cancel renders",
                    "backups modal opens",
                    "scope/budget starts collapsed",
                    "scope/budget expands with chain facts",
                    "effective instructions preview button renders",
                    "effective instructions preview opens read-only",
                ],
                "AGENTS.md editor did not render",
            )
            return
        value = editor.first.input_value()
        rec("AGENTS.md", "editor holds text", len(value) > 0, f"{len(value)} chars")
        select = page.locator('.acc-root select.acc-select').first
        select_count = select.count()
        rec("AGENTS.md", "file picker renders", select_count > 0, f"{select.locator('option').count() if select_count > 0 else 0} options")
        save = page.locator('.acc-root button').filter(has_text="Save").first
        save_present = save.count() > 0
        rec("AGENTS.md", "save disabled when pristine", save_present and save.is_disabled(), "" if save_present else "Save button missing")
        editor.first.fill(value + "\n<!-- interaction-probe -->\n")
        page.wait_for_timeout(600)
        rec("AGENTS.md", "save enabled after edit", save_present and not save.is_disabled(), "" if save_present else "Save button missing")

        def templates_section():
            ensure_english(page, "AGENTS.md Templates modal")
            templates = page.locator('.acc-root button').filter(has_text="Templates")
            rec("AGENTS.md", "Templates button renders", templates.count() > 0)
            template_steps = [
                "template modal lists built-in and user templates",
                "required variable disables replace",
                "required variable input renders",
                "filling the variable enables replace",
                "template modal Cancel renders",
            ]
            if templates.count() == 0:
                rec_missing("AGENTS.md", template_steps, "Templates button missing")
                return
            templates.first.click(timeout=6000)
            end = time.time() + 15
            modal_text = ""
            while time.time() < end:
                modal_text = nested_modal_text(page)
                if "Pick a template" in modal_text:
                    break
                page.wait_for_timeout(400)
            page.wait_for_timeout(500)
            modal_text = nested_modal_text(page)
            rec("AGENTS.md", "template modal lists built-in and user templates", "Pick a template" in modal_text and "Built-in" in modal_text and "Use template" in modal_text and "Manage templates" in modal_text, modal_text[:140])
            modal = page.locator('[role=dialog]').last
            insert = modal.locator('button').filter(has_text="Replace editor content")
            rec("AGENTS.md", "required variable disables replace", insert.count() > 0 and insert.last.is_disabled())
            var = modal.locator('input[aria-label="Project name"]')
            end = time.time() + 15
            while time.time() < end and var.count() == 0:
                page.wait_for_timeout(400)
            var_present = var.count() > 0
            rec("AGENTS.md", "required variable input renders", var_present)
            if var_present:
                var.first.fill("demo")
                enable_deadline = time.time() + 12
                while time.time() < enable_deadline and (insert.count() == 0 or insert.last.is_disabled()):
                    page.wait_for_timeout(300)
                rec("AGENTS.md", "filling the variable enables replace", insert.count() > 0 and not insert.last.is_disabled())
            else:
                rec("AGENTS.md", "filling the variable enables replace", False, "Project name input missing")
            cancel = modal.locator('button').filter(has_text="Cancel")
            cancel_present = cancel.count() > 0
            rec("AGENTS.md", "template modal Cancel renders", cancel_present)
            if cancel_present:
                cancel.first.click(timeout=5000)
                page.wait_for_timeout(500)
            else:
                close_nested_dialog(page)

        run_section("AGENTS.md", "templates", templates_section)

        def backups_section():
            ensure_english(page, "AGENTS.md Backups modal")
            backups = page.locator('.acc-root button').filter(has_text="Backups")
            if backups.count() == 0:
                rec("AGENTS.md", "backups modal opens", False, "Backups button missing")
                return
            backups.first.click(timeout=6000)
            end = time.time() + 12
            modal_text = ""
            while time.time() < end:
                modal_text = nested_modal_text(page)
                if "Backups and restore" in modal_text:
                    break
                page.wait_for_timeout(400)
            rec("AGENTS.md", "backups modal opens", "Backups and restore" in modal_text, modal_text[:120] or "no nested Backups dialog")
            close_nested_dialog(page)

        run_section("AGENTS.md", "backups", backups_section)

        def scope_section():
            ensure_english(page, "AGENTS.md Scope and budget")
            scope = disclosure(page, "Scope and budget")
            scope_present = scope.count() > 0
            collapsed = scope_present and scope.get_attribute("aria-expanded") == "false"
            rec("AGENTS.md", "scope/budget starts collapsed", collapsed, "" if scope_present else "Scope and budget disclosure missing")
            if collapsed:
                scope.click(timeout=5000)
                page.wait_for_timeout(500)
                root = text(page)
                rec("AGENTS.md", "scope/budget expands with chain facts", "Working directory" in root and "Chain bytes" in root)
            else:
                rec("AGENTS.md", "scope/budget expands with chain facts", False, "disclosure missing or not collapsed")
            preview = page.locator('.acc-root button').filter(has_text="View effective instructions")
            preview_present = preview.count() > 0
            rec("AGENTS.md", "effective instructions preview button renders", preview_present)
            if not preview_present:
                rec("AGENTS.md", "effective instructions preview opens read-only", False, "View effective instructions button missing")
                return
            preview.first.click(timeout=6000)
            end = time.time() + 20
            loaded = False
            effective_text = ""
            while time.time() < end:
                effective_text = nested_modal_text(page)
                if "Effective instructions preview" in effective_text and ("Total bytes" in effective_text or "Failed" in effective_text or "unavailable" in effective_text):
                    loaded = "Total bytes" in effective_text
                    break
                page.wait_for_timeout(400)
            rec("AGENTS.md", "effective instructions preview opens read-only", loaded, effective_text[:120] or "no nested preview dialog")
            close_nested_dialog(page)

        run_section("AGENTS.md", "scope", scope_section)
        # Do not save: disk stays untouched. Navigating away drops the in-memory draft.

    run_block("AGENTS.md", agents_page)

    # --- Diagnostics: conclusion, folded checks, lazy technical details and sub-views ---
    def diagnostics_page():
        ensure_english(page, "Diagnostics")
        console_tab(page, "Diagnostics")
        got = wait_for(page, "Recheck", 90)
        rec("Diagnostics", "diagnostics pass renders", got, text(page)[:140])
        if not got:
            return
        ensure_english(page, "Diagnostics")
        root = text(page)
        rec("Diagnostics", "conclusion and actions are present", "Export report" in root and "Ask an AI" in root)
        checks = disclosure(page, "All checks")
        checks_present = checks.count() > 0
        checks_collapsed = checks_present and checks.get_attribute("aria-expanded") == "false"
        rec("Diagnostics", "all checks starts collapsed", checks_collapsed, "" if checks_present else "All checks disclosure missing")
        if checks_collapsed:
            checks.click(timeout=5000)
            page.wait_for_timeout(700)
            rec("Diagnostics", "all checks expands", checks.get_attribute("aria-expanded") == "true" and "OK" in text(page))
        else:
            rec("Diagnostics", "all checks expands", False, "disclosure missing or not collapsed")
        before = health_summary_requests()
        tech = disclosure(page, "Technical details")
        tech_present = tech.count() > 0
        tech_collapsed = tech_present and tech.get_attribute("aria-expanded") == "false"
        rec("Diagnostics", "technical details starts collapsed", tech_collapsed, "" if tech_present else "Technical details disclosure missing")
        if tech_collapsed:
            tech.click(timeout=5000)
            end = time.time() + 25
            while time.time() < end and health_summary_requests() == before:
                page.wait_for_timeout(400)
            page.wait_for_timeout(1200)
            ensure_english(page, "Diagnostics technical details")
            rec("Diagnostics", "technical details loads health.summary on demand", health_summary_requests() > before and "Plugins" in text(page), f"requests +{health_summary_requests() - before}")
        else:
            rec("Diagnostics", "technical details loads health.summary on demand", False, "disclosure missing or not collapsed")
        tabs = page.locator('.acc-root [role="tablist"][aria-label="Technical detail views"]')
        wait_until(page, lambda: tabs.count() > 0, 25)
        tabs_present = tabs.count() > 0
        rec("Diagnostics", "technical detail tabs render", tabs_present)
        subviews = [
            ("Plugins", "health.plugins", ["Plugin inventory", "Plugin anomalies"]),
            ("Settings", "health.settings", ["Namespaces", "Redaction verified"]),
            ("Sections", "health.sections", ["Section conflicts", "No conflicts"]),
            ("Drift", "health.drift", ["Drift items", "Plugin rows", "Declared and running state"]),
            ("Compatibility", "health.compat", ["Level", "Compatibility reasons"]),
            ("Origins", "health.origins", ["Recent requests", "No requests recorded yet"]),
        ]
        if not tabs_present:
            for label, method, _needles in subviews:
                rec("Diagnostics", f"technical sub-view {label} loads {method}", False, "Technical detail tabs missing")
        else:
            for label, method, needles in subviews:
                def subview(label=label, method=method, needles=needles):
                    ensure_english(page, f"Diagnostics {label} sub-view")
                    before_sub = method_requests(method)
                    button = tabs.locator('button').filter(has_text=label)
                    if button.count() == 0:
                        rec("Diagnostics", f"technical sub-view {label} loads {method}", False, "tab missing")
                        return
                    button.first.click(timeout=5000)
                    end = time.time() + 25
                    matched = None
                    while time.time() < end:
                        current = text(page)
                        if method_requests(method) > before_sub:
                            for needle in needles:
                                if needle in current:
                                    matched = needle
                                    break
                        if matched is not None:
                            break
                        page.wait_for_timeout(400)
                    ensure_english(page, f"Diagnostics {label} sub-view")
                    rec("Diagnostics", f"technical sub-view {label} loads {method}", method_requests(method) > before_sub and matched is not None, f"{method} +{method_requests(method) - before_sub} {matched or ''}")
                run_section("Diagnostics", f"sub-view {label}", subview)

    run_block("Diagnostics", diagnostics_page)

    # --- Usage (first-level settings section): main card, refresh, folds, calendar, pricing ---
    def usage_page():
        ensure_english(page, "Usage entry")
        opened = click_settings_nav(page, "Usage")
        rec("Usage", "settings nav opens Usage", opened, "" if opened else "Usage settings nav button missing")
        got = wait_for(page, "Usage overview", 30)
        ensure_english(page, "Usage overview")
        rec("Usage", "headline card renders", got, text(page)[:140])
        if not got:
            return
        page.wait_for_timeout(1200)
        ensure_english(page, "Usage overview")
        root = text(page)
        rec("Usage", "one card holds spend and buckets", "Spend" in root and "Total tokens" in root and "Cache hit" in root)
        rec("Usage", "collection switch is accessible", page.locator('.acc-root [role="switch"]').count() > 0)
        before_overview = method_requests("usage.overview")
        before_quota = method_requests("quota.list")
        refresh = page.locator('.acc-root button[aria-label="Refresh usage statistics"]')
        refresh_present = refresh.count() > 0
        rec("Usage", "top refresh button renders", refresh_present)
        if refresh_present:
            refresh.first.click(timeout=6000)
            refreshed = wait_until(page, lambda: method_requests("usage.overview") > before_overview and method_requests("quota.list") > before_quota, 30)
            rec("Usage", "top refresh requests usage.overview and quota.list", refreshed, f"overview +{method_requests('usage.overview') - before_overview} quota +{method_requests('quota.list') - before_quota}")
        else:
            rec("Usage", "top refresh requests usage.overview and quota.list", False, "Refresh usage statistics button missing")
        for title in ["Trend and models", "Usage records", "Advanced"]:
            btn = disclosure(page, title)
            present = disclosure_count(page, title) > 0
            expanded = btn.get_attribute("aria-expanded") if present else None
            rec("Usage", f"{title} starts collapsed", present and expanded == "false", f"aria-expanded={expanded!r}" if present else "disclosure missing")

        def trend_section():
            ensure_english(page, "Usage Trend and models")
            trend = disclosure(page, "Trend and models")
            if disclosure_count(page, "Trend and models") == 0:
                rec("Usage", "Trend and models expands", False, "disclosure missing")
                rec("Usage", "trend/model section loads the model table", False, "disclosure missing")
                rec_missing("Usage", TREND_HEATMAP_STEPS, "Trend and models disclosure missing")
                rec("Usage", "Provider toggle renders", False, "Trend and models disclosure missing")
                rec("Usage", "Provider view loads usage.byProvider", False, "Trend and models disclosure missing")
                return
            if trend.get_attribute("aria-expanded") == "false":
                trend.click(timeout=5000)
                page.wait_for_timeout(700)
            expanded = trend.get_attribute("aria-expanded") == "true"
            rec("Usage", "Trend and models expands", expanded, "" if expanded else "aria-expanded not true after click")
            if not expanded:
                rec("Usage", "trend/model section loads the model table", False, "Trend and models did not expand")
                rec_missing("Usage", TREND_HEATMAP_STEPS, "Trend and models did not expand")
                rec("Usage", "Provider toggle renders", False, "Trend and models did not expand")
                rec("Usage", "Provider view loads usage.byProvider", False, "Trend and models did not expand")
                return
            models = wait_for_any(page, ["Model / provider", "No model usage in this window", "Models are unavailable", "Could not load models"], 60)
            ensure_english(page, "Usage Trend and models")
            rec("Usage", "trend/model section loads the model table", models is not None and "Could not load models" not in text(page), models or "none")

            # --- Usage calendar heatmap (0.39.x): read-only, no writes ---
            svg = page.locator('.acc-root svg.acc-heatmap')
            calendar_ready = wait_until(page, lambda: svg.count() == 1, 30)
            ensure_english(page, "Usage calendar")
            calendar_state = page.evaluate("""() => {
              const svg = document.querySelector('.acc-root svg.acc-heatmap');
              if (!svg) return { present: false, rects: 0, selected: 0, selectedIndex: -1, aria: '', readout: '' };
              const rects = [...svg.querySelectorAll('rect')];
              const prev = svg.previousElementSibling;
              const readout = prev && prev.getAttribute('aria-live') === 'polite' ? (prev.innerText || '') : '';
              return {
                present: true,
                rects: rects.length,
                selected: rects.filter(r => r.getAttribute('data-selected') === 'true').length,
                selectedIndex: rects.findIndex(r => r.getAttribute('data-selected') === 'true'),
                aria: svg.getAttribute('aria-label') || '',
                readout: readout,
              };
            }""")
            calendar_text = text(page)
            rec("Usage", "Usage calendar renders (svg.acc-heatmap)", calendar_ready and calendar_state.get("present") is True and "Usage calendar" in calendar_text, f"svg={calendar_state.get('present')} rects={calendar_state.get('rects')}")
            rec("Usage", "usage calendar grid has 182 rects (26 weeks x 7 days)", calendar_state.get("rects") == 182, f"rects={calendar_state.get('rects')} aria={calendar_state.get('aria')!r}")
            rec("Usage", "usage calendar marks exactly one selected day", calendar_state.get("selected") == 1, f"selected={calendar_state.get('selected')} index={calendar_state.get('selectedIndex')}")
            if not (calendar_ready and calendar_state.get("present") is True):
                rec_missing("Usage", TREND_HEATMAP_STEPS, "Usage calendar heatmap missing")
            else:
                clicked_cost = page.evaluate("""() => {
                  const group = document.querySelector('.acc-root [role="group"][aria-label="Calendar metric"]');
                  if (!group) return false;
                  const btn = [...group.querySelectorAll('button')].find(b => b.textContent.trim() === 'Cost');
                  if (!btn) return false;
                  btn.click();
                  return true;
                }""")
                cost_ok = wait_until(page, lambda: page.evaluate("""() => {
                  const svg = document.querySelector('.acc-root svg.acc-heatmap');
                  const group = document.querySelector('.acc-root [role="group"][aria-label="Calendar metric"]');
                  if (!svg || !group) return false;
                  const btn = [...group.querySelectorAll('button')].find(b => b.textContent.trim() === 'Cost');
                  return Boolean(btn && btn.getAttribute('aria-pressed') === 'true' && (svg.getAttribute('aria-label') || '').includes('Cost'));
                }"""), 10)
                cost_aria = page.evaluate("() => document.querySelector('.acc-root svg.acc-heatmap')?.getAttribute('aria-label') || ''")
                rec("Usage", "Cost metric button sets aria-pressed and Cost aria-label", clicked_cost and cost_ok, f"clicked={clicked_cost} aria={cost_aria!r}")
                clicked_tokens = page.evaluate("""() => {
                  const group = document.querySelector('.acc-root [role="group"][aria-label="Calendar metric"]');
                  if (!group) return false;
                  const btn = [...group.querySelectorAll('button')].find(b => b.textContent.trim() === 'Tokens');
                  if (!btn) return false;
                  btn.click();
                  return true;
                }""")
                tokens_ok = wait_until(page, lambda: page.evaluate("""() => {
                  const svg = document.querySelector('.acc-root svg.acc-heatmap');
                  const group = document.querySelector('.acc-root [role="group"][aria-label="Calendar metric"]');
                  if (!svg || !group) return false;
                  const buttons = [...group.querySelectorAll('button')];
                  const tokens = buttons.find(b => b.textContent.trim() === 'Tokens');
                  const cost = buttons.find(b => b.textContent.trim() === 'Cost');
                  return Boolean(tokens && tokens.getAttribute('aria-pressed') === 'true' && (!cost || cost.getAttribute('aria-pressed') === 'false') && (svg.getAttribute('aria-label') || '').includes('Tokens'));
                }"""), 10)
                tokens_aria = page.evaluate("() => document.querySelector('.acc-root svg.acc-heatmap')?.getAttribute('aria-label') || ''")
                rec("Usage", "Tokens metric button restores the Tokens view", clicked_tokens and tokens_ok, f"clicked={clicked_tokens} aria={tokens_aria!r}")

                slider = page.locator('.acc-root input[type="range"][aria-label="Select day"]')
                before_readout = calendar_state.get("readout", "")
                before_index = calendar_state.get("selectedIndex", -1)
                if slider.count() == 0:
                    rec("Usage", "range slider selection updates readout to a valid day", False, "Select day range input missing")
                else:
                    try:
                        slider.first.focus()
                        page.keyboard.press("Home")
                        page.wait_for_timeout(700)
                    except Exception:
                        pass
                    after = page.evaluate("""() => {
                      const svg = document.querySelector('.acc-root svg.acc-heatmap');
                      const input = document.querySelector('.acc-root input[type="range"][aria-label="Select day"]');
                      if (!svg || !input) return { selected: 0, selectedIndex: -1, readout: '', valuetext: '' };
                      const rects = [...svg.querySelectorAll('rect')];
                      const prev = svg.previousElementSibling;
                      const readout = prev && prev.getAttribute('aria-live') === 'polite' ? (prev.innerText || '') : '';
                      return {
                        selected: rects.filter(r => r.getAttribute('data-selected') === 'true').length,
                        selectedIndex: rects.findIndex(r => r.getAttribute('data-selected') === 'true'),
                        readout: readout,
                        valuetext: input.getAttribute('aria-valuetext') || '',
                      };
                    }""")
                    if after.get("selectedIndex") == before_index:
                        try:
                            page.locator('.acc-root svg.acc-heatmap rect').first.click(timeout=5000, force=True)
                            page.wait_for_timeout(600)
                            after = page.evaluate("""() => {
                              const svg = document.querySelector('.acc-root svg.acc-heatmap');
                              if (!svg) return { selected: 0, selectedIndex: -1, readout: '', valuetext: '' };
                              const rects = [...svg.querySelectorAll('rect')];
                              const prev = svg.previousElementSibling;
                              const readout = prev && prev.getAttribute('aria-live') === 'polite' ? (prev.innerText || '') : '';
                              return {
                                selected: rects.filter(r => r.getAttribute('data-selected') === 'true').length,
                                selectedIndex: rects.findIndex(r => r.getAttribute('data-selected') === 'true'),
                                readout: readout,
                                valuetext: '',
                              };
                            }""")
                        except Exception:
                            pass
                    readout_after = (after.get("readout") or "").strip()
                    valid_readout = bool(DATE_READOUT_RE.match(readout_after))
                    changed = readout_after != (before_readout or "").strip()
                    selection_ok = (
                        after.get("selected") == 1
                        and valid_readout
                        and (changed or before_index == 0 or after.get("selectedIndex") != before_index)
                    )
                    rec("Usage", "range slider selection updates readout to a valid day", selection_ok, f"before={before_readout!r} after={readout_after!r} index={after.get('selectedIndex')} changed={changed}")

                weeks_select = page.locator('.acc-root select.acc-select[aria-label="Calendar weeks"]')
                if weeks_select.count() == 0:
                    rec("Usage", "weeks select switches to 4 weeks (28 rects)", False, "Calendar weeks select missing")
                    rec("Usage", "weeks select returns to 26 weeks (182 rects)", False, "Calendar weeks select missing")
                else:
                    weeks_select.first.select_option("4")
                    four_ok = wait_until(page, lambda: page.locator('.acc-root svg.acc-heatmap rect').count() == 28, 10)
                    four = page.evaluate("""() => {
                      const svg = document.querySelector('.acc-root svg.acc-heatmap');
                      if (!svg) return { rects: 0, selected: 0, aria: '' };
                      const rects = [...svg.querySelectorAll('rect')];
                      return { rects: rects.length, selected: rects.filter(r => r.getAttribute('data-selected') === 'true').length, aria: svg.getAttribute('aria-label') || '' };
                    }""")
                    rec("Usage", "weeks select switches to 4 weeks (28 rects)", four_ok and four.get("rects") == 28 and four.get("selected") == 1 and "4 weeks" in four.get("aria", ""), f"rects={four.get('rects')} selected={four.get('selected')} aria={four.get('aria')!r}")
                    weeks_select.first.select_option("26")
                    back_ok = wait_until(page, lambda: page.locator('.acc-root svg.acc-heatmap rect').count() == 182, 10)
                    back = page.evaluate("""() => {
                      const svg = document.querySelector('.acc-root svg.acc-heatmap');
                      if (!svg) return { rects: 0, selected: 0, aria: '' };
                      const rects = [...svg.querySelectorAll('rect')];
                      return { rects: rects.length, selected: rects.filter(r => r.getAttribute('data-selected') === 'true').length, aria: svg.getAttribute('aria-label') || '' };
                    }""")
                    rec("Usage", "weeks select returns to 26 weeks (182 rects)", back_ok and back.get("rects") == 182 and back.get("selected") == 1 and "26 weeks" in back.get("aria", ""), f"rects={back.get('rects')} selected={back.get('selected')} aria={back.get('aria')!r}")

            ensure_english(page, "Usage after calendar checks")
            provider_before = method_requests("usage.byProvider")
            providers = page.locator('.acc-root [role="group"][aria-label="Grouping"] button').filter(has_text="Providers")
            providers_present = providers.count() > 0
            rec("Usage", "Provider toggle renders", providers_present)
            if providers_present:
                providers.first.click(timeout=5000)
                loaded = wait_until(page, lambda: method_requests("usage.byProvider") > provider_before and "Loading providers" not in text(page), 30)
                ensure_english(page, "Usage Provider view")
                current = text(page)
                rec("Usage", "Provider view loads usage.byProvider", loaded and "Could not load providers" not in current, f"byProvider +{method_requests('usage.byProvider') - provider_before}")
            else:
                rec("Usage", "Provider view loads usage.byProvider", False, "Providers toggle missing")

        run_section("Usage", "trend", trend_section)

        def records_section():
            ensure_english(page, "Usage records")
            records = disclosure(page, "Usage records")
            if disclosure_count(page, "Usage records") == 0:
                rec("Usage", "records table loads", False, "Usage records disclosure missing")
                return
            if records.get_attribute("aria-expanded") == "false":
                records.click(timeout=5000)
                page.wait_for_timeout(300)
            wait_until(page, lambda: any(needle in text(page) for needle in ["Model / route", "No calls recorded yet", "Session logs cannot be read", "Could not load usage records", "Some session logs timed out"]), 45)
            page.wait_for_timeout(400)
            ensure_english(page, "Usage records")
            current = text(page)
            records_ok = records.get_attribute("aria-expanded") == "true" and ("Model / route" in current or "No calls recorded yet" in current or "Session logs cannot be read" in current) and "Could not load usage records" not in current
            rec("Usage", "records table loads", records_ok, current[:140] if not records_ok else "")

        run_section("Usage", "records", records_section)

        usage_state = {"advanced_open": False}
        recompute_before = method_requests("usage.recompute")

        def advanced_section():
            ensure_english(page, "Usage Advanced")
            catalog_before = method_requests("quota.catalog")
            advanced = disclosure(page, "Advanced")
            if disclosure_count(page, "Advanced") == 0:
                rec_missing(
                    "Usage",
                    [
                        "advanced exposes the log limit and ledger controls",
                        "advanced lazily loads quota.catalog",
                        "ledger self-check button renders",
                        "ledger self-check runs usage.diagnose read-only",
                    ],
                    "Advanced disclosure missing",
                )
                return
            if advanced.get_attribute("aria-expanded") == "false":
                advanced.click(timeout=5000)
                page.wait_for_timeout(300)
            usage_state["advanced_open"] = advanced.get_attribute("aria-expanded") == "true"
            if not usage_state["advanced_open"]:
                rec_missing(
                    "Usage",
                    [
                        "advanced exposes the log limit and ledger controls",
                        "advanced lazily loads quota.catalog",
                        "ledger self-check button renders",
                        "ledger self-check runs usage.diagnose read-only",
                    ],
                    "Advanced did not expand",
                )
                return
            page.wait_for_timeout(1400)
            ensure_english(page, "Usage Advanced")
            root = text(page)
            rec("Usage", "advanced exposes the log limit and ledger controls", "Log limit" in root and "Ledger self-check" in root and "Rebuild ledger" in root, root[:140])
            catalog_loaded = wait_until(page, lambda: method_requests("quota.catalog") > catalog_before and "Supported quota sources" in text(page), 25)
            rec("Usage", "advanced lazily loads quota.catalog", catalog_loaded, f"catalog +{method_requests('quota.catalog') - catalog_before}")
            diag_before = method_requests("usage.diagnose")
            run_check = page.locator('.acc-root button').filter(has_text="Run check")
            rec("Usage", "ledger self-check button renders", run_check.count() > 0)
            if run_check.count() > 0 and not run_check.first.is_disabled():
                run_check.first.click(timeout=6000)
                result = None
                end = time.time() + 30
                while time.time() < end:
                    current = text(page)
                    if method_requests("usage.diagnose") > diag_before:
                        for needle in ["Ledger OK", "notice(s)", "Ledger unreadable", "Ledger self-check failed"]:
                            if needle in current:
                                result = needle
                                break
                    if result is not None:
                        break
                    page.wait_for_timeout(400)
                ensure_english(page, "Usage ledger self-check")
                rec("Usage", "ledger self-check runs usage.diagnose read-only", method_requests("usage.diagnose") > diag_before and result in ("Ledger OK", "notice(s)") and "Ledger self-check failed" not in text(page), result or "none")
            else:
                rec("Usage", "ledger self-check runs usage.diagnose read-only", False, "Run check missing or disabled")

        run_section("Usage", "advanced controls", advanced_section)

        def pricing_section():
            ensure_english(page, "Usage Pricing and peak")
            if not usage_state.get("advanced_open"):
                rec_missing("Usage", PRICING_STEPS, "Advanced section is not open; pricing panel unavailable")
                return
            pricing_ready = wait_for_any(page, ["Pricing and peak", "Pricing is unavailable", "Could not load pricing"], 25)
            ensure_english(page, "Usage Pricing and peak")
            current = text(page)
            panel_ok = (
                pricing_ready == "Pricing and peak"
                and "Price source" in current
                and "Resolved entries" in current
                and "Peak/off-peak rule" in current
                and method_requests("usage.prices") > 0
            )
            rec("Usage", "Pricing and peak panel renders with source and rule facts", panel_ok, pricing_ready or current[:140])
            # Wait until the pricing panel finishes its async load (form inputs or error state).
            wait_until(page, lambda: by_aria(page, "input", "Model ID").count() > 0 or "Could not load pricing" in text(page), 30)
            current = text(page)
            lower = current.lower()
            resolved_ok = pricing_ready == "Pricing and peak" and "resolved prices" in lower and ("no resolved price entries" in lower or "input $/m" in lower)
            rec("Usage", "pricing shows resolved price table or empty state", resolved_ok, current[-400:] if not resolved_ok else "")
            unpriced_ok = pricing_ready == "Pricing and peak" and ("no unpriced models" in lower or "unpriced models (recent ledger usage)" in lower)
            rec("Usage", "pricing shows unpriced models or No unpriced models", unpriced_ok, current[-400:] if not unpriced_ok else "")
            if pricing_ready != "Pricing and peak":
                rec_missing("Usage", PRICING_STEPS[3:], f"Pricing panel not available: {pricing_ready or 'timeout'}")
                return
            model_input = by_aria(page, "input", "Model ID")
            input_input = by_aria(page, "input", "Input (per million tokens)")
            output_input = by_aria(page, "input", "Output (per million tokens)")
            fields_ok = (
                model_input.count() > 0
                and input_input.count() > 0
                and output_input.count() > 0
                and "add price override" in text(page).lower()
            )
            rec("Usage", "Add price override form renders Model ID, Input and Output inputs", fields_ok, f"model={model_input.count()} input={input_input.count()} output={output_input.count()}")
            optional_ok = (
                by_aria(page, "input", "Provider (optional)").count() > 0
                and by_aria(page, "input", "Cache read (optional)").count() > 0
                and by_aria(page, "input", "Cache write (optional)").count() > 0
                and page.locator('.acc-root input[aria-label^="Off-peak ratio"]').count() > 0
                and by_aria(page, "select", "Currency").count() > 0
                and by_aria(page, "input", "Apply off-peak discount").count() > 0
                and page.locator('.acc-root button').filter(has_text="Save price").count() > 0
            )
            rec("Usage", "price override form renders optional controls and Save price", optional_ok)
            save_price = page.locator('.acc-root button').filter(has_text="Save price")
            if save_price.count() == 0 or not fields_ok:
                rec("Usage", "empty Save price shows local validation without usage.prices.set", False, "Save price button or required form fields missing")
                rec("Usage", "price override fields accept input without usage.prices.set", False, "Save price button or required form fields missing")
                return
            before_set = method_requests("usage.prices.set")
            save_price.first.click(timeout=5000)
            validation = wait_for_any(page, ["Enter a model ID", "Enter a non-negative number", "Off-peak ratio must be in (0, 1]"], 8)
            after_validation = method_requests("usage.prices.set")
            rec(
                "Usage",
                "empty Save price shows local validation without usage.prices.set",
                validation == "Enter a model ID" and after_validation == before_set,
                f"validation={validation!r} prices_set+{after_validation - before_set}",
            )
            model_input.first.fill("acc-regression-probe")
            input_input.first.fill("0")
            output_input.first.fill("0")
            page.wait_for_timeout(300)
            values_ok = (
                model_input.first.input_value() == "acc-regression-probe"
                and input_input.first.input_value() == "0"
                and output_input.first.input_value() == "0"
            )
            after_fill = method_requests("usage.prices.set")
            rec(
                "Usage",
                "price override fields accept input without usage.prices.set",
                values_ok and after_fill == before_set,
                f"values_ok={values_ok} prices_set+{after_fill - before_set}",
            )
            model_input.first.fill("")
            input_input.first.fill("")
            output_input.first.fill("")

        run_section("Usage", "pricing", pricing_section)

        rec("Usage", "recompute is never triggered by the regression", method_requests("usage.recompute") == recompute_before, f"recompute +{method_requests('usage.recompute') - recompute_before}")
        rec("Usage", "usage.prices.set is never requested by the regression", method_requests("usage.prices.set") == 0, f"prices_set={method_requests('usage.prices.set')}")

    run_block("Usage", usage_page)

    bad = [entry for entry in console if entry is not None and entry[0] in ("error", "pageerror")]
    rec(
        "global",
        "console errors",
        len(bad) == 0 and len(bad_responses) == 0,
        json.dumps({"console": bad[:3], "responses": bad_responses[:3]}, ensure_ascii=False)[:300],
    )

except LanguageDriftError as exc:
    print(f"ABORT: language drift: {exc}", file=sys.stderr)
    rec("global", "language lock", False, str(exc))
except KeyboardInterrupt as exc:
    print(f"ABORT: interrupted: {exc}", file=sys.stderr)
    rec("global", "run interrupted", False, str(exc) or "KeyboardInterrupt")
except Exception as exc:
    print(f"ABORT: {type(exc).__name__}: {exc}", file=sys.stderr)
    rec("global", "run aborted", False, f"{type(exc).__name__}: {exc}")
finally:
    if page is not None:
        try:
            if not page.is_closed():
                save_screenshot_atomic(page, args.out)
        except Exception as exc:
            print(f"WARN: final screenshot failed: {type(exc).__name__}: {exc}", file=sys.stderr)
    try:
        if context is not None:
            context.close()
    except Exception:
        pass
    try:
        if browser is not None:
            browser.close()
    except Exception:
        pass
    try:
        if playwright is not None:
            playwright.stop()
    except Exception:
        pass
    failed = [entry for entry in results if not entry["ok"]]
    passed = len(results) - len(failed)
    if failed:
        print("FAILED STEPS:")
        for entry in failed:
            print(f"  - {entry['page']} / {entry['step']}: {entry['detail']}")
    print(f"RESULT {passed}/{len(results)} passed")
    try:
        atomic_write_text(os.path.join(args.out, "results.json"), json.dumps(results, ensure_ascii=False, indent=1))
    except Exception as exc:
        print(f"ERROR: could not write results.json: {type(exc).__name__}: {exc}", file=sys.stderr)
        passed = -1
        failed = failed or [{"page": "global", "step": "results write", "detail": str(exc)}]
    try:
        fcntl.flock(lock_handle.fileno(), fcntl.LOCK_UN)
    except Exception:
        pass
    try:
        lock_handle.close()
    except Exception:
        pass
    exit_code = 0 if passed >= 0 and len(failed) == 0 else 1

sys.exit(exit_code)
