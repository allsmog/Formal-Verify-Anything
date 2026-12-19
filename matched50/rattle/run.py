"""Run the standalone Rattle prover using the steps in upstream tests/prover.

Run in the pinned rattle/ subdirectory. The subject is a library function.
Successful cases need both a theorem and its typing pass. No linker,
foreign code, external solver or unproved build of a candidate is used.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import time

parser = argparse.ArgumentParser()
parser.add_argument('compiler', type=Path)
parser.add_argument('manifest', type=Path)
parser.add_argument('work', type=Path)
parser.add_argument('--limit', type=int, default=100)
args = parser.parse_args()
out = args.work.resolve()
out.mkdir(parents=True, exist_ok=False)
os.environ['LC_ALL'] = 'C'
programs = json.loads(args.manifest.read_text())
assert len(programs) == 100 and len({p['name'] for p in programs}) == 100

def digest(b):
    return hashlib.sha256(b).hexdigest()


# Resolve the same libraries, in dependency order, as bazel/logic.bzl.
hashes = out/'logic.hashes'
libraries = ['--logic-hashes', str(hashes)]
subprocess.run(['bash','-euc','source bootstrap/steps.sh; hash_logic > "$1"','make-logic',str(hashes)], check=True)
known = [line.split(' ')[0] for line in hashes.read_text().splitlines()]
folders = {'std':'lib','native':'lib/native','reals':'lib/reals','text':'lib/native-text'}
entries = re.findall(r'"//([^"]+)": "([^"]+)"',Path('bazel/BUILD.bazel').read_text())
seen = []
for path, name in entries:
    if path.startswith('antt:'):
        path = 'antt/'+folders.get(name,'port/'+name)
    if path == 'logic/linux/table':
        path = 'build/call-table'
    folder = Path(path)/'src'
    assert folder.is_dir(), folder
    seen.append(name)
    if name not in known:
        files = sorted(str(p.relative_to(folder)) for p in folder.rglob('*.antt'))
        assert files
        with hashes.open('ab') as f:
            subprocess.run(['bash','bazel/hash_library.sh',name,folder,*files],stdout=f,check=True)
    libraries.extend(['--logic',name+'='+str(folder)])
    if name == 'RattleLinuxHost':
        break
assert seen == [line.split()[0] for line in hashes.read_text().splitlines()]
print('Logic libraries',len(seen),'compiler',digest(args.compiler.read_bytes()),flush=True)


def step(folder, kind, crate, options, limit=900):
    output = folder/(crate+'.'+kind)
    cmd = [args.compiler.resolve(),kind,'--crate-name',crate,'--library-crates','core',
           '--threads','3','--output',output,*options]
    if kind != 'interface':
        cmd.extend(libraries)
    if kind not in ['logic','interface']:
        cmd.extend(['--checked-logic',out/'core.logic'])
    logfile = folder/(kind+'.log')
    with logfile.open('wb') as log:
        proc = subprocess.run(cmd, stdout=log, stderr=subprocess.STDOUT, timeout=limit)
    if proc.returncode:
        raise subprocess.CalledProcessError(proc.returncode,kind,stderr=logfile.read_text(errors='replace'))
    # The logic pass writes a checked cache directory. Its final stamp
    # appears only after check_logic succeeds (cli/rattle/src/proofs.rt).
    artifact = output/'libraries' if kind == 'logic' else output
    if not artifact.is_file() or artifact.stat().st_size == 0:
        raise RuntimeError('no output for '+kind)


core = Path('library/core')
mapping = []
for folder, prefix, pattern in [('specs','','*.antt'),('proofs','../proofs/','*.antt')]:
    for p in sorted((core/folder).rglob(pattern)):
        if folder == 'proofs' and not str(p.relative_to(core/folder)).startswith('Impls'):
            continue
        mapping += ['--antt',prefix+str(p.relative_to(core/folder))+'='+str(p)]
for kind, opts in [('logic',[]),('interface',[core/'src/lib.rt']),('contracts',[core/'src/lib.rt',*mapping])]:
    print('Checking core',kind,flush=True)
    try:
        step(out, kind, 'core', opts, 2400)
    except subprocess.CalledProcessError as error:
        print(error.stderr[:5000])
        raise

proof = out/'Lib.antt'
proof.write_text('pub from Rattle.core.specs.Lemmas.Auto use auto as default_tactic\n')
failures = 0
for p in programs[:args.limit]:
    name = p['name']
    folder = out/name
    folder.mkdir()
    src = folder/'app.rt'
    src.write_text(p['rattle'])
    common = ['--interface',out/'core.interface','--contracts',out/'core.contracts',src]
    key = dict(name=name, source=digest(p['rust'].encode()), rt=digest(src.read_bytes()))
    start = time.monotonic()
    try:
        step(folder,'contracts','app',common)
        step(folder,'theorem','app',[*common,'--contracts',folder/'app.contracts','--antt','Lib.antt='+str(proof)])
        step(folder,'typing','app',['--contracts',out/'core.contracts',folder/'app.theorem'])
        key.update(status='verified', theorem=digest((folder/'app.theorem').read_bytes()))
    except subprocess.CalledProcessError as e:
        post = (e.returncode == 1 and e.cmd == 'theorem' and 'goal returns' in e.stderr
                and not re.search('compiler bug|out of memory|timeout|exceeded',e.stderr,re.I))
        key.update(status='return-obligation-open' if post else 'error',phase=e.cmd,code=e.returncode,
                   diagnostic=digest(e.stderr.encode()))
        if not post or name.endswith('-good') or name == 'midpoint-mutant':
            print(name,e.stderr[:1800],flush=True)
    except subprocess.TimeoutExpired:
        key.update(status='timeout')
    key['ok'] = key['status'] == ('verified' if name.endswith('-good') else 'return-obligation-open')
    failures += not key['ok']
    key['ms'] = round(1000*(time.monotonic()-start))
    print('RATTLE '+json.dumps(key),flush=True)
    if failures == 4 and name == programs[3]['name']:
        raise SystemExit('First two control pairs failed')
if failures:
    raise SystemExit(f'{failures} unexpected outcomes')
