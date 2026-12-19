"""Join hosted logs to locally regenerated cases and compiled Rust outputs."""
import argparse
import csv
import hashlib
import json
from pathlib import Path
import re
import statistics
import subprocess

from generate import HERE, rows


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


def require(condition, msg):
    if not condition:
        raise ValueError(msg)


def collect(logs, names):
    runs = {k: {} for k in ['finite', 'FVA', 'NATIVE', 'RATTLE']}
    for log in logs:
        for line in log.splitlines():
            match = re.search(r'(?:^|\s)(FVA|NATIVE|RATTLE) (\{.*\})\s*$', line)
            if not match:
                continue
            tag, payload = match.groups()
            data = json.loads(payload)
            if tag == 'FVA' and 'wide' in data:
                tag = 'finite'
            name = data['name']
            require(name not in runs[tag], 'duplicate '+tag+' '+name)
            runs[tag][name] = data
    for tag, samples in runs.items():
        require(samples.keys() == names, f'{tag} missing/extra {names ^ samples.keys()}')
    return runs


def proof_sources(cases):
    # Reconstruct the expected proof files with the repository's actual guard.
    script = """
        import { readFileSync } from 'node:fs';
        import { renderStandalone, validateProblem } from './formal/src/guard.mjs';
        const statements = JSON.parse(readFileSync(0,'utf8'));
        const sources = statements.map(statement => {
          const problem = validateProblem({id:'subject',statement,imports:['Init'],opens:[]});
          return renderStandalone(problem,'cases a <;> cases b <;> decide',500000);
        });
        process.stdout.write(JSON.stringify(sources));
    """
    contents = subprocess.check_output(['node','--input-type=module','-e',script],
                 input=json.dumps([p['lean'] for p in cases]),text=True,cwd=HERE.parent)
    return {p['name']: sha(text) for p,text in zip(cases,json.loads(contents))}


def compare(wide, logs):
    cases = [r for _,r in rows()]
    names = {p['name'] for p in cases}
    require(len(cases) == len(names) == len(wide) == 100, 'incomplete corpus')
    require(len({p['rust'] for p in cases}) == 100, 'repeated candidate')
    require({v['name'] for v in wide} == names, 'missing/extra Rust run')
    indexed = {v['name']: v for v in wide}
    runs = collect(logs, names)
    proofs = proof_sources(cases)
    spec_template = (HERE/'anneal/Spec.lean').read_text()
    for p in cases:
        name = p['name']
        good = name.endswith('-good')
        src = sha(p['rust'])
        rust = indexed[name]
        grid = p['grid']
        require(len(set(grid[:2])) == len(set(grid[2:])) == 2 and
                all(0 <= n <= 255 for n in grid), name+' grid')
        finite, fva, ann, rt = [runs[t][name] for t in ('finite','FVA','NATIVE','RATTLE')]
        require(all(t['source'] == src for t in [rust,finite,fva,ann,rt]), name+' source')
        require(all(t['ok'] is True and t['ms'] > 0 for t in [fva,ann,rt]), name+' verdict')
        diff = sum(x != y for x,y in zip(p['expected'],rust['observed']))
        require(len(rust['observed']) == 4 and (diff == 0) == good and
                (rust['different'] == 0) == good and diff <= rust['different'] <= 65536,
                name+' expected outputs')
        require(finite['mismatches'] == diff and finite['points'] == 65536 and
                finite['wide'] == rust['wide'], name+' finite')
        require(proofs[name] == fva['proof'], name+' Lean source')
        for digest in (ann['receipt'],rt['theorem' if good else 'diagnostic']):
            require(re.fullmatch('[0-9a-f]{64}',digest), name+' malformed digest')
        require((fva['status'], fva['checks']) == (('ADMITTED',2) if good else ('REJECTED',1)), name+' FVA')
        spec = spec_template
        for key, v in zip(('FF','FT','TF','TT'), p['expected']):
            spec = spec.replace('@'+key+'@',str(v))
        require(sha(spec) == ann['spec'] and ann['status'] ==
                ('selected_unit_verified' if good else 'proof_failed'), name+' Anneal')
        require((ann['declarations'] or 0) > 0 if good else ann['declarations'] is None, name+' replay')
        require(rt['rt'] == sha(p['rattle']) and rt['status'] ==
                ('verified' if good else 'return-obligation-open'), name+' Rattle')
        if not good:
            require((rt['phase'],rt['code']) == ('theorem',1), name+' rejection phase')
        yield dict(case=name, group=p['group'], grid=' '.join(map(str, grid)),
                   expected=' '.join(map(str,p['expected'])), observed=' '.join(map(str,rust['observed'])),
                   grid_differences=diff, byte_pair_differences=rust['different'],
                   fva=fva['status'], fva_ms=fva['ms'], anneal=ann['status'], anneal_ms=ann['ms'],
                   rattle=rt['status'], rattle_ms=rt['ms'], rust_sha256=src, wide_sha256=rust['wide'],
                   fva_claim_sha256=fva['proof'], anneal_receipt_sha256=ann['receipt'],
                   rt_sha256=rt['rt'], theorem_or_diagnostic_sha256=rt['theorem' if good else 'diagnostic'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('rust_json',type=Path)
    parser.add_argument('csv',type=Path)
    parser.add_argument('logs',nargs='+',type=Path)
    args = parser.parse_args()
    records = list(compare(json.loads(args.rust_json.read_text()), [f.read_text() for f in args.logs]))
    with args.csv.open('w', newline='') as output:
        writer = csv.DictWriter(output, fieldnames=records[0].keys(),lineterminator='\n')
        writer.writeheader()
        writer.writerows(records)
    print('Matched',len(records),'trials on each path')
    for suffix in ('-good','-mutant'):
        subset = [r for r in records if r['case'].endswith(suffix)]
        print(suffix, len(subset), 'grid differences',sum(r['grid_differences'] for r in subset),
              'byte-pair differences',sum(r['byte_pair_differences'] for r in subset))
        for tool in ('fva','anneal','rattle'):
            times = [r[tool+'_ms'] for r in subset]
            print(tool, 'median ms',statistics.median(times),'total ms',sum(times))
