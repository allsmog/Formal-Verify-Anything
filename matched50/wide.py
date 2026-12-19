"""Exercise the two-byte kernels, then their exact four-point Rust wrappers."""
from pathlib import Path
import hashlib
import json
import subprocess
import sys
from generate import rows

out = Path(sys.argv[1]).resolve()
out.mkdir(exist_ok=False)
src = ['#![allow(unused_parens)]','use std::io::{self, Write};']
main = ['fn main() { let mut out = io::BufWriter::new(io::stdout().lock());']
cases = list(rows())
for k, (c,r) in enumerate(cases):
    src.append('mod p%d {'%k + r['rust'] + 'pub fn wide(x:u64,y:u64)->u64 {'+r['body']+'}}')
    main.append(f'''for x in 0..256 {{for y in 0..256 {{
        out.write_all(&u16::try_from(p{k}::wide(x,y)).unwrap().to_le_bytes()).unwrap();
    }}}}
    for a in [false,true] {{for b in [false,true] {{
        out.write_all(&u16::try_from(p{k}::subject(a,b)).unwrap().to_le_bytes()).unwrap();
    }}}}''')
src += main + ['}']
(out/'all.rs').write_text('\n'.join(src))
subprocess.run(['rustc','--edition=2024','-C','overflow-checks=yes','all.rs','-o','check'],cwd=out,check=True)
buf = memoryview(subprocess.check_output([str(out/'check')])).cast('H')
assert len(buf)==len(cases)*65540 and sys.byteorder=='little'
summary=[]
for k,(c,r) in enumerate(cases):
    begin = k*65540
    wide = buf[begin:begin+65536]
    selected = list(buf[begin+65536:begin+65540])
    x0,x1,y0,y1 = c.grid
    assert selected == [wide[x*256+y] for x in [x0,x1] for y in [y0,y1]]
    mismatch = sum(val != c.reference(i//256,i%256) for i,val in enumerate(wide))
    control = r['name'].endswith('-mutant')
    assert (mismatch > 0) == control and (selected != r['expected']) == control, (r['name'],selected,r['expected'],mismatch)
    summary.append(dict(name=r['name'], observed=selected, different=mismatch,
        source=hashlib.sha256(r['rust'].encode()).hexdigest(),wide=hashlib.sha256(wide).hexdigest()))
(out/'rust.json').write_text(json.dumps(summary,indent=2)+'\n')
print('Verified',len(summary),'Rust trials and',sum(t['different'] for t in summary),'differing mutant inputs')
