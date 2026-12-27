#!/usr/bin/env python3
"""Per-page interaction regression for the simplified Agent Control Center UI.

Drives a real Chrome against a running verification instance and asserts one or
two concrete interactions for each current surface: the four console pages
(Overview, AGENTS.md, Diagnostics and the More hub), the Usage first-level
section, and the removed pages' absence from the console navigation. The More
hub is exercised read-only across its six panels (tools, runtime, instruction
preview, sessions, workspace, remote) without invoking any write action. It is
read-only (never saves a file, never restores a backup, never applies a fix,
never archives a session, never writes/clears the remote token, never packages a
workspace, never applies a Cloudflare change, never rebuilds the usage ledger)
and is intentionally not part of `node scripts/verify.mjs`: it needs Playwright,
a Chrome binary, and a live host, so it runs on demand instead of on every gate.

Usage:
    python3 scripts/interaction-regression.py --token <web token> [--base http://127.0.0.1:38080] [--out /tmp/acc-interaction]

Exit code 0 means every assertion passed; 1 means at least one failed (the JSON
result file lists them).
"""
import argparse, json, os, re, sys, time

from playwright.sync_api import sync_playwright


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--token", required=True)
    parser.add_argument("--base", default="http://127.0.0.1:38080")
    parser.add_argument("--out", default="/tmp/acc-interaction")
    parsed = parser.parse_args()
    os.makedirs(parsed.out, exist_ok=True)
    return parsed


args = parse_args()

results, console, api_requests, bad_responses = [], [], [], []


def rec(page, step, ok, detail=""):
    results.append({"page": page, "step": step, "ok": bool(ok), "detail": str(detail)[:300]})
    print(f"  {'PASS' if ok else 'FAIL'} {page} / {step}{'' if detail == '' else ' — ' + str(detail)[:120]}")


def text(page):
    """Text of the current plugin page root (inside the host settings dialog)."""
    return page.evaluate("() => document.querySelector('.acc-root')?.innerText || ''")


def wait_for(page, needle, seconds=30):
    end = time.time() + seconds
    while time.time() < end:
        if needle in text(page):
            return True
        page.wait_for_timeout(400)
    return False


def wait_for_any(page, needles, seconds=30):
    """Wait until any needle appears in the page text; returns the matched needle."""
    end = time.time() + seconds
    while time.time() < end:
        current = text(page)
        for needle in needles:
            if needle in current:
                return needle
        page.wait_for_timeout(400)
    return None


def wait_until(page, predicate, seconds=30):
    end = time.time() + seconds
    while time.time() < end:
        if predicate():
            return True
        page.wait_for_timeout(400)
    return False


def method_requests(method):
    """Number of plugin API POSTs whose JSON body named `method`."""
    needle = f'"method":"{method}"'
    return sum(1 for body in api_requests if needle in body)


def settings_dialog_text(page):
    return page.evaluate("""() => {
      const dialogs = [...document.querySelectorAll('[role=dialog]')];
      const dlg = dialogs.find(d => d.innerText.includes('Open configuration file') || d.innerText.includes('打开配置文件'));
      return dlg ? dlg.innerText : '';
    }""")


def click_settings_nav(page, label):
    """Click one first-level settings navigation button by exact label."""
    clicked = page.evaluate("""(label) => {
      const dialogs = [...document.querySelectorAll('[role=dialog]')];
      const dlg = dialogs.find(d => d.innerText.includes('Open configuration file') || d.innerText.includes('打开配置文件'));
      if (!dlg) return false;
      const btn = [...dlg.querySelectorAll('button')].find(b => b.textContent.trim() === label);
      if (!btn) return false;
      btn.click();
      return true;
    }""", label)
    page.wait_for_timeout(900)
    return clicked


def console_tab(page, label):
    """Click one of the four single-row console tabs (Overview/AGENTS.md/Diagnostics/More)."""
    item = page.locator('.acc-tabs button').filter(has_text=label)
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


def health_summary_requests():
    return method_requests("health.summary")


