#!/usr/bin/env python3
"""Write-path end-to-end regression: save, backup, optimistic concurrency, restore.

Points at ONE existing instruction file inside a directory that is a session
working directory of the running verification instance. The file is restored to
its original bytes before the script exits; the caller should check that
afterwards (the script prints the final sha256).

Usage:
    python3 scripts/write-regression.py --token <web token> --cwd <session cwd> --file <instruction file> [--base ...]

Refuses to run when the target does not exist so it can never create one.
"""
import argparse, hashlib, json, os, subprocess, sys, time

def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--token", required=True)
    parser.add_argument("--cwd", required=True, help="a session working directory of the running instance")
    parser.add_argument("--file", required=True, help="absolute path of an existing instruction file")
    parser.add_argument("--base", default="http://127.0.0.1:38080")
    parser.add_argument("--out", default="/tmp/acc-write-regression")
    return parser.parse_args()

args = parse_args()
os.makedirs(args.out, exist_ok=True)

results = []


def rec(step, ok, detail=''):
    results.append((step, bool(ok), str(detail)[:200]))
    print(f"  {'PASS' if ok else 'FAIL'} {step}{'' if detail == '' else ' — ' + str(detail)[:140]}")

def login():
    subprocess.run(['curl', '-sS', '-m', '10', '-c', J, '-o', '/dev/null',
                    f'{args.base}/?token={args.token}'], check=False, capture_output=True)
    time.sleep(2)


def api(method, params=None, timeout=120):
    body = json.dumps({'method': method, 'params': params or {}})
    t0 = time.time()
    out = subprocess.run(['curl','-sS','-m',str(timeout),'-b',J,'-H','Content-Type: application/json','-X','POST',f'{B}/api','-d',body], capture_output=True, text=True)
    try: payload = json.loads(out.stdout)
    except Exception: payload = {'ok': False, 'raw': out.stdout[:120]}
    payload['_ms'] = round((time.time()-t0)*1000)
    return payload

CWD = args.cwd
TARGET = args.file
J = os.path.join(args.out, 'cookies.txt')
B = args.base.rstrip('/') + '/__agent-control-center'


def content_of(path):
    return open(path, 'rb').read()


original = content_of(TARGET)
original_hash = hashlib.sha256(original).hexdigest()
open(os.path.join(args.out, 'original.bak'),'wb').write(original)
login()
print('target bytes:', len(original), 'sha256:', original_hash[:16])

live_before = content_of(TARGET)

# 1) Larger content, then a save through the real pipeline.
marker = f"\n\n<!-- write-e2e {time.strftime('%H%M%S')} -->\n"
edited = original.decode('utf-8') + marker
base = api('agents.files', {'cwd': CWD})
rec('files available', base.get('ok') is True, (base.get('value') or {}).get('cwd'))

backups_before = api('agents.backups', {'path': TARGET, 'cwd': CWD})
before_count = len(((backups_before.get('value') or {}).get('items')) or [])
rec('backups readable', backups_before.get('ok') is True, f'{before_count} existing')

save = api('agents.save', {'path': TARGET, 'cwd': CWD, 'content': edited, 'expectedHash': original_hash})
rec('save accepted', save.get('ok') is True, json.dumps(save.get('error'), ensure_ascii=False)[:120])
saved_hash = None
if save.get('ok'):
    saved_hash = (save.get('value') or {}).get('hash')
rec('saved bytes match', content_of(TARGET).decode('utf-8') == edited, f'hash={saved_hash[:16] if saved_hash else None}')
rec('backup created', save.get('ok') and (save.get('value') or {}).get('backup') not in (None, ''), json.dumps((save.get('value') or {}).get('backup'))[:80])

after = api('agents.backups', {'path': TARGET, 'cwd': CWD})
after_count = len(((after.get('value') or {}).get('items')) or [])
rec('backup count grew', after_count > before_count, f'{before_count} -> {after_count}')

# 2) Stale-hash save must be refused (optimistic concurrency).
stale = api('agents.save', {'path': TARGET, 'cwd': CWD, 'content': edited + '\nstale\n', 'expectedHash': original_hash})
rec('stale hash refused', stale.get('ok') is False and (stale.get('error') or {}).get('code') in ('conflict', 'bad_request'), json.dumps(stale.get('error'), ensure_ascii=False)[:140])

# 3) Restore the newest backup and confirm exact bytes.
newest = ((after.get('value') or {}).get('items') or [{}])[0]
name = newest.get('name')
restore = api('agents.restore', {'path': TARGET, 'cwd': CWD, 'name': name})
rec('restore accepted', restore.get('ok') is True, json.dumps(restore.get('error'), ensure_ascii=False)[:120])
rec('bytes restored exactly', content_of(TARGET) == original, f'{len(content_of(TARGET))} bytes')
rec('restore made its own backup', restore.get('ok') and (restore.get('value') or {}).get('backupOfCurrent') not in (None, ''))
rec('fixture unchanged after restore', content_of(TARGET) == live_before)

json.dump([{'step': s, 'ok': o, 'detail': d} for s, o, d in results], open(os.path.join(args.out, 'results.json'),'w'), ensure_ascii=False, indent=1)
failed = [s for s, o, _ in results if not o]
print(f"RESULT {len(results)-len(failed)}/{len(results)} passed")
print('final sha256:', hashlib.sha256(content_of(TARGET)).hexdigest())
sys.exit(0 if not failed else 1)
