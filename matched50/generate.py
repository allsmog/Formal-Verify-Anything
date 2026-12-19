from pathlib import Path
import sys
for variant in ['good', 'mutant']:
    folder=Path(sys.argv[1])/('check-'+variant)
    folder.mkdir(parents=True)
    (folder/'lib.rs').write_text('''pub fn subject(a: bool, b: bool) -> u64 {
    let x: u64 = if a { 255 } else { 1 };
    let y: u64 = if b { 128 } else { 5 };
    if x < y { x + y } else { x - y }
}
'''.replace('x + y','x + y + 1' if variant=='mutant' else 'x + y'))
    for name in ('Spec.lean','Proof.lean','request.json'):
        text=(Path(__file__).parent/'anneal'/name).read_text()
        for key,n in zip(('FF','FT','TF','TT'),(6,129,250,127)):
            text=text.replace('@'+key+'@',str(n))
        (folder/name).write_text(text)