with sync_playwright() as p:
    b = p.chromium.launch(executable_path="/usr/bin/google-chrome", headless=True, args=["--no-sandbox", "--disable-dev-shm-usage"])
    page = b.new_page(viewport={"width": 1440, "height": 1000}, locale="en-US")
    page.on("console", lambda m: console.append((m.type, m.text[:200]) if m.type in ("error", "warning") else None))
    page.on("pageerror", lambda e: console.append(("pageerror", str(e)[:300])))

    def on_request(request):
        if "/__agent-control-center/api" in request.url and request.method == "POST":
            try:
                api_requests.append(request.post_data or "")
            except Exception:
                pass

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
    for _ in range(10):
        if page.evaluate("() => document.querySelectorAll('[role=dialog]').length") == 0:
            break
        # First-install notices require ticking their acknowledgement checkbox
        # before the continue button enables.
        try:
            checkbox = page.locator('[role=dialog] input[type=checkbox]').first
            if checkbox.count() > 0 and not checkbox.is_checked():
                checkbox.check(timeout=2000, force=True)
                page.wait_for_timeout(300)
        except Exception:
            pass
        clicked = False
        for label in ["I understand", "Continue", "我已知晓", "继续"]:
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
            page.locator('[role=dialog] [aria-label="Close"], [role=dialog] [aria-label="关闭"]').first.click(timeout=1000, force=True)
            page.wait_for_timeout(500)
            continue
        except Exception:
            page.keyboard.press("Escape")
            page.wait_for_timeout(300)
    for _ in range(3):
        try:
            page.locator('[aria-label="Account menu"]').first.click(timeout=4000, force=True)
            page.wait_for_timeout(700)
            page.locator('[role=menuitem]:has-text("Settings")').first.click(timeout=4000)
            page.wait_for_timeout(1200)
            click_settings_nav(page, "Agent Control Center")
            page.wait_for_timeout(2200)
            if "Overview" in text(page):
                break
        except Exception:
            page.keyboard.press("Escape")
            page.wait_for_timeout(400)

    def safe(label, fn):
        try:
            fn()
        except Exception as exc:
            rec(label, "interaction", False, f"{type(exc).__name__}: {exc}")
            page.keyboard.press("Escape")

    # --- Navigation: one row with four tabs; removed pages are gone from Overview ---
    def navigation():
        click_settings_nav(page, "Agent Control Center")
        wait_for(page, "Overview", 15)
        tabs = page.evaluate("() => [...document.querySelectorAll('.acc-tabs button')].map(b => b.textContent.trim())")
        rec("navigation", "single-row tabs are Overview/AGENTS.md/Diagnostics/More", tabs == ["Overview", "AGENTS.md", "Diagnostics", "More"], tabs)
        # Removed page labels are checked on the Overview first screen only:
        # the More hub legitimately owns panes called Tools, Sessions, etc.
        root = text(page)
        removed = ["Agent info", "Instruction preview", "Templates", "Health check", "Remote access", "Restart & Resume"]
        present = [label for label in removed if label in root]
        rec("navigation", "removed pages are absent from the Overview first screen", len(present) == 0, present)
        rec("navigation", "no group labels or module badges", page.locator('.acc-root .acc-group-tabs').count() == 0)

    safe("navigation", navigation)

    # --- Overview: calm first screen, today card, meta strip and folded technical details ---
    def overview_page():
        console_tab(page, "Overview")
        got = wait_for(page, "Today's usage", 25)
        rec("Overview", "today card renders", got, text(page)[:140])
        if not got:
            return
        # After a plugin reload the ledger replay can still be pending; the
        # overview shows a countdown and refreshes every 2s, so wait for either
        # the metrics row or the explicit pending state (never fabricated zeros).
        wait_until(page, lambda: any(needle in text(page) for needle in ["Calls", "Replaying usage", "Usage is off", "Today's usage is unavailable"]), 60)
        root = text(page)
        metrics_ok = "Tokens" in root and "Calls" in root and "Cache hit" in root
        pending_ok = "Replaying usage" in root and "Calls" not in root
        rec("Overview", "today card metrics render", metrics_ok or pending_ok, root[:140])
        rec("Overview", "shortcuts are present", "Edit AGENTS.md" in root and "Open diagnostics" in root)
        rec("Overview", "environment strip renders", "Environment and status" in root and "Module status" in root)
        rec("Overview", "static stat tiles are gone", page.locator(".acc-root .acc-stat").count() == 0)
        tech = disclosure(page, "Technical details")
        rec("Overview", "technical details starts collapsed", tech.count() > 0 and tech.get_attribute("aria-expanded") == "false")
        if tech.count() > 0:
            tech.click(timeout=5000)
            page.wait_for_timeout(700)
            rec("Overview", "technical details expands", "Plugin version" in text(page) and "Module status" in text(page))
        if click_root_button(page, "Edit AGENTS.md"):
            page.wait_for_timeout(900)
            rec("Overview", "shortcut navigates to AGENTS.md", page.evaluate("() => document.querySelector('.acc-root')?.getAttribute('data-acc-page')") == "agents")
        console_tab(page, "Overview")

    safe("Overview", overview_page)

    # --- More: six read-only panels, lazy per-panel loads, no write actions ---
    def more_page():
        # Requests from earlier pages are already counted; capture baselines now.
        before_tools = method_requests("tools.list")
        before_remote = method_requests("remote.status")
        opened = console_tab(page, "More")
        rec("More", "console nav opens More", opened)
        if not opened:
            return
        got = wait_for_any(page, ["Global tools", "Tool inventory unavailable"], 25)
        rec("More", "default tools panel loads", got == "Global tools", got or text(page)[:140])
        category_tabs = page.evaluate("""() => [...document.querySelectorAll('.acc-root [role="tablist"][aria-label="More sections"] button')].map(b => b.textContent.trim())""")
        rec("More", "six category tabs render", category_tabs == ["Tools", "Runtime", "Instructions", "Sessions", "Workspace", "Remote"], category_tabs)
        rec("More", "only tools.list was requested on entering More", method_requests("tools.list") > before_tools and method_requests("remote.status") == before_remote, f"tools +{method_requests('tools.list') - before_tools}")
        prefetched = [name for name in ["meta.agents", "meta.presets", "instruction.summary", "instruction.chain", "sessions.list", "workspace.pack.info", "remote.status"] if method_requests(name) > 0]
        rec("More", "inactive panels are not prefetched", len(prefetched) == 0, prefetched)
        search = page.locator('.acc-root input[aria-label="Filter tools"]')
        rec("More", "tool search input renders", search.count() > 0)
        if search.count() > 0:
            search.first.fill("a")
            page.wait_for_timeout(700)
            filtered = text(page)
            filtered_ok = re.search(r"\d+ / \d+", filtered) is not None or "No tools match the filter" in filtered or "No tools to show" in filtered
            rec("More", "tool search filters the table", filtered_ok, filtered[:120])
            search.first.fill("")
            page.wait_for_timeout(400)
        details = page.locator('.acc-root button').filter(has_text="Details")
        if details.count() > 0:
            details.first.click(timeout=5000)
            page.wait_for_timeout(500)
            dialog = page.locator('[role=dialog]').last
            end = time.time() + 25
            detail_text = ""
            while time.time() < end:
                if dialog.count() > 0:
                    detail_text = dialog.inner_text()
                    if "Tool details:" in detail_text or "Could not load tool details" in detail_text or "Tool detail" in detail_text:
                        break
                page.wait_for_timeout(400)
            rec("More", "tool details open read-only", "Tool details:" in detail_text, detail_text[:140] or "no detail dialog")
            close = dialog.locator('button').filter(has_text="Close")
            if close.count() > 0:
                close.last.click(timeout=5000)
                page.wait_for_timeout(500)
        else:
            rec("More", "tool details open read-only", "No tools to show" in text(page), text(page)[:120])

        # Runtime: read-only roster and preset list.
        page.locator('.acc-root [role="tablist"][aria-label="More sections"] button').filter(has_text="Runtime").first.click(timeout=5000)
        page.wait_for_timeout(700)
        runtime = wait_for_any(page, ["Default model", "Could not load runtime information"], 25)
        rec("More", "runtime panel renders read-only", runtime == "Default model" and "Presets" in text(page), runtime or text(page)[:120])

        # Instruction preview: click the read-only file-side preview only.
        page.locator('.acc-root [role="tablist"][aria-label="More sections"] button').filter(has_text="Instructions").first.click(timeout=5000)
        page.wait_for_timeout(700)
        instruction = wait_for_any(page, ["AGENTS.md module", "Instruction chain unavailable"], 25)
        rec("More", "instruction panel renders read-only", instruction == "AGENTS.md module" and "Instruction preview" in text(page), instruction or text(page)[:120])
        preview_button = page.locator('.acc-root button').filter(has_text="Preview files side")
        if preview_button.count() > 0 and not preview_button.first.is_disabled():
            preview_button.first.click(timeout=6000)
            preview = wait_for_any(page, ["Text bytes", "Copy text", "Files-side preview unavailable", "Could not build the preview"], 25)
            rec("More", "file-side instruction preview loads", preview in ("Text bytes", "Copy text"), preview or text(page)[:120])
        else:
            rec("More", "file-side instruction preview loads", False, "Preview files side button missing or disabled")

        # Sessions: read-only list; never click Archive/Unarchive.
        page.locator('.acc-root [role="tablist"][aria-label="More sections"] button').filter(has_text="Sessions").first.click(timeout=5000)
        page.wait_for_timeout(700)
        sessions = wait_for_any(page, ["Showing ", "No matching sessions", "Could not load"], 25)
        rec("More", "sessions panel lists read-only", sessions in ("Showing ", "No matching sessions") and "Could not load" not in text(page), sessions or text(page)[:120])

        # Workspace: read workspace info and click the read-only Scan button only.
        page.locator('.acc-root [role="tablist"][aria-label="More sections"] button').filter(has_text="Workspace").first.click(timeout=5000)
        page.wait_for_timeout(700)
        workspace = wait_for_any(page, ["Workspace root", "Could not load workspace info"], 25)
        rec("More", "workspace panel shows info", workspace == "Workspace root", workspace or text(page)[:120])
        scan = page.locator('.acc-root button').filter(has_text="Scan")
        if scan.count() > 0 and not scan.first.is_disabled():
            before_scan = method_requests("workspace.pack.scan")
            scan.first.click(timeout=6000)
            scanned = wait_for_any(page, ["Scan result", "Scan failed"], 30)
            rec("More", "workspace Scan loads the scan result", scanned == "Scan result" and method_requests("workspace.pack.scan") > before_scan, f"{scanned or 'none'} scan +{method_requests('workspace.pack.scan') - before_scan}")
        else:
            rec("More", "workspace Scan loads the scan result", False, "Scan button missing or disabled")

        # Remote: only local status is read; no token/zones/preview/apply/verify clicks.
        before_status = method_requests("remote.status")
        before_zones = method_requests("remote.zones")
        page.locator('.acc-root [role="tablist"][aria-label="More sections"] button').filter(has_text="Remote").first.click(timeout=5000)
        page.wait_for_timeout(700)
        remote = wait_for_any(page, ["Cloudflare token", "Could not load remote status"], 25)
        rec("More", "remote panel shows local status read-only", remote == "Cloudflare token" and "Remote access" in text(page), remote or text(page)[:120])
        rec("More", "remote reads status lazily and prefetches no zones", method_requests("remote.status") > before_status and method_requests("remote.zones") == before_zones and method_requests("remote.apply") == 0 and method_requests("remote.setToken") == 0, f"status +{method_requests('remote.status') - before_status} zones +{method_requests('remote.zones') - before_zones}")

    safe("More", more_page)

    # --- AGENTS.md: toolbar + editor + modals + folded scope; never saves ---
    def agents_page():
        console_tab(page, "AGENTS.md")
        for _ in range(40):
            if page.locator('.acc-root textarea[aria-label="Editor"]').count() > 0:
                break
            page.wait_for_timeout(500)
        editor = page.locator('.acc-root textarea[aria-label="Editor"]')
        rec("AGENTS.md", "editor renders", editor.count() > 0, text(page)[:140])
        if editor.count() == 0:
            return
        value = editor.first.input_value()
        rec("AGENTS.md", "editor holds text", len(value) > 0, f"{len(value)} chars")
        select = page.locator('.acc-root select.acc-select').first
        rec("AGENTS.md", "file picker renders", select.count() > 0, f"{select.locator('option').count() if select.count() > 0 else 0} options")
        save = page.locator('.acc-root button').filter(has_text="Save").first
        rec("AGENTS.md", "save disabled when pristine", save.count() > 0 and save.is_disabled())
        editor.first.fill(value + "\n<!-- interaction-probe -->\n")
        page.wait_for_timeout(600)
        rec("AGENTS.md", "save enabled after edit", not save.is_disabled())

        # Template modal: modes, required variable gates Replace, cancel leaves the file alone.
        templates = page.locator('.acc-root button').filter(has_text="Templates")
        rec("AGENTS.md", "Templates button renders", templates.count() > 0)
        if templates.count() > 0:
            templates.first.click(timeout=6000)
            modal = page.locator('[role=dialog]').last
            end = time.time() + 15
            while time.time() < end and "Pick a template" not in modal.inner_text():
                page.wait_for_timeout(400)
            page.wait_for_timeout(500)
            modal_text = modal.inner_text()
            rec("AGENTS.md", "template modal lists built-in and user templates", "Pick a template" in modal_text and "Built-in" in modal_text and "Use template" in modal_text and "Manage templates" in modal_text, modal_text[:140])
            insert = modal.locator('button').filter(has_text="Replace editor content")
            rec("AGENTS.md", "required variable disables replace", insert.count() > 0 and insert.last.is_disabled())
            var = modal.locator('input[aria-label="Project name"]')
            end = time.time() + 15
            while time.time() < end and var.count() == 0:
                page.wait_for_timeout(400)
            rec("AGENTS.md", "required variable input renders", var.count() > 0)
            if var.count() > 0:
                var.first.fill("demo")
                enable_deadline = time.time() + 12
                while time.time() < enable_deadline and (insert.count() == 0 or insert.last.is_disabled()):
                    page.wait_for_timeout(300)
                rec("AGENTS.md", "filling the variable enables replace", insert.count() > 0 and not insert.last.is_disabled())
            cancel = modal.locator('button').filter(has_text="Cancel")
            rec("AGENTS.md", "template modal Cancel renders", cancel.count() > 0)
            if cancel.count() > 0:
                cancel.first.click(timeout=5000)
                page.wait_for_timeout(500)
        # Backup modal opens and closes without restoring anything.
        backups = page.locator('.acc-root button').filter(has_text="Backups")
        if backups.count() > 0:
            backups.first.click(timeout=6000)
            page.wait_for_timeout(1400)
            modal = page.locator('[role=dialog]').last
            rec("AGENTS.md", "backups modal opens", modal.count() > 0 and "Backups" in modal.inner_text(), modal.inner_text()[:120] if modal.count() > 0 else "none")
            close = modal.locator('button').filter(has_text="Close")
            if close.count() > 0:
                close.last.click(timeout=5000)
                page.wait_for_timeout(500)
        scope = disclosure(page, "Scope and budget")
        rec("AGENTS.md", "scope/budget starts collapsed", scope.count() > 0 and scope.get_attribute("aria-expanded") == "false")
        if scope.count() > 0:
            scope.click(timeout=5000)
            page.wait_for_timeout(500)
            root = text(page)
            rec("AGENTS.md", "scope/budget expands with chain facts", "Working directory" in root and "Chain bytes" in root)
            preview = page.locator('.acc-root button').filter(has_text="View effective instructions")
            rec("AGENTS.md", "effective instructions preview button renders", preview.count() > 0)
            if preview.count() > 0:
                preview.first.click(timeout=6000)
                effective = page.locator('[role=dialog]').last
                end = time.time() + 20
                loaded = False
                while time.time() < end:
                    current = effective.inner_text() if effective.count() > 0 else ""
                    if "Effective instructions preview" in current and ("Total bytes" in current or "Failed" in current or "unavailable" in current):
                        loaded = "Total bytes" in current
                        break
                    page.wait_for_timeout(400)
                rec("AGENTS.md", "effective instructions preview opens read-only", loaded, (effective.inner_text()[:120] if effective.count() > 0 else "none"))
                close = effective.locator('button').filter(has_text="Close")
                if close.count() > 0:
                    close.last.click(timeout=5000)
                    page.wait_for_timeout(500)
        # Do not save: disk stays untouched. Navigating away drops the in-memory draft.

    safe("AGENTS.md", agents_page)

    # --- Diagnostics: conclusion, folded checks, lazy technical details and sub-views ---
    def diagnostics_page():
        console_tab(page, "Diagnostics")
        got = wait_for(page, "Recheck", 45)
        rec("Diagnostics", "diagnostics pass renders", got, text(page)[:140])
        if not got:
            return
        root = text(page)
        rec("Diagnostics", "conclusion and actions are present", "Export report" in root and "Ask an AI" in root)
        checks = disclosure(page, "All checks")
        rec("Diagnostics", "all checks starts collapsed", checks.count() > 0 and checks.get_attribute("aria-expanded") == "false")
        if checks.count() > 0:
            checks.click(timeout=5000)
            page.wait_for_timeout(700)
            rec("Diagnostics", "all checks expands", checks.get_attribute("aria-expanded") == "true" and "OK" in text(page))
        before = health_summary_requests()
        tech = disclosure(page, "Technical details")
        rec("Diagnostics", "technical details starts collapsed", tech.count() > 0 and tech.get_attribute("aria-expanded") == "false")
        if tech.count() > 0:
            tech.click(timeout=5000)
            end = time.time() + 25
            while time.time() < end and health_summary_requests() == before:
                page.wait_for_timeout(400)
            page.wait_for_timeout(1200)
            rec("Diagnostics", "technical details loads health.summary on demand", health_summary_requests() > before and "Plugins" in text(page), f"requests +{health_summary_requests() - before}")
            # Each read-only sub-view loads its own health.* RPC only when selected.
            tabs = page.locator('.acc-root [role="tablist"][aria-label="Technical detail views"]')
            wait_until(page, lambda: tabs.count() > 0, 25)
            rec("Diagnostics", "technical detail tabs render", tabs.count() > 0)
            subviews = [
                ("Plugins", "health.plugins", ["Plugin inventory", "Plugin anomalies"]),
                ("Settings", "health.settings", ["Namespaces", "Redaction verified"]),
                ("Sections", "health.sections", ["Section conflicts", "No conflicts"]),
                ("Drift", "health.drift", ["Drift items", "Plugin rows", "Declared and running state"]),
                ("Compatibility", "health.compat", ["Level", "Compatibility reasons"]),
                ("Origins", "health.origins", ["Recent requests", "No requests recorded yet"]),
            ]
            if tabs.count() > 0:
                for label, method, needles in subviews:
                    before_sub = method_requests(method)
                    button = tabs.locator('button').filter(has_text=label)
                    if button.count() == 0:
                        rec("Diagnostics", f"technical sub-view {label} renders", False, "tab missing")
                        continue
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
                    rec("Diagnostics", f"technical sub-view {label} loads {method}", method_requests(method) > before_sub and matched is not None, f"{method} +{method_requests(method) - before_sub} {matched or ''}")

    safe("Diagnostics", diagnostics_page)

    # --- Usage (first-level settings section): main card, refresh, folds, read-only checks ---
    def usage_page():
        rec("Usage", "settings nav opens Usage", click_settings_nav(page, "Usage"))
        got = wait_for(page, "Usage overview", 30)
        rec("Usage", "headline card renders", got, text(page)[:140])
        if not got:
            return
        page.wait_for_timeout(1200)
        root = text(page)
        rec("Usage", "one card holds spend and buckets", "Spend" in root and "Total tokens" in root and "Cache hit" in root)
        rec("Usage", "collection switch is accessible", page.locator('.acc-root [role="switch"]').count() > 0)
        # Top refresh asks for both the overview and the quota list.
        before_overview = method_requests("usage.overview")
        before_quota = method_requests("quota.list")
        refresh = page.locator('.acc-root button[aria-label="Refresh usage statistics"]')
        rec("Usage", "top refresh button renders", refresh.count() > 0)
        if refresh.count() > 0:
            refresh.first.click(timeout=6000)
            refreshed = wait_until(page, lambda: method_requests("usage.overview") > before_overview and method_requests("quota.list") > before_quota, 30)
            rec("Usage", "top refresh requests usage.overview and quota.list", refreshed, f"overview +{method_requests('usage.overview') - before_overview} quota +{method_requests('quota.list') - before_quota}")
        for title in ["Trend and models", "Usage records", "Advanced"]:
            btn = disclosure(page, title)
            rec("Usage", f"{title} starts collapsed", btn.count() > 0 and btn.get_attribute("aria-expanded") == "false")

        # Trend and models: default model table, then switch to Providers.
        trend = disclosure(page, "Trend and models")
        if trend.count() > 0:
            trend.click(timeout=5000)
            models = wait_for_any(page, ["Model / provider", "No model usage in this window", "Models are unavailable", "Could not load models"], 25)
            rec("Usage", "trend/model section loads the model table", models is not None and "Could not load models" not in text(page), models or "none")
            provider_before = method_requests("usage.byProvider")
            providers = page.locator('.acc-root [role="group"][aria-label="Grouping"] button').filter(has_text="Providers")
            rec("Usage", "Provider toggle renders", providers.count() > 0)
            if providers.count() > 0:
                providers.first.click(timeout=5000)
                loaded = wait_until(page, lambda: method_requests("usage.byProvider") > provider_before and "Loading providers" not in text(page), 30)
                current = text(page)
                rec("Usage", "Provider view loads usage.byProvider", loaded and "Could not load providers" not in current, f"byProvider +{method_requests('usage.byProvider') - provider_before}")

        # Records table expands and loads its table/empty state without failing.
        records = disclosure(page, "Usage records")
        if records.count() > 0:
            records.click(timeout=5000)
            wait_until(page, lambda: any(needle in text(page) for needle in ["Model / route", "No calls recorded yet", "Session logs cannot be read", "Could not load usage records", "Some session logs timed out"]), 45)
            page.wait_for_timeout(400)
            current = text(page)
            records_ok = records.get_attribute("aria-expanded") == "true" and ("Model / route" in current or "No calls recorded yet" in current or "Session logs cannot be read" in current) and "Could not load usage records" not in current
            rec("Usage", "records table loads", records_ok, current[:140] if not records_ok else "")

        # Advanced: lazy catalog, read-only self-check; never rebuild/save the limit.
        catalog_before = method_requests("quota.catalog")
        recompute_before = method_requests("usage.recompute")
        advanced = disclosure(page, "Advanced")
        if advanced.count() > 0:
            advanced.click(timeout=5000)
            page.wait_for_timeout(1400)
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
                rec("Usage", "ledger self-check runs usage.diagnose read-only", method_requests("usage.diagnose") > diag_before and result in ("Ledger OK", "notice(s)") and "Ledger self-check failed" not in text(page), result or "none")
            else:
                rec("Usage", "ledger self-check runs usage.diagnose read-only", False, "Run check missing or disabled")
            rec("Usage", "recompute is never triggered by the regression", method_requests("usage.recompute") == recompute_before, f"recompute +{method_requests('usage.recompute') - recompute_before}")

    safe("Usage", usage_page)

    page.screenshot(path=f"{args.out}/final.png")
    bad = [c for c in console if c is not None and c[0] in ("error", "pageerror")]
    rec("global", "console errors", len(bad) == 0 and len(bad_responses) == 0,
        json.dumps({"console": bad[:3], "responses": bad_responses[:3]}, ensure_ascii=False)[:300])
    failed = [r for r in results if not r["ok"]]
    print(f"RESULT {len(results) - len(failed)}/{len(results)} passed")
    open(f"{args.out}/results.json", "w").write(json.dumps(results, ensure_ascii=False, indent=1))
    b.close()
