"""Corpus and scoring invariants. Run with python3 -B matched50/test_suite.py."""
import ast
import json
import unittest
from collections import Counter

from generate import render, rows
from summarize import collect


class Corpus(unittest.TestCase):
    def test_pairs(self):
        programs = list(rows())
        self.assertEqual(len(programs), 100)
        self.assertEqual(sorted(Counter(p['group'] for _,p in programs).values()), [20]*5)
        for field in ['name','rust','rattle']:
            self.assertEqual(len({p[field] for _,p in programs}),100,field)
        # A min/max mutation can implement another case with a different grid.
        for variant in (programs[::2], programs[1::2]):
            self.assertEqual(len({p['expression'] for _,p in variant}),50)
        for (case,good), (other,bad) in zip(programs[::2], programs[1::2]):
            with self.subTest(name=case.name):
                self.assertIs(case,other)
                self.assertEqual(good['grid'],bad['grid'])
                self.assertEqual(good['expected'],bad['expected'])
                x0,x1,y0,y1 = case.grid
                self.assertNotEqual(x0,x1)
                self.assertNotEqual(y0,y1)
                self.assertEqual(good['expected'],[case.reference(x,y) for x in (x0,x1) for y in (y0,y1)])
                for p in (good,bad):
                    self.assertEqual(p['rust'].split(' {',1)[1],p['rattle'].split('\n{',1)[1])
                    self.assertIn('#![total]',p['rattle'])
                    self.assertIn('ensures { result ≡',p['rattle'])
                self.assertEqual(good['rattle'].split('\n{\n')[0],bad['rattle'].split('\n{\n')[0])
                self.assertEqual(good['lean'].rsplit(' = ',1)[1],bad['lean'].rsplit(' = ',1)[1])

    def test_reject_unsupported_expression(self):
        for expression in ['f(x)', 'x[1]', 'x ** y', 'x < y < 4']:
            with self.assertRaises((KeyError,ValueError)):
                render(ast.parse(expression,mode='eval').body,'rust',{'x':'x','y':'y'})


class LogParsing(unittest.TestCase):
    def test_exact_coverage(self):
        markers = ['FVA','FVA','NATIVE','RATTLE']
        lines = ['job\tstep\t2026-12-01T00:00:00Z '+tag+' '+json.dumps(
                 {'name':'sample',**({'wide':'vector'} if i==0 else {})}) for i,tag in enumerate(markers)]
        self.assertEqual(len(collect(lines,{'sample'})),4)
        for malformed in [lines[:-1], lines+lines[:1], lines+[lines[2].replace('sample','extra')]]:
            with self.assertRaises(ValueError):
                collect(malformed,{'sample'})


if __name__ == '__main__':
    unittest.main()
