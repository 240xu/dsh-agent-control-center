#!/usr/bin/env python3
"""Template apply end-to-end on an instruction file: preview -> apply (backup plus
write) -> rendered bytes on disk -> restore the newest backup -> original bytes.

The target must be an instruction file inside a session working directory. Use a
scratch fixture file, never a real instructions file: this test tells the plugin
to replace its content.

Usage:
    python3 scripts/template-regression.py --token <web token> --cwd <session cwd> --file <instruction file> --template <id> [--base ...] [--out ...]
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--token", required=True)
    parser.add_argument("--cwd", required=True)
    parser.add_argument("--file", required=True)
    parser.add_argument("--template", required=True, help="template id from templates.list")
    parser.add_argument("--base", default="http://127.0.0.1:38080")
    parser.add_argument("--out", default="/tmp/acc-template-regression")
    return parser.parse_args()


args = parse_args()
os.makedirs(args.out, exist_ok=True)
CWD = args.cwd
TARGET = args.file
TEMPLATE = args.template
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

preview = api('templates.preview', {'id': TEMPLATE, 'path': TARGET, 'cwd': CWD})
value = preview.get('value') or {}
rec('preview answered', preview.get('ok') is True, json.dumps(preview.get('error'), ensure_ascii=False)[:120])
rec('preview reports the current hash', value.get('currentHash') == before_hash, value.get('currentHash'))
rec('preview marks a change', value.get('changed') is True, f'nextBytes={value.get("nextBytes")}')

apply = api('templates.apply', {
  'id': TEMPLATE,
  'path': TARGET,
  'cwd': CWD,
  'expectedHash': value.get('currentHash'),
  'variables': {},
})
rec('apply accepted', apply.get('ok') is True, json.dumps(apply.get('error'), ensure_ascii=False)[:140])
after_hash, after_len = digest()
rec('file now holds the rendered template', after_len == value.get('nextBytes') and after_hash == value.get('nextHash'),
    f'{after_len} bytes sha {after_hash[:16]}')

backups = api('agents.backups', {'path': TARGET, 'cwd': CWD})
items = (backups.get('value') or {}).get('items') or []
rec('apply created a backup', len(items) >= 1, f'{len(items)} backups')
name = items[0].get('name') if items else None
restore = api('agents.restore', {'path': TARGET, 'cwd': CWD, 'name': name})
rec('restore accepted', restore.get('ok') is True, json.dumps(restore.get('error'), ensure_ascii=False)[:120])
final_hash, final_len = digest()
rec('bytes back to the original', final_hash == before_hash and final_len == before_len,
    f'{final_len} bytes sha {final_hash[:16]}')

failed = [item['step'] for item in results if not item['ok']]
print(f'RESULT {len(results) - len(failed)}/{len(results)} passed')
sys.exit(0 if not failed else 1)
