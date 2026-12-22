#!/usr/bin/env python3
"""Exercise dependency tracking and bounded reference checks on three pinned Rust crates.

Usage on macOS from the FVA checkout: python3 formal/scripts/crate-pilot.py CACHE_DIR
CACHE_DIR contains the exact .crate archives. No Cargo scripts or network.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile

PINS = {
    'itoa-1.0.18': '8f42a60cbdf9a97f5d2305f08a87dc4e09308d1276d28c869c684d7777685682',
    'ryu-1.0.23': '9774ba4a74de5f7b1c1451ed6cd5285a32eddb5cccb8cc655a4e50009e06477f',
    'memchr-2.8.3': 'cf8baf1c55e62ffcace7a9f06f4bd9cd3f0c4beb022d3b367256b91b87513d98',
}
CHECK = {
    'itoa': 'let n=i as i16; assert_eq!(itoa::Buffer::new().format(n),n.to_string());',
    'ryu': '''let n = (i as i32 - 32768) as f32 / 32.0;
              assert_eq!(ryu::Buffer::new().format_finite(n).parse::<f32>().unwrap().to_bits(),n.to_bits());''',
    'memchr': '''let data = [i as u8,(i>>8) as u8,32,0,255]; let b=(i%251) as u8;
                 assert_eq!(memchr::memchr(b,&data),data.iter().position(|x| *x==b));''',
}
RECHECK = """
import {readFile,appendFile} from 'node:fs/promises';
const {buildClosureRecord,rustcIdentity,recheckRustClosure}=await import(process.argv[1]);
const root=process.cwd(), crate={name:process.argv[2],root:'src/lib.rs',edition:'2021',crateType:'lib'};
const toolchain=await rustcIdentity({});
const record=await buildClosureRecord(await readFile('deps.d','utf8'),root,{toolchain,crate,flags:process.argv.slice(3)});
if(record.status!=='complete') throw Error(JSON.stringify(record.blockers));
const test=async()=> (await recheckRustClosure(record,root,{toolchain})).decision;
const clean=await test();
await appendFile('GUIDE.md','Usage example');
const docs=await test();
const hidden=record.inputs.find(x=>x.path!=='src/lib.rs').path;
await appendFile(hidden,'\\n// changed source bytes\\n');
const dependency=await test();
if(clean!=='reuse'||docs!=='reuse'||dependency!=='stale') throw Error(JSON.stringify({clean,docs,dependency}));
console.log(JSON.stringify({clean,docs,dependency,hidden,closure:record.closureSha256,files:record.inputs.length,toolchain}));
"""


def pilot(cache, package):
    name = package.split('-')[0]
    with tempfile.TemporaryDirectory(prefix='fva-crate-') as scratch:
        root = Path(scratch)
        env = {k: os.environ[k] for k in ('PATH', 'TMPDIR', 'HOME', 'RUSTUP_HOME', 'RUSTUP_TOOLCHAIN') if k in os.environ}
        with (cache / (package + '.crate')).open('rb') as fh:
            raw = fh.read(1024 * 1024)
            if hashlib.sha256(raw).hexdigest() != PINS[package] or fh.read(1):
                raise ValueError('wrong archive digest for ' + package)
            import io
            with tarfile.open(fileobj=io.BytesIO(raw), mode='r:gz') as archive:
                for member in archive:
                    path = Path(member.name)
                    if not member.isfile() or path.parts[:2] != (package, 'src') or '..' in path.parts:
                        continue
                    dest = root / path.relative_to(package)
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    dest.write_bytes(archive.extractfile(member).read())
        flags = ['--edition=2021', '--crate-type=lib', '--crate-name', name,
                 '--emit=dep-info=deps.d,link=libsample.rlib', 'src/lib.rs']
        subprocess.run(['rustc', *flags], check=True, cwd=root, env=env, timeout=60)
        (root/'probe.rs').write_text('fn main(){for i in 0..=65535u32 {' + CHECK[name] + '}}')
        subprocess.run(['rustc', '--edition=2021', 'probe.rs', '--extern', name+'=libsample.rlib'],
                       check=True, cwd=root, env=env, timeout=60)
        profile = '(version 1)(allow default)(deny network*)(deny process-fork)(deny file-write*)'
        subprocess.run(['/usr/bin/sandbox-exec', '-p', profile, './probe'], check=True, cwd=root,
                       env={'PATH': os.defpath, 'HOME': scratch}, timeout=10)
        module = (Path(__file__).resolve().parents[1]/'src/review/rust-closure.mjs').as_uri()
        report = subprocess.check_output(['node', '--input-type=module', '-e', RECHECK, module, name, *flags],
                                         cwd=root, env=env, timeout=30)
        return dict(package=package, archive=PINS[package], cases=65536, changes=json.loads(report))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('cache', type=Path)
    cache = parser.parse_args().cache
    print(json.dumps([pilot(cache, package) for package in PINS], indent=2))
