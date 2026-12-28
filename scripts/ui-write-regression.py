#!/usr/bin/env python3
"""Browser end-to-end write path: edit an instruction file in the UI, confirm the
save in the host modal, check the on-disk bytes and the backup, then restore the
original bytes through the API.

The target must be an instruction file inside a session working directory; the
plugin authorises writes there. Use a scratch fixture file, never a real
instructions file: this test writes to it.

Usage:
    python3 scripts/ui-write-regression.py --token <web token> --cwd <session cwd> --file <instruction file> [--base ...] [--out ...]
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys
import time

from playwright.sync_api import sync_playwright


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--token", required=True)
    parser.add_argument("--cwd", required=True, help="a session working directory of the running instance")
    parser.add_argument("--file", required=True, help="absolute path of an existing instruction file")
    parser.add_argument("--base", default="http://127.0.0.1:38080")
    parser.add_argument("--out", default="/tmp/acc-ui-write-regression")
    return parser.parse_args()


args = parse_args()
os.makedirs(args.out, exist_ok=True)
CWD = args.cwd
TARGET = args.file
J = os.path.join(args.out, 'cookies.txt')
B = args.base.rstrip('/') + '/__agent-control-center'

results = []


def rec(step, ok, detail=''):
    results.append({'step': step, 'ok': bool(ok), 'detail': str(detail)[:200]})
    print(f"  {'PASS' if ok else 'FAIL'} {step}{'' if detail == '' else ' - ' + str(detail)[:140]}")


def login():
    subprocess.run(['curl', '-sS', '-m', '10', '-c', J, '-o', '/dev/null',
                    f'{args.base}/?token={args.token}'], check=False, capture_output=True)


def api(method, params=None):
    out = subprocess.run(
        ['curl', '-sS', '-m', '90', '-b', J, '-H', 'Content-Type: application/json',
         '-X', 'POST', f'{B}/api', '-d', json.dumps({'method': method, 'params': params or {}})],
        capture_output=True, text=True)
    try:
        return json.loads(out.stdout)
    except Exception:
        return {'ok': False, 'raw': out.stdout[:120]}


def digest():
    data = open(TARGET, 'rb').read()
    return hashlib.sha256(data).hexdigest(), len(data)


before_hash, before_len = digest()
login()
print('target before:', before_len, before_hash[:16])

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path='/usr/bin/google-chrome', headless=True,
                                args=['--no-sandbox', '--disable-dev-shm-usage'])
    page = browser.new_page(viewport={'width': 1440, 'height': 1000}, locale='en-US')
    logs = []
    page.on('console', lambda m: logs.append((m.type, m.text[:180])) if m.type in ('error', 'warning') else None)
    page.on('pageerror', lambda e: logs.append(('pageerror', str(e)[:180])))
    page.goto(f'{args.base}/?token={args.token}', wait_until='domcontentloaded', timeout=60000)
    time.sleep(8)
    for sel in ['button:has-text("Continue")', '[aria-label="Close"]']:
        try:
            page.locator(sel).first.click(timeout=1500, force=True)
            time.sleep(0.5)
        except Exception:
            pass
    time.sleep(2)
    bound = api('agents.files', {'cwd': CWD})
    rec('plugin resolves the target cwd', (bound.get('value') or {}).get('cwd') == CWD,
        (bound.get('value') or {}).get('cwd'))

    page.get_by_role('button', name='Account menu').first.click(timeout=5000, force=True)
    time.sleep(0.8)
    page.locator('[role=menuitem]:has-text("Settings")').first.click(timeout=5000)
    time.sleep(1.4)
    page.get_by_text('Agent Control Center', exact=True).first.click(timeout=6000)
    time.sleep(2.5)
    tab = page.locator('.acc-tabs button').filter(has_text='AGENTS.md').first
    tab.click(timeout=5000)
    for _ in range(40):
        if page.locator('.acc-root textarea[aria-label="Editor"]').count() > 0:
            break
        time.sleep(0.5)

    picked = page.evaluate("""(target) => {
      const sel = document.querySelector('.acc-root select.acc-select');
      if (!sel) return '';
      const options = [...sel.options].filter((option) => !option.disabled);
      const exact = options.find((option) => option.value === target);
      const byName = options.find((option) => option.value.endsWith('/' + target.split('/').pop()));
      const option = exact || byName || options[0];
      if (!option) return '';
      sel.value = option.value;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return option.value;
    }""", TARGET)
    rec('target file selectable', picked != '', picked)
    if picked == '':
        browser.close()
        sys.exit(1)
    time.sleep(2)

    editor = '.acc-root textarea[aria-label="Editor"]'
    value = page.locator(editor).first.input_value()
    rec('editor holds the target bytes', value.encode() == open(TARGET, 'rb').read(),
        f'{len(value)} chars vs {before_len} bytes')

    if value.encode() != open(TARGET, 'rb').read():
        page.screenshot(path=os.path.join(args.out, 'blocked.png'))
        browser.close()
        json.dump(results, open(os.path.join(args.out, 'results.json'), 'w'), ensure_ascii=False, indent=1)
        print('RESULT blocked: page did not bind the fixture file')
        sys.exit(1)

    marker = '\n\n<!-- ui-save ' + time.strftime('%H%M%S') + ' -->\n'
    save = page.locator('.acc-root button:has-text("Save")').first
    rec('save disabled while pristine', save.is_disabled())
    page.locator(editor).fill(value + marker)
    time.sleep(0.8)
    rec('save enabled after edit', not save.is_disabled())
    save.click(timeout=6000)
    # Saving is two-step: the page computes the on-disk diff and asks for
    # confirmation in a host modal (portalled outside .acc-root), then writes.
    confirm = page.locator('[role=dialog]').last.locator('button').filter(has_text='Save')
    for _ in range(30):
        if confirm.count() > 0:
            break
        time.sleep(0.5)
    modal = page.evaluate("() => document.querySelectorAll('[role=dialog]').length")
    rec('save asks for confirmation', confirm.count() > 0, f'{modal} dialog(s)')
    if confirm.count() > 0:
        for _ in range(30):
            if not confirm.last.is_disabled():
                break
            time.sleep(0.4)
        confirm.last.click(timeout=6000)
        time.sleep(1)
    for _ in range(60):
        after_hash, after_len = digest()
        if after_len > before_len:
            break
        time.sleep(0.5)
    after_hash, after_len = digest()
    rec('UI save wrote the edit', after_len == before_len + len(marker) and after_hash != before_hash,
        f'{after_len} bytes')
    page.screenshot(path=os.path.join(args.out, 'saved.png'))

    backups = api('agents.backups', {'path': TARGET, 'cwd': CWD})
    items = (backups.get('value') or {}).get('items') or []
    rec('UI save created a backup', len(items) >= 1, f'{len(items)} backups')
    name = items[0].get('name') if items else None
    restore = api('agents.restore', {'path': TARGET, 'cwd': CWD, 'name': name})
    rec('restore via API', restore.get('ok') is True, json.dumps(restore.get('error'), ensure_ascii=False)[:120])
    final_hash, final_len = digest()
    rec('bytes back to the original', final_hash == before_hash and final_len == before_len,
        f'{final_len} bytes sha {final_hash[:16]}')
    bad = [entry for entry in logs if entry[0] in ('error', 'pageerror')]
    rec('no console errors', len(bad) == 0, json.dumps(bad[:2], ensure_ascii=False)[:160])
    browser.close()

json.dump(results, open(os.path.join(args.out, 'results.json'), 'w'), ensure_ascii=False, indent=1)
failed = [item['step'] for item in results if not item['ok']]
print(f'RESULT {len(results) - len(failed)}/{len(results)} passed')
sys.exit(0 if not failed else 1)
