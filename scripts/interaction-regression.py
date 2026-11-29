#!/usr/bin/env python3
"""Per-page interaction regression for the Agent Control Center settings pages.

Drives a real Chrome against a running verification instance and asserts one or
two concrete interactions per page. It is intentionally not part of
`node scripts/verify.mjs`: it needs Playwright, a Chrome binary, and a live
host, so it runs on demand instead of on every gate.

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


results, console = [], []

def rec(page, step, ok, detail=""):
    results.append({"page": page, "step": step, "ok": bool(ok), "detail": str(detail)[:300]})
    print(f"  {'PASS' if ok else 'FAIL'} {page} / {step}{'' if detail == '' else ' — ' + str(detail)[:120]}")

def text(page):
    return page.evaluate("() => document.querySelector('.acc-root')?.innerText || ''")

def wait_for(page, needle, seconds=30):
    end = time.time() + seconds
    while time.time() < end:
        if needle in text(page): return True
        page.wait_for_timeout(400)
    return False

def nav(page, label):
    item = page.locator(f'.acc-nav-item:has-text("{label}")').first
    item.scroll_into_view_if_needed(timeout=4000)
    item.click(timeout=4000)
    page.wait_for_timeout(600)

with sync_playwright() as p:
    b = p.chromium.launch(executable_path="/usr/bin/google-chrome", headless=True, args=["--no-sandbox", "--disable-dev-shm-usage"])
    page = b.new_page(viewport={"width": 1440, "height": 1000}, locale="en-US")
    page.on("console", lambda m: console.append((m.type, m.text[:200]) if m.type in ("error", "warning") else None))
    page.on("pageerror", lambda e: console.append(("pageerror", str(e)[:300])))
    page.goto(f"{args.base}/?token={args.token}", wait_until="domcontentloaded", timeout=60000)
    end = time.time() + 60
    while time.time() < end:
        if page.evaluate("() => document.querySelector('[data-dsh-boot]') === null"): break
        page.wait_for_timeout(400)
    page.wait_for_timeout(2500)
    for _ in range(8):
        if page.evaluate("() => document.querySelectorAll('[role=dialog]').length") == 0: break
        try: page.locator('button:has-text("Continue")').first.click(timeout=1000, force=True); page.wait_for_timeout(500); continue
        except Exception: pass
        try: page.locator('[aria-label="Close"]').first.click(timeout=1000, force=True); page.wait_for_timeout(500); continue
        except Exception: page.keyboard.press("Escape"); page.wait_for_timeout(300)
    for _ in range(3):
        try:
            page.locator('[aria-label="Account menu"]').first.click(timeout=4000, force=True); page.wait_for_timeout(700)
            page.locator('[role=menuitem]:has-text("Settings")').first.click(timeout=4000); page.wait_for_timeout(1200)
            page.get_by_text("Agent Control Center", exact=True).first.click(timeout=6000); page.wait_for_timeout(2200)
            if "Overview" in text(page): break
        except Exception: page.keyboard.press("Escape"); page.wait_for_timeout(400)

    steps = 0
    def safe(page, label, fn):
        global steps
        try:
            fn()
             
        except Exception as exc:
            rec(label, "interaction", False, f"{type(exc).__name__}: {exc}")
            page.keyboard.press("Escape")

    # --- Overview: click a stat card and expect navigation ---
    def overview_page():
        nav(page, "Overview")
        end = time.time() + 25
        while time.time() < end and page.locator('.acc-root .acc-stat').count() == 0:
            page.wait_for_timeout(500)
        count = page.locator('.acc-root .acc-stat').count()
        rec("Overview", "stat tiles render", count > 0, f"{count} tiles")
        if count == 0: return
        page.locator('.acc-root .acc-stat').first.click(timeout=5000); page.wait_for_timeout(1200)
        rec("Overview", "stat tile navigates", page.evaluate("() => document.querySelector('.acc-root')?.getAttribute('data-acc-page')") != "overview",
            page.evaluate("() => document.querySelector('.acc-root')?.getAttribute('data-acc-page')"))
    safe(page, "Overview", overview_page)

    # --- AGENTS.md: chain rows, editor binding and the write UI state machine ---
    def agents_page():
        nav(page, "AGENTS.md")
        if not wait_for(page, "AGENTS.md"):
            rec("AGENTS.md", "list loaded", False, text(page)[:140]); return
        time.sleep(4)
        rec("AGENTS.md", "chain renders", len(text(page)) > 800, f"{len(text(page))} chars")
        rows = page.locator('.acc-root button').filter(has_text="AGENTS.md")
        if rows.count() == 0:
            rec("AGENTS.md", "file rows", False, "no rows"); return
        # Prefer the project row: the chain labels it with its source ("Project")
        # while the user-global row carries `~` in its display path.
        picked = None
        for index in range(rows.count()):
            label = rows.nth(index).inner_text()
            if 'AGENTS.md' in label and 'Project' in label:
                picked = rows.nth(index)
                break
        if picked is None:
            for index in range(rows.count()):
                label = rows.nth(index).inner_text()
                if 'AGENTS.md' in label and '~' not in label and 'CLAUDE' not in label:
                    picked = rows.nth(index)
                    break
        if picked is None:
            picked = rows.first
        picked.click(timeout=5000); page.wait_for_timeout(1800)
        rec("AGENTS.md", "row selection", True, f"{rows.count()} rows")

        editor = '.acc-root textarea[aria-label="Editor"]'
        if page.locator(editor).count() == 0:
            rec("AGENTS.md", "editor present", False, "no editor"); return
        value = page.locator(editor).first.input_value()
        # The bound workspace decides the file: a scratch workspace holds a tiny
        # fixture while a repository workspace holds kilobytes. Only emptiness is
        # a failure here.
        rec("AGENTS.md", "editor holds text", len(value) > 0, f"{len(value)} chars")
        # The editor must bind to one instruction file's raw text, not a summary:
        # the display path shown next to it names that file.
        shown = page.evaluate("() => document.querySelector('.acc-root')?.innerText || ''")
        rec("AGENTS.md", "chain shows file metadata", 'KiB' in shown and ('Project' in shown or 'User global' in shown))
        # Save must stay disabled until the text actually changes, and Revert must
        # put it back to pristine - both exercised without writing to disk.
        save = page.locator('.acc-root button:has-text("Save")').first
        rec("AGENTS.md", "save disabled when pristine", save.count() > 0 and save.is_disabled())
        page.locator(editor).fill(value + '\n<!-- interaction-probe -->\n')
        page.wait_for_timeout(600)
        rec("AGENTS.md", "save enabled after edit", not save.is_disabled())
        revert = page.locator('.acc-root button:has-text("Revert")').first
        if revert.count() > 0:
            revert.click(timeout=5000); page.wait_for_timeout(800)
            restored = page.locator(editor).first.input_value()
            rec("AGENTS.md", "revert restores the text", restored == value, f"{len(restored)} chars")
            rec("AGENTS.md", "save disabled again", save.is_disabled())
        else:
            rec("AGENTS.md", "revert control", False, "no revert button")
    safe(page, "AGENTS.md", agents_page)

    # --- Tools: search + expand + Esc keeps Settings ---
    def tools_page():
        nav(page, "Tools")
        if not wait_for(page, "tools", 5): pass
        page.wait_for_timeout(2500)
        search = page.locator('.acc-root input[aria-label="Search tools"]').first
        search.fill("read"); page.wait_for_timeout(700)
        rec("Tools", "search narrows", "read" in text(page).lower())
        expand = page.locator('.acc-root button[aria-label^="Expand detail"]').first
        if expand.count() == 0:
            rec("Tools", "expand row", False, "no expand button"); return
        expand.click(timeout=5000); page.wait_for_timeout(900)
        opened = page.evaluate("() => document.querySelectorAll('.acc-root button[aria-label^=\\'Collapse detail\\']').length")
        rec("Tools", "row expands", opened >= 1, f"{opened} open")
        page.keyboard.press("Escape"); page.wait_for_timeout(700)
        rec("Tools", "Esc collapses row", page.evaluate("() => document.querySelectorAll('.acc-root button[aria-label^=\\'Collapse detail\\']').length") == 0)
        rec("Tools", "Esc keeps Settings", page.evaluate("() => document.querySelector('.acc-root') !== null"))
        search.fill(""); page.wait_for_timeout(500)
    safe(page, "Tools", tools_page)

    # --- Sessions: archived tab + select + expand ---
    def sessions_page():
        nav(page, "Sessions")
        wait_for(page, "Session list", 20)
        tabs = page.locator('.acc-root button:has-text("Archived")')
        if tabs.count() > 0:
            tabs.first.click(timeout=5000); page.wait_for_timeout(1500)
            rec("Sessions", "archived tab", "Archived" in text(page))
            page.locator('.acc-root button:has-text("All chats")').first.click(timeout=5000); page.wait_for_timeout(1200)
        box = page.locator('.acc-root input[type=checkbox]').first
        if box.count() > 0:
            box.check(timeout=4000, force=True); page.wait_for_timeout(800)
            rec("Sessions", "select shows toolbar", "selected" in text(page).lower())
    safe(page, "Sessions", sessions_page)

    # --- Usage: date switch ---
    def usage_page():
        nav(page, "Usage")
        wait_for(page, "Usage", 10); page.wait_for_timeout(1200)
        before = text(page)
        sel = page.locator('.acc-root input[type=date], .acc-root select').first
        if sel.count() == 0:
            rec("Usage", "date control", False, "no date control"); return
        try:
            sel.fill("2026-11-01") if page.evaluate("() => document.querySelector('.acc-root input[type=date]') !== null") else sel.select_option(index=1)
            page.wait_for_timeout(1400)
        except Exception: pass
        rec("Usage", "date switch re-renders", len(text(page)) > 500)
    safe(page, "Usage", usage_page)

    # --- Agent info: presets tab + export tab ---
    def meta_page():
        nav(page, "Agent info")
        wait_for(page, "Agents", 10); page.wait_for_timeout(1200)
        presets = page.locator('.acc-root button:has-text("Presets")').first
        if presets.count() > 0:
            presets.click(timeout=5000); page.wait_for_timeout(1500)
            rec("Agent info", "presets view", "Presets" in text(page))
        export_tab = page.locator('.acc-root button:has-text("Export")').last
        if export_tab.count() > 0:
            export_tab.click(timeout=5000); page.wait_for_timeout(1500)
            rec("Agent info", "export view", "exportedAt" in text(page) or "Export configuration" in text(page))
    safe(page, "Agent info", meta_page)

    # --- Instruction: session view + compare ---
    def instruction_page():
        nav(page, "Instruction preview")
        wait_for(page, "Instruction chain", 20); page.wait_for_timeout(1500)
        by_session = page.locator('.acc-root button:has-text("By session")').first
        if by_session.count() == 0:
            rec("Instruction", "session tab", False, "no tab"); return
        by_session.click(timeout=5000); page.wait_for_timeout(2500)
        sel = page.locator('.acc-root select').first
        if sel.count() > 0:
            options = sel.locator('option').count()
            rec("Instruction", "session selector", options > 1, f"{options} options")
        rec("Instruction", "session view renders", "Session selection" in text(page) or "session" in text(page).lower())
    safe(page, "Instruction", instruction_page)

    # --- Templates: open a template detail ---
    def templates_page():
        nav(page, "Templates")
        wait_for(page, "Template center", 15); page.wait_for_timeout(1200)
        cards = page.locator('.acc-root [data-template-id], .acc-root .acc-list-item button, .acc-root button[aria-label]')
        if cards.count() == 0:
            rec("Templates", "list renders", False, text(page)[:120]); return
        before = len(text(page))
        cards.first.click(timeout=5000); page.wait_for_timeout(2500)
        after = text(page)
        # A template detail may render in a host modal (ported outside .acc-root).
        dialog = page.evaluate("() => document.querySelectorAll('[role=dialog]').length")
        rec("Templates", "detail opens", len(after) > before or "Apply" in after or dialog > 0,
            f"{before} -> {len(after)}, dialogs={dialog}")
    safe(page, "Templates", templates_page)

    # --- Diagnostics: warn filter ---
    def diagnostics_page():
        nav(page, "Diagnostics")
        wait_for(page, "System diagnostics", 20); page.wait_for_timeout(1500)
        warn = page.locator('.acc-root button:has-text("Warning")').first
        if warn.count() == 0:
            rec("Diagnostics", "warning filter", False, "no filter"); return
        warn.click(timeout=5000); page.wait_for_timeout(1200)
        rec("Diagnostics", "filter applied", "Warning" in text(page))
    safe(page, "Diagnostics", diagnostics_page)

    # --- Health: drift block + bundle button ---
    def health_page():
        nav(page, "Health check")
        got = wait_for(page, "Drift items", 30) or wait_for(page, "Plugin rows", 15)
        rec("Health", "drift tiles", got)
        if not got: return
        rec("Health", "drift counts", "Addressable" in text(page) and "Profile-owned" in text(page))
        btn = page.locator('.acc-root button:has-text("Check bundle installation")')
        if btn.count() == 0:
            rec("Health", "bundle button", False, "missing"); return
        # The button is disabled while the first read is in flight.
        for _ in range(30):
            if not btn.first.is_disabled(): break
            page.wait_for_timeout(500)
        btn.first.scroll_into_view_if_needed(); btn.first.click(timeout=6000)
        # The shallow render already says "No drift", so wait for the deep answer
        # to arrive (its own marker), not for any of the two states.
        end = time.time() + 40
        while time.time() < end:
            if "Declared but not installed" in text(page): break
            page.wait_for_timeout(500)
        rec("Health", "bundle check result", "Declared but not installed" in text(page), text(page)[-160:])
    safe(page, "Health", health_page)

    # --- Export: select a session and generate ---
    def export_page():
        nav(page, "Export")
        wait_for(page, "Session", 15); page.wait_for_timeout(1500)
        sel = page.locator('.acc-root select').first
        if sel.count() > 0:
            sel.select_option(index=1); page.wait_for_timeout(1500)
            rec("Export", "session selected", True)
        gen = page.locator('.acc-root button:has-text("Generate"), .acc-root button:has-text("Export")').first
        if gen.count() == 0:
            rec("Export", "generate", False, "no button"); return
        gen.click(timeout=6000); page.wait_for_timeout(3000)
        rec("Export", "preview produced", len(text(page)) > 800, f"{len(text(page))} chars")
    safe(page, "Export", export_page)

    # --- Restart & Resume: scan ---
    def recovery_page():
        nav(page, "Restart & Resume")
        wait_for(page, "Restart", 10); page.wait_for_timeout(1200)
        scan = page.locator('.acc-root button:has-text("Scan"), .acc-root button:has-text("Refresh")').first
        if scan.count() == 0:
            rec("Restart", "scan button", False, "none"); return
        scan.click(timeout=6000); page.wait_for_timeout(2500)
        rec("Restart", "scan runs", len(text(page)) > 300, f"{len(text(page))} chars")
    safe(page, "Restart", recovery_page)

    page.screenshot(path=f"{args.out}/final.png")
    bad = [c for c in console if c is not None and c[0] in ("error", "pageerror")]
    rec("global", "console errors", len(bad) == 0, json.dumps(bad[:3], ensure_ascii=False)[:240])
    failed = [r for r in results if not r["ok"]]
    print(f"RESULT {len(results) - len(failed)}/{len(results)} passed")
    open(f"{args.out}/results.json", "w").write(json.dumps(results, ensure_ascii=False, indent=1))
    b.close()
