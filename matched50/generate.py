"""Generate pairs from a closed expression grammar. No eval or arbitrary Rust."""
import argparse
import ast
import itertools
import json
from pathlib import Path

from cases import GROUPS

HERE = Path(__file__).resolve().parent
OPS = {ast.Add: ('+', 'add'), ast.Sub: ('-', 'sub'), ast.Mult: ('*', 'mul'),
       ast.FloorDiv: ('/', 'div'), ast.Mod: ('%', 'rem'), ast.Lt: ('<', 'lt'),
       ast.Gt: ('>', 'gt'), ast.LtE: ('<=', 'le'), ast.GtE: ('>=', 'ge'),
       ast.Eq: ('==', 'eq'), ast.NotEq: ('!=', 'ne')}


def render(node, target, names):
    def rec(n):
        return render(n, target, names)
    if isinstance(node, ast.Name):
        return names[node.id]
    if isinstance(node, ast.Constant) and type(node.value) is int and node.value >= 0:
        return {'lit': str(node.value), 'type': 'u64'} if target == 'ast' else str(node.value)
    if isinstance(node, ast.IfExp):
        c, t, f = map(rec, (node.test, node.body, node.orelse))
        if target == 'ast':
            return {'op': 'if', 'args': [c, t, f]}
        if target == 'lean':
            return f'(if {c} then {t} else {f})'
        c,t,f = [v[1:-1] if v.startswith('(') else v for v in (c,t,f)]
        return f'(if {c} {{ {t} }} else {{ {f} }})'
    if isinstance(node, ast.BinOp):
        symbol, op = OPS[type(node.op)]
        a, b = rec(node.left), rec(node.right)
    elif isinstance(node, ast.Compare) and len(node.ops) == 1:
        symbol, op = OPS[type(node.ops[0])]
        a, b = rec(node.left), rec(node.comparators[0])
    else:
        raise ValueError(ast.dump(node))
    if target == 'ast':
        out = {'op': op, 'args': [a,b]}
        if op in ('add','sub','mul'):
            out['mode'] = 'plain'
        return out
    if target == 'lean':
        symbol = {'==': '=', '!=': '≠', '>=': '≥', '<=': '≤'}.get(symbol, symbol)
    return f'({a} {symbol} {b})'


def prepare(c, variant):
    x0, x1, y0, y1 = c.grid
    expected = [c.reference(x,y) for x,y in itertools.product((x0,x1),(y0,y1))]
    assert all(type(v) is int and 0 <= v < 2**64 for v in expected)
    assert len(set(expected)) >= 2, c.name
    old, new = c.edit
    assert old in c.expression
    expr = c.expression if variant == 'good' else c.expression.replace(old,new,1)
    tree = ast.parse(expr,mode='eval').body
    body = render(tree, 'rust', {'x':'x','y':'y'})
    assert body.startswith('(')
    body = body[1:-1]
    header = 'pub fn subject(a: bool, b: bool) -> u64'
    block = f'''{{
    let x: u64 = if a {{ {x1} }} else {{ {x0} }};
    let y: u64 = if b {{ {y1} }} else {{ {y0} }};
    {body}
}}
'''
    rust = header + ' ' + block
    ff, ft, tf, tt = expected
    contract = (f'elim a [ true ↦ elim b [ true ↦ {tt} | false ↦ {tf} ]'
                f' | false ↦ elim b [ true ↦ {ft} | false ↦ {ff} ] ]')
    rt = '#![total]\n\n' + header + '\n    ensures { result ≡ ' + contract + ' }\n' + block
    names = {'x': f'(if a then {x1} else {x0})', 'y': f'(if b then {y1} else {y0})'}
    lean = render(tree, 'lean', names)
    expected_lean = f'(if a then (if b then {tt} else {tf}) else (if b then {ft} else {ff}))'
    statement = f'theorem subject (a b : Bool) : ({lean} : Nat) = {expected_lean}'
    typed = render(tree, 'ast', {s:{'op':'cast','to':'u64','args':[{'var':s}]} for s in ['x','y']})
    return dict(expected=expected, expression=expr, rust=rust, rattle=rt, lean=statement, ast=typed, body=body)


def rows():
    seen = set()
    for group,cases in GROUPS.items():
        for c in cases:
            assert c.name not in seen
            seen.add(c.name)
            for variant in ('good','mutant'):
                yield c, dict(name=c.name+'-'+variant, group=group, grid=c.grid, **prepare(c,variant))
    assert len(seen) == 50


def write(out, shard, export):
    out.mkdir(parents=True, exist_ok=False)
    if export:
        (out/'cases.json').write_text(json.dumps([r for _,r in rows()], indent=2)+'\n')
        return
    for n, (c,r) in enumerate(rows()):
        if shard is not None and (n//2)%5 != shard:
            continue
        dest = out/r['name']
        dest.mkdir()
        (dest/'lib.rs').write_text(r['rust'])
        for file in ('Spec.lean','Proof.lean','request.json'):
            text = (HERE/'anneal'/file).read_text()
            for key, val in zip(('FF','FT','TF','TT'),r['expected']):
                text = text.replace('@'+key+'@',str(val))
            (dest/file).write_text(text)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('out', type=Path)
    parser.add_argument('--shard', type=int, choices=range(5))
    parser.add_argument('--export', action='store_true')
    args = parser.parse_args()
    write(args.out,args.shard,args.export)
