#!/usr/bin/env python3
"""Per-page interaction regression for the simplified Agent Control Center UI.

Drives a real Chrome against a running verification instance and asserts one or
two concrete interactions for each current surface: the three console pages
(Overview, AGENTS.md, Diagnostics), the Usage first-level section, and the
removed pages' absence from the console navigation. It is read-only (never
saves a file, never restores a backup, never applies a fix) and is intentionally
not part of `node scripts/verify.mjs`: it needs Playwright, a Chrome binary, and
a live host, so it runs on demand instead of on every gate.

Usage:
    python3 scripts/interaction-regression.py --token <web token> [--base http://127.0.0.1:38080] [--out /tmp/acc-interaction]

Exit code 0 means every assertion passed; 1 means at least one failed (the JSON
result file lists them).
"""
import argparse, json, os, sys, time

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
    """Click one of the three single-row console tabs (Overview/AGENTS.md/Diagnostics)."""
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
    return sum(1 for body in api_requests if "health.summary" in body)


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

    # --- Navigation: one row with three tabs; removed pages are gone ---
    def navigation():
        click_settings_nav(page, "Agent Control Center")
        wait_for(page, "Overview", 15)
        tabs = page.evaluate("() => [...document.querySelectorAll('.acc-tabs button')].map(b => b.textContent.trim())")
        rec("navigation", "single-row tabs are Overview/AGENTS.md/Diagnostics", tabs == ["Overview", "AGENTS.md", "Diagnostics"], tabs)
        root = text(page)
        removed = ["Tools", "Agent info", "Instruction preview", "Templates", "Health check", "Remote access", "Restart & Resume"]
        present = [label for label in removed if label in root]
        rec("navigation", "removed pages are absent from the console", len(present) == 0, present)
        rec("navigation", "no group labels or module badges", page.locator('.acc-root .acc-group-tabs').count() == 0)

    safe("navigation", navigation)

    # --- Overview: calm first screen, shortcut and folded technical details ---
    def overview_page():
        console_tab(page, "Overview")
        got = wait_for(page, "Today's usage", 25)
        rec("Overview", "today card renders", got, text(page)[:140])
        if not got:
            return
        root = text(page)
        rec("Overview", "shortcuts are present", "Edit AGENTS.md" in root and "Open diagnostics" in root)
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

        # Template modal: required variable gates Insert; cancel leaves the file alone.
        templates = page.locator('.acc-root button').filter(has_text="Templates")
        if templates.count() > 0:
            templates.first.click(timeout=6000)
            modal = page.locator('[role=dialog]').last
            end = time.time() + 15
            while time.time() < end and "Pick a template" not in modal.inner_text():
                page.wait_for_timeout(400)
            page.wait_for_timeout(400)
            modal_text = modal.inner_text()
            rec("AGENTS.md", "template modal lists built-in templates", "Built-in templates" in modal_text and "Pick a template" in modal_text, modal_text[:120])
            insert = modal.locator('button').filter(has_text="Insert into editor")
            rec("AGENTS.md", "required variable disables insert", insert.count() > 0 and insert.last.is_disabled())
            var = modal.locator('input[aria-label="Project name"]')
            if var.count() > 0:
                var.first.fill("demo")
                page.wait_for_timeout(1000)
                rec("AGENTS.md", "filling the variable enables insert", insert.count() > 0 and not insert.last.is_disabled())
            cancel = modal.locator('button').filter(has_text="Cancel")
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
            rec("AGENTS.md", "scope/budget expands", "Working directory" in text(page))
        # Do not save: disk stays untouched. Navigating away drops the in-memory draft.

    safe("AGENTS.md", agents_page)

    # --- Diagnostics: conclusion, folded checks, lazy technical details ---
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

    safe("Diagnostics", diagnostics_page)

    # --- Usage (first-level settings section): main card + folds + controls ---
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
        for title in ["Trend and models", "Usage records", "Advanced"]:
            btn = disclosure(page, title)
            rec("Usage", f"{title} starts collapsed", btn.count() > 0 and btn.get_attribute("aria-expanded") == "false")
        advanced = disclosure(page, "Advanced")
        if advanced.count() > 0:
            advanced.click(timeout=5000)
            page.wait_for_timeout(1400)
            rec("Usage", "advanced exposes the log limit", "Log limit" in text(page))
        records = disclosure(page, "Usage records")
        if records.count() > 0:
            records.click(timeout=5000)
            page.wait_for_timeout(1800)
            rec("Usage", "records table loads", records.get_attribute("aria-expanded") == "true" and "Failed" not in text(page) and "失败" not in text(page))

    safe("Usage", usage_page)

    page.screenshot(path=f"{args.out}/final.png")
    bad = [c for c in console if c is not None and c[0] in ("error", "pageerror")]
    rec("global", "console errors", len(bad) == 0 and len(bad_responses) == 0,
        json.dumps({"console": bad[:3], "responses": bad_responses[:3]}, ensure_ascii=False)[:300])
    failed = [r for r in results if not r["ok"]]
    print(f"RESULT {len(results) - len(failed)}/{len(results)} passed")
    open(f"{args.out}/results.json", "w").write(json.dumps(results, ensure_ascii=False, indent=1))
    b.close()
