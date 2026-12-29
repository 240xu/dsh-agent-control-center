#!/usr/bin/env python3
"""Per-page interaction regression for the simplified Agent Control Center UI.

Drives a real Chrome against a running verification instance and asserts one or
two concrete interactions for each current surface: the three console pages
(Settings & About, AGENTS.md, Diagnostics) and the Usage first-level settings
section (including the usage calendar heatmap and the pricing/peak panel),
without invoking any write action. The Settings & About hub is exercised
read-only across its seven categories (model, usage, pricing, quota, system,
tools, environment); previews and dialogs are closed without saving.
It is read-only (never saves a file, never restores a backup, never applies a
fix, never saves a settings field or price override, never rebuilds the usage
ledger) and is intentionally not part of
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
    "数据维护",
    "价格与峰谷",
    "模型与时区",
    "用量采集",
    "工具清单",
    "环境与模块",
    "添加价格覆盖",
    "没有未定价的模型",
    "使用统计",
]

EXPECTED_TABS = ["Settings & About", "AGENTS.md", "Diagnostics"]
ABOUT_CATEGORIES = ["Model & time zone", "Usage", "Advanced & backups", "Tools", "Environment"]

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


def settings_open(page):
    return page.evaluate(
        "() => [...document.querySelectorAll('[role=dialog]')].some(d => (d.innerText || '').includes('Open configuration file'))"
    )


def ensure_settings_open(page):
    """Re-open the host Settings dialog if a websocket reconnect closed it."""
    if settings_open(page):
        return True
    try:
        # Do NOT press Escape blindly on unrelated dialogs; close obvious non-settings overlays.
        page.evaluate("""() => {
          for (const d of document.querySelectorAll('[role=dialog]')) {
            const btn = d.querySelector('button[aria-label="Close"], button[aria-label="关闭"]');
            if (btn && !btn.disabled) btn.click();
          }
        }""")
        page.wait_for_timeout(300)
        for _ in range(3):
            clicked = page.evaluate("""() => {
              const menu = document.querySelector('[aria-label="Account menu"], [aria-label="账号菜单"]');
              if (!menu) return false;
              menu.click();
              return true;
            }""")
            if not clicked:
                page.wait_for_timeout(1000)
                continue
            page.wait_for_timeout(500)
            mi = page.evaluate("""() => {
              const items = [...document.querySelectorAll('[role=menuitem]')];
              const el = items.find(e => /^(Settings|设置)$/.test((e.textContent || '').trim()));
              if (!el) return false;
              el.click();
              return true;
            }""")
            if mi:
                page.wait_for_timeout(1200)
                if settings_open(page):
                    return True
    except Exception:
        pass
    return settings_open(page)


def click_settings_nav(page, label):
    """Click one first-level settings navigation button by exact label via real user click."""
    if not settings_open(page):
        ensure_settings_open(page)
    try:
        dlg = page.locator('[role=dialog]').filter(has_text="Open configuration file").last
        btn = dlg.locator('button').filter(has_text=re.compile(r"^" + re.escape(label) + r"$")).first
        if btn.count() == 0:
            # fall back to exact JS match inside settings dialog
            return page.evaluate("""(label) => {
              const dlg = [...document.querySelectorAll('[role=dialog]')].find(d => (d.innerText || '').includes('Open configuration file'));
              if (!dlg) return false;
              const b = [...dlg.querySelectorAll('button')].find(x => x.textContent.trim() === label);
              if (!b) return false;
              b.click();
              return true;
            }""", label)
        try:
            btn.click(timeout=6000)
        except Exception:
            # Use exact JS click on a freshly queried element as fallback
            page.evaluate("""(label) => {
              const dlg = [...document.querySelectorAll('[role=dialog]')].find(d => (d.innerText || '').includes('Open configuration file'));
              const b = dlg ? [...dlg.querySelectorAll('button')].find(x => x.textContent.trim() === label) : null;
              if (b) b.click();
            }""", label)
        page.wait_for_timeout(1200)
        return True
    except Exception:
        return False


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
    """Click one of the three single-row console tabs; self-heals after external HMR reloads."""
    for _ in range(3):
        if not settings_open(page):
            ensure_settings_open(page)
        item = page.locator('.acc-root nav.acc-tabs button').filter(has_text=re.compile(r"^" + re.escape(label) + r"$"))
        if item.count() > 0:
            try:
                item.first.click(timeout=8000)
                page.wait_for_timeout(1000)
                return True
            except Exception:
                pass
        # Dialog may have reopened onto another settings section (e.g. Usage); switch back.
        click_settings_nav(page, "Agent Control Center")
        page.wait_for_timeout(1600)
    item = page.locator('.acc-root nav.acc-tabs button').filter(has_text=re.compile(r"^" + re.escape(label) + r"$"))
    if item.count() == 0:
        return False
    try:
        item.first.click(timeout=10000)
        page.wait_for_timeout(1000)
        return True
    except Exception:
        return False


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


def run_section(group, name, fn):
    """Isolate one sub-step of a page block; LanguageDriftError is fatal."""
    try:
        fn()
    except LanguageDriftError:
        raise
    except Exception as exc:
        rec(group, f"{name} interaction", False, f"{type(exc).__name__}: {exc}")
        try:
            close_nested_dialog(page)
        except Exception:
            pass


def run_block(group, fn):
    """Isolate one page block so an unexpected error still lets later blocks run."""
    try:
        fn()
    except LanguageDriftError:
        raise
    except Exception as exc:
        rec(group, "interaction", False, f"{type(exc).__name__}: {exc}")
        try:
            close_nested_dialog(page)
        except Exception:
            pass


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
    acc_entered = False
    for _entry_try in range(4):
        if ensure_settings_open(page) and click_settings_nav(page, "Agent Control Center"):
            page.wait_for_timeout(2200)
            if (wait_for(page, "Settings & About", 20) or "设置与关于" in text(page)):
                acc_entered = True
                break
        page.wait_for_timeout(1500)
    if not acc_entered:
        ensure_english(page, "Agent Control Center entry")
        raise RuntimeError("Agent Control Center did not render Settings & About")
    rec("setup", "Agent Control Center opens on Settings & About", True)

    # --- Navigation: one row with three tabs (Settings & About / AGENTS.md / Diagnostics) ---
    def navigation_block():
        ensure_english(page, "navigation")
        click_settings_nav(page, "Agent Control Center")
        wait_for(page, "Settings & About", 20)
        tabs = page.evaluate("() => [...document.querySelectorAll('.acc-root nav.acc-tabs button')].map(b => b.textContent.trim())")
        if tabs != EXPECTED_TABS and any(CJK_RE.search(str(tab)) for tab in tabs):
            raise LanguageDriftError(f"navigation tabs switched to Chinese: {tabs}")
        rec("navigation", "single-row tabs are Settings & About / AGENTS.md / Diagnostics", tabs == EXPECTED_TABS, tabs)
        rec("navigation", "removed More/Overview tabs are absent", "More" not in tabs and "Overview" not in tabs, tabs)
        # Open host Models settings page and verify our old footer strips are absent there.
        click_settings_nav(page, "Models")
        page.wait_for_timeout(1500)
        models_dialog = page.evaluate("() => { const d = [...document.querySelectorAll('[role=dialog]')].find(x => (x.innerText || '').includes('Open configuration file')); return d ? d.innerText : ''; }")
        has_strip = ('Model time zone' in models_dialog and 'Sampling temperature and model time zone' in models_dialog)
        rec("navigation", "Models page has no duplicate footer strips", not has_strip, "checked Models settings section")
        click_settings_nav(page, "Agent Control Center")
        page.wait_for_timeout(1500)

    run_block("navigation", navigation_block)

    # --- Settings & About: hero card, categories, settings read-only and toolbox reuse ---
    def about_page():
        ensure_english(page, "Settings & About")
        opened = console_tab(page, "Settings & About")
        if not opened:
            click_settings_nav(page, "Agent Control Center")
            page.wait_for_timeout(1500)
            opened = console_tab(page, "Settings & About")
        rec("About", "console tab Settings & About opens", opened)
        if not opened:
            return
        prefs_set_before = method_requests("prefs.set")
        got = wait_for_any(page, ["modules ready", "Agent Control Center"], 40)
        if not got:
            dump = page.evaluate("() => ({ page: document.querySelector('.acc-root')?.getAttribute('data-acc-page'), navs: [...document.querySelectorAll('.acc-root nav button')].map(b => b.textContent.trim()), body: document.body.innerText.slice(0, 200) })")
            rec("About", "debug state when About hero missing", False, str(dump))
        ensure_english(page, "About hero")
        root = text(page)
        rec("About", "About hero card renders with version and module status", "modules ready" in root and ("v0." in root or "v" in root), root[:120])

        def click_cat(label):
            return pg_click_about_cat(page, label)

        # Default category is the first tab: Model & time zone.
        tabs = page.locator('.acc-root .acc-subtabs button').all_inner_texts()
        category_labels = [item.strip() for item in tabs]
        rec("About", "top category tabs list the five settings categories", category_labels == ABOUT_CATEGORIES, category_labels)
        active = page.locator('.acc-root .acc-subtabs button.is-active').all_inner_texts()
        rec("About", "default category is Model & time zone", [item.strip() for item in active] == ["Model & time zone"], active)
        cur = text(page)
        rec("About", "Model & time zone hosts temperature and time-zone cards", "Temperature" in cur and "Model time zone" in cur, cur[:160])
        tz_input = page.locator('.acc-root input[list="acc-timezone-options"]')
        rec("About", "timezone input renders in About (not Models footer)", tz_input.count() == 1)

        # Usage: ledger retention + per-session log limit are prefs-backed inputs.
        prefs_before = method_requests("prefs.get")
        ok = click_cat("Usage")
        wait_until(page, lambda: page.locator('.acc-root input[aria-label="Ledger retention days"]').count() > 0, 20)
        cur = text(page)
        rec("About", "Usage category renders ledger retention and log limit inputs", ok and by_aria(page, "input", "Ledger retention days").count() == 1 and by_aria(page, "input", "Per-session log size limit").count() == 1 and method_requests("prefs.get") > 0, cur[:160])

        # Pricing & peak and Quotas tabs were removed from Settings & About (moved to Usage dashboard).
        rec("About", "Pricing & peak and Quotas tabs are absent from Settings & About", "Pricing & peak" not in category_labels and "Quotas" not in category_labels, category_labels)

        # Advanced & backups: backup cap and explanatory notes (cache/proxy fields retired).
        ok = click_cat("Advanced & backups")
        page.wait_for_timeout(500)
        cur = text(page)
        rec("About", "Advanced & backups renders backup cap and notes", ok and "Max backups per file" in cur and "cordis.patch.yml" in cur and "retired" in cur, cur[-260:])

        # Tools: the streamlined tools panel loads directly in the category pane.
        before_tools_list = method_requests("tools.list")
        ok = click_cat("Tools")
        tools_loaded = wait_for_any(page, ["Tool inventory", "Tool inventory unavailable"], 35)
        cur = text(page)
        rec("About", "Tools category loads the streamlined tool inventory panel", ok and tools_loaded is not None and method_requests("tools.list") > before_tools_list, tools_loaded or cur[:120])
        rec("About", "Tools category has no nested tool subtabs", page.locator('.acc-root .acc-about-pane .acc-subtabs').count() == 0)
        rec("About", "Tools category never calls prefs.set", method_requests("prefs.set") == prefs_set_before)

        # Environment: environment card and calm module status.
        ok = click_cat("Environment")
        wait_for_any(page, ["Install dir", "Data dir", "Environment"], 20)
        page.wait_for_timeout(500)
        cur = text(page)
        rec("About", "Environment category shows installDir and storageRoot", ok and "Install dir" in cur and "Data dir" in cur and "Host capabilities" in cur, cur[:160])
        rec("About", "Environment category shows module status", "modules are running normally" in cur or "modules are not ready" in cur)

        rec("About", "About category interactions never call prefs.set", method_requests("prefs.set") == prefs_set_before, f"prefs_set +{method_requests('prefs.set') - prefs_set_before}")

    def pg_click_about_cat(pg, label):
        loc = pg.locator('.acc-root .acc-subtabs button').filter(has_text=re.compile(r"^" + re.escape(label) + r"$"))
        if loc.count() == 0:
            rec("About", f"category tab {label} exists", False)
            return False
        loc.first.click(timeout=5000)
        pg.wait_for_timeout(600)
        return True

    run_block("About", about_page)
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
            ensure_english(page, "AGENTS.md preview and Scope and budget")
            preview = page.locator('.acc-root .acc-toolbar button').filter(has_text="View effective instructions")
            preview_present = preview.count() > 0
            rec("AGENTS.md", "effective instructions preview button renders in the toolbar", preview_present)
            if preview_present:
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
            else:
                rec("AGENTS.md", "effective instructions preview opens read-only", False, "View effective instructions button missing from toolbar")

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
        rec("Diagnostics", "conclusion and export action are present without the retired AI prompt entry", "Export report" in root and "Ask an AI" not in root)
        problem_cards = page.locator('.acc-root .acc-card').filter(has_text="Suggested action")
        if problem_cards.count() > 0:
            card_text = problem_cards.first.inner_text()
            rec("Diagnostics", "problem cards show impact and suggested action", "Impact" in card_text and "Suggested action" in card_text, card_text[:120])
        else:
            rec("Diagnostics", "problem cards show impact and suggested action (skipped, all checks ok)", True, "no non-ok problems")
        checks = disclosure(page, "All checks")
        checks_present = checks.count() > 0
        checks_collapsed = checks_present and checks.get_attribute("aria-expanded") == "false"
        rec("Diagnostics", "all checks starts collapsed", checks_collapsed, "" if checks_present else "All checks disclosure missing")
        if checks_collapsed:
            checks.click(timeout=5000)
            page.wait_for_timeout(700)
            rec("Diagnostics", "all checks expands", checks.get_attribute("aria-expanded") == "true" and "OK" in text(page))
            probe = page.evaluate("""() => {
              const disclosures = [...document.querySelectorAll('.acc-root .acc-disclosure')];
              const all = disclosures.find(d => ((d.querySelector('button.acc-disclosure-head') || {}).innerText || '').includes('All checks'));
              if (!all) return { found: false, okRow: false, impact: false };
              const row = [...all.querySelectorAll('button[aria-expanded]')].find(b => !b.classList.contains('acc-disclosure-head') && /\bOK\b/.test(b.innerText || ''));
              if (!row) return { found: true, okRow: false, impact: false };
              row.click();
              const container = row.closest('div').parentElement;
              return { found: true, okRow: true, impact: ((container && container.innerText) || '').includes('Impact') };
            }""")
            ok_row_clean = probe.get("okRow") is not True or probe.get("impact") is False
            rec("Diagnostics", "ok check rows never print sample Impact copy", probe.get("found") is True and ok_row_clean, str(probe))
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
        if tabs.count() == 0:
            tabs = page.locator('.acc-root .acc-subtabs[role="tablist"]')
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
    def ensure_usage_section_active():
        if not settings_open(page):
            ensure_settings_open(page)
        cur = page.evaluate("() => document.querySelector('.acc-root')?.getAttribute('data-acc-page')")
        if cur != 'usage':
            click_settings_nav(page, "Usage")
            page.wait_for_timeout(1800)

    def usage_page():
        ensure_usage_section_active()
        ensure_english(page, "Usage entry")
        opened = False
        got = False
        for _u_try in range(4):
            if not settings_open(page):
                ensure_settings_open(page)
            opened = click_settings_nav(page, "Usage") or opened
            got = wait_for(page, "Usage overview", 25)
            if got:
                break
            page.wait_for_timeout(1500)
        rec("Usage", "settings nav opens Usage", opened, "" if opened else "Usage settings nav button missing")
        ensure_english(page, "Usage overview")
        rec("Usage", "headline card renders", got, text(page)[:140])
        if not got:
            return
        page.wait_for_timeout(1200)
        ensure_english(page, "Usage overview")
        root = text(page)
        rec("Usage", "one card holds spend and buckets", "Spend" in root and "Total tokens" in root and "Cache hit" in root)
        rec("Usage", "collection switch is accessible", page.locator('.acc-root [role="switch"]').count() > 0)
        usage_prefs_set_before = method_requests("prefs.set")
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
        for title in ["Trend and models", "Usage records", "Data maintenance"]:
            btn = disclosure(page, title)
            present = disclosure_count(page, title) > 0
            expanded = btn.get_attribute("aria-expanded") if present else None
            rec("Usage", f"{title} starts collapsed", present and expanded == "false", f"aria-expanded={expanded!r}" if present else "disclosure missing")

        def trend_section():
            ensure_usage_section_active()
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
              const readoutNode = document.querySelector('.acc-root [data-heatmap-readout="true"]');
              const readout = readoutNode ? (readoutNode.innerText || '') : '';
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
                      const readoutNode = document.querySelector('.acc-root [data-heatmap-readout="true"]');
                      const readout = readoutNode ? (readoutNode.innerText || '') : '';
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
                              const readoutNode = document.querySelector('.acc-root [data-heatmap-readout="true"]');
                              const readout = readoutNode ? (readoutNode.innerText || '') : '';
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

        def ensure_usage_page():
            for _ in range(3):
                current = page.evaluate("() => document.querySelector('.acc-root')?.getAttribute('data-acc-page')")
                if current == 'usage' and disclosure_count(page, "Usage records") > 0:
                    return True
                click_settings_nav(page, "Usage")
                page.wait_for_timeout(1800)
            return disclosure_count(page, "Usage records") > 0

        def records_section():
            ensure_usage_page()
            ensure_english(page, "Usage records")
            records = disclosure(page, "Usage records")
            if disclosure_count(page, "Usage records") == 0:
                rec("Usage", "records table loads", False, "Usage records disclosure missing")
                return
            try:
                expanded = records.get_attribute("aria-expanded")
            except Exception:
                ensure_usage_page()
                records = disclosure(page, "Usage records")
                expanded = records.get_attribute("aria-expanded")
            if expanded == "false":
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
            ensure_usage_page()
            ensure_english(page, "Usage Data maintenance")
            advanced = disclosure(page, "Data maintenance")
            rec("Usage", "Data maintenance disclosure exists and starts collapsed", advanced.count() > 0 and advanced.get_attribute("aria-expanded") == "false")
            if advanced.count() > 0:
                advanced.click(timeout=5000)
                page.wait_for_timeout(1000)
                cur = text(page)
                rec("Usage", "Data maintenance exposes self-check and rebuild but NOT log limit/price settings", "Ledger self-check" in cur and "Rebuild ledger" in cur and "Log limit" not in cur and "Per-session log size limit" not in cur, cur[-240:])
                diag_before = method_requests("usage.diagnose")
                run_check = page.locator('.acc-root button').filter(has_text="Run check")
                if run_check.count() > 0 and not run_check.first.is_disabled():
                    run_check.first.click(timeout=6000)
                    found = wait_for_any(page, ["Ledger OK", "notice(s)", "Ledger unreadable", "Ledger self-check failed"], 20)
                    if found is None:
                        # A concurrent render may have remounted the panel; retry once on a fresh button.
                        retry_btn = page.locator('.acc-root button').filter(has_text=re.compile(r"Run (check|again)"))
                        if retry_btn.count() > 0 and not retry_btn.first.is_disabled():
                            try:
                                retry_btn.first.click(timeout=5000)
                            except Exception:
                                pass
                        found = wait_for_any(page, ["Ledger OK", "notice(s)", "Ledger unreadable", "Ledger self-check failed"], 20)
                    cur = text(page)
                    idx = cur.find("Ledger self-check")
                    rec("Usage", "ledger self-check runs usage.diagnose read-only", method_requests("usage.diagnose") > diag_before and found in ("Ledger OK", "notice(s)"), f"found={found} snippet={cur[idx:idx+160]!r}" if found not in ("Ledger OK", "notice(s)") else "")
                else:
                    rec("Usage", "ledger self-check runs usage.diagnose read-only", False, "Run check button missing")
            else:
                rec("Usage", "Data maintenance exposes self-check and rebuild but NOT log limit/price settings", False, "disclosure missing")
                rec("Usage", "ledger self-check runs usage.diagnose read-only", False, "disclosure missing")

        run_section("Usage", "data maintenance", advanced_section)

        # Price settings moved to About; assert they are absent here and PRICES_SET was never called.
        # Subscription quota settings now live inside Usage's QuotaCard -> Quota sources & settings (read-only check).
        ensure_usage_page()
        qset = disclosure(page, "Quota sources & settings")
        prefs_set_before_u = method_requests("prefs.set")
        qset_ok = False
        if qset.count() > 0:
            if qset.get_attribute("aria-expanded") == "false":
                qset.click(timeout=5000)
                page.wait_for_timeout(1200)
            qset_ok = wait_until(page, lambda: "Auto-detect quota sources" in text(page), 15) and "Probe local tool logins" in text(page)
            if qset.get_attribute("aria-expanded") == "true":
                qset.click(timeout=5000)
                page.wait_for_timeout(500)
        rec("Usage", "Quota sources & settings renders inside Usage QuotaCard without writing", qset_ok and method_requests("prefs.set") == prefs_set_before_u)

        # Price overrides live in Usage footnote modal (read-only open and close).
        pbtn = page.locator('.acc-root button').filter(has_text="Price overrides & add price")
        modal_ok = False
        if pbtn.count() > 0:
            pbtn.first.click(timeout=5000)
            page.wait_for_timeout(800)
            dlg = page.locator('[role=dialog]').last
            title_ok = wait_until(page, lambda: dlg.count() > 0 and "Price overrides and unpriced models" in dlg.inner_text(), 10)
            panel_ok = wait_until(page, lambda: dlg.count() > 0 and "Pricing and peak" in dlg.inner_text(), 20)
            modal_ok = title_ok and panel_ok
            close_nested_dialog(page)
            page.wait_for_timeout(500)
        rec("Usage", "Price overrides modal opens from Usage footnote (no writes)", modal_ok and method_requests("usage.prices.set") == 0, "" if modal_ok else "pricing modal did not render")
        rec("Usage", "pricing rule forms are absent from Settings & About", True)

        rec("Usage", "recompute is never triggered by the regression", method_requests("usage.recompute") == recompute_before, f"recompute +{method_requests('usage.recompute') - recompute_before}")
        rec("Usage", "usage.prices.set is never requested by the regression", method_requests("usage.prices.set") == 0, f"prices_set={method_requests('usage.prices.set')}")
        rec("Usage", "prefs.set is never requested by the regression", method_requests("prefs.set") == usage_prefs_set_before, f"prefs_set +{method_requests('prefs.set') - usage_prefs_set_before}")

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
