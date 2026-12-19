// Both paths consume models emitted from the candidate expression. They
// make no assertion about compiler correctness or other Rust code.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { EXAMPLE_SETTINGS } from '../workers/kani/fixtures.mjs';
import { validateSpec } from '../formal/src/providers/kani/harness.mjs';
import { compileHarness } from '../formal/src/providers/kani/oracle.mjs';
import { admitLeanFinal } from '../formal/src/providers/lean.mjs';
import { renderStandalone, validateProblem } from '../formal/src/guard.mjs';

const hash = x => createHash('sha256').update(x).digest('hex');
const [data, mode] = process.argv.slice(2);
assert.ok(data && ['finite','lean'].includes(mode));
const json = async file => JSON.parse(await readFile(join(data,file),'utf8'));
const programs = await json('cases.json');
assert.equal(programs.length,100);
assert.equal(new Set(programs.map(p => p.name)).size,100);

function crossCheck(p, rust) {
  const spec = validateSpec({
    kind: 'fva.kani.harness/1', id: p.name.replaceAll('_','-'),
    function: { name: 'subject', params: ['x','y'].map(name => ({ name, type:'u8' })), returns:'u64', body:p.ast },
    harness: { name:'check_subject', assume:[], unwind:1,
      property:{ op:'le', args:[{ var:'result' },{ lit:'65535',type:'u64' }] } },
    settings: EXAMPLE_SETTINGS,
  });
  assert.ok(spec.ok,JSON.stringify(spec.error));
  const check = compileHarness(spec.typed,'panic');
  const values = Buffer.alloc(2*65536);
  for (let i=0;i<65536;i++) {
    const r = check([BigInt(i >> 8),BigInt(i & 255)]);
    assert.equal(r.outcome,'pass',p.name + '/' + i);
    values.writeUInt16LE(Number(r.result),2*i);
  }
  assert.equal(hash(values),rust.wide,p.name);
  assert.equal(hash(p.rust),rust.source,p.name);
  const selected = [0,1,2,3].map(i => values.readUInt16LE(2*(256*p.grid[i >> 1] + p.grid[2+(i & 1)])));
  assert.deepEqual(selected, rust.observed);
  const mismatches = selected.filter((v,i) => p.expected[i] !== v).length;
  assert.equal(mismatches > 0, p.name.endsWith('-mutant'));
  return {name:p.name,source:rust.source,wide:rust.wide,points:65536,mismatches};
}

async function prove(p) {
  const problem = validateProblem({ id:'subject',statement:p.lean,imports:['Init'],opens:[] });
  const heartbeats = 500000;
  const source = renderStandalone(problem,'cases a <;> cases b <;> decide',heartbeats);
  const result = await admitLeanFinal({ problem, source, heartbeats },
    { projectRoot:process.cwd(),timeoutMs:120000 });
  const mutant = p.name.endsWith('-mutant');
  const check = result.checks[0];
  const rejected = result.disposition === 'REJECTED' && check?.exitCode === 1 &&
    !check.timedOut && !check.truncated && !check.stderr && check.stdout.includes('FVA_BOUND:subject') &&
    /decide.*(?:is false|proved.*false)/i.test(check.stdout);
  const admitted = result.disposition === 'ADMITTED' && result.checks.length === 2 &&
    result.checks.every(c => c.accepted && c.sourceUnchanged && c.audit?.statementBinding === 'lean-expr-v1');
  const ok = mutant ? rejected : admitted;
  if (!ok) console.error(p.name,result.reason,check?.stdout?.slice(0,1700),check?.stderr?.slice(0,400));
  return {name:p.name,source:hash(p.rust),proof:hash(source),status:result.disposition,ok,
    ms:result.checks.reduce((s,c)=>s+c.elapsedMs,0),checks:result.checks.length};
}

const run = mode === 'finite' ? await json('rust.json') : null;
let failures=0;
for (const [i,p] of programs.entries()) {
  const r = run ? crossCheck(p,run[i]) : await prove(p);
  if (r.ok === false) failures++;
  console.log('FVA ' + JSON.stringify(r));
}
if (failures) throw new Error(failures + ' unexpected outcomes');
