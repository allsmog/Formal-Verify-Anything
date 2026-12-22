// Reinspect a pair of local, offline, extracted scalar records. Run from the FVA checkout.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { auditRetained, INVENTORY_KIND, isRetainedConsistent } from '../src/providers/anneal/inspect.mjs';
import { SCALAR_FIXTURE } from '../src/providers/anneal/schema.mjs';
import { assessReceiptBytes } from '../src/providers/anneal/read.mjs';
import { evaluateEditControl } from '../../workers/anneal/controls/edit-control.mjs';
import { parseStrictJson } from '../src/providers/anneal/json.mjs';
const parse = (bytes) => parseStrictJson(bytes.toString('utf8'));
const sha = (x) => createHash('sha256').update(x).digest('hex');
const root = process.argv[2];
if (process.argv.length !== 3) {
  console.error('Usage: node formal/scripts/check-anneal-pair.mjs RECORDS_ROOT');
  process.exit(64);
}
process.once('uncaughtException', (error) => {
  console.error(process.env.FVA_DEBUG ? error.stack : error.message);
  process.exit(1);
});
const results = [];
const captures = [];
const requests = [];
for (const trial of ['base', 'changed']) {
  const dir = join(root, trial);
  const read = (p) => readFile(join(dir, p));
  const receipt = await read('receipt.json');
  const assessment = assessReceiptBytes(receipt);
  const r = parse(receipt);
  const i = parse(await read('inspection.json'));
  assert.equal(assessment.decision, 'hold');
  assert.equal(r.elaboration_sandbox, 'linux_bwrap');
  assert.equal(
    sha(await read('artifacts/request.json')),
    'ce482591f470aaf737e1b36c1de5c5c75d0311d84ef543840e086bc2e8597ed6',
  );
  assert.equal(assessment.unknownFields.length, 0);
  assert.equal(i.receipt_sha256, sha(receipt));
  assert.equal(i.status, r.status);
  assert.equal(i.tainted, false);
  assert.deepEqual(i.unrecognized_fields, []);
  assert.deepEqual(i.invariant_violations, []);
  const captureBytes = await read('artifacts/capture/capture.json');
  const c = parse(captureBytes);
  const request = await read('artifacts/request.json');
  requests.push(sha(request));
  assert.equal(c.schema_version, 5);
  assert.equal(c.compiler.commit, 'f8a08b688cbe60acc386ed1fbd1b7cbaaf5576b1');
  assert.equal(c.configuration.target, 'x86_64-unknown-linux-gnu');
  assert.deepEqual(c.program.scope, { kind: 'selected_unit', roots: ['zero'] });
  assert.equal(c.program.mir_profile_version, 1);
  assert.equal(c.program.bodies.length, 1);
  const b = c.program.bodies[0];
  assert.equal(b.identity, 'rust-path-v1::zero');
  assert.equal(b.arg_count, 0);
  assert.equal(b.blocks.length, 1);
  const block = b.blocks[0];
  assert.deepEqual(block.terminator, { kind: 'ret' });
  assert.equal(block.statements.length, 1);
  const statement = block.statements[0];
  assert.equal(statement.kind, 'assign');
  assert.equal(statement.local, 0);
  assert.equal(statement.value.kind, 'use');
  const operand = statement.value.operand;
  assert.equal(operand.kind, 'constant');
  assert.deepEqual(operand.ty, { kind: 'int', width: 'i64', signed: false });
  const bits = trial === 'base' ? '0' : '1';
  assert.deepEqual(operand.lit, { kind: 'scalar', bits });
  const source = sha(await read('artifacts/rust/lib.rs'));
  assert.equal(
    source,
    trial === 'base' ? SCALAR_FIXTURE.inputs['lib.rs'] : SCALAR_FIXTURE.variantLibRs,
  );
  assert.deepEqual(c.source_files, [{ path: 'lib.rs', sha256: source, read_kind: 'text' }]);
  for (const f of ['Spec.lean', 'Proof.lean'])
    assert.equal(sha(await read('artifacts/authored/' + f)), SCALAR_FIXTURE.inputs[f]);
  // Removing the literal and the source digest must leave two identical captures.
  c.source_files[0].sha256 = null;
  operand.lit.bits = null;
  captures.push(c);
  const record = {
    trial,
    bits,
    source,
    receiptSha256: i.receipt_sha256,
    status: i.status,
    mode: r.elaboration_sandbox,
    policyViolations: i.policy_violations,
    artifacts: i.artifact_verification,
    localDecision: assessment.decision,
    blockers: assessment.blockers,
    captureSha256: sha(captureBytes),
  };
  if (trial === 'base') {
    assert.equal(r.status, 'selected_unit_verified');
    assert.deepEqual(r.scope, c.program.scope);
    assert.equal(r.capture_sha256, sha(captureBytes));
    assert.equal(r.request_sha256, sha(request));
    assert.deepEqual(i.policy_violations, []);
    assert.equal(i.artifact_verification.exact_match, true);
    assert.equal(r.audit.replay, true);
    // Independent replay must reproduce the reviewed virtual machine control.
    assert.equal(
      record.captureSha256,
      '1c215fe9ebed8fb7c5966b66ea09eaa17472ed3c9c8d49c992923c0e9b233b8f',
    );
    assert.equal(
      r.model_manifest_sha256,
      'b177c9e8b7f5a15bf7cbaa4dc18253e27f3b8486a2b2a48f87cae434517f1977',
    );
    assert.equal(
      sha(await read('artifacts/generated/Expected.lean')),
      '2972c989ec97a74d311842dac00dcf41dd9204e9535783c9d94d81cfd4ce52ee',
    );
    assert.equal(
      r.audit.expectedConeSha256,
      '2131ac961e5b6771f5240a52bb393c8f1f4fb550b6d8c1efdee451af8e007ff6',
    );
    assert.equal(
      r.audit.proofNdjsonSha256,
      '19248a46aae4bc2166dfbad21b3c4c4fb11b3d5c11c71ad6ec6d98adafd9ad2f',
    );
    assert.equal(r.audit.replayedDeclarations, 2006);
    assert.deepEqual(r.audit.kernelsPassed, ['con-ron']);
    assert.equal(i.artifact_verification.checked_files, 51);
    const modules = new Map(r.audit.sources.map((s) => [s.sourceSha256, s.module]));
    const files = [];
    async function visit(rel = '') {
      for (const d of await readdir(join(dir, rel), { withFileTypes: true })) {
        const path = join(rel, d.name);
        if (d.isDirectory()) {
          await visit(path);
          continue;
        }
        assert(d.isFile());
        const data = await read(path);
        const hash = sha(data);
        const entry = { path, sha256: hash, bytes: data.length, role: 'log' };
        if (path === 'receipt.json') entry.role = 'receipt';
        if (path === 'artifacts/request.json') entry.role = 'request-normalized';
        if (path === 'artifacts/capture/capture.json') entry.role = 'capture';
        if (path === 'artifacts/rust/lib.rs')
          Object.assign(entry, { role: 'source', relative_path: 'lib.rs' });
        if (path.endsWith('.lean') && modules.has(hash))
          Object.assign(entry, { role: 'lean-module', module: modules.get(hash) });
        files.push(entry);
      }
    }
    await visit();
    const inventory = { kind: INVENTORY_KIND, files };

    const audit = await auditRetained({
      receiptPath: join(dir, 'receipt.json'),
      artifactsRoot: dir,
      inventory,
    });
    record.strictRetained = {
      count: files.length,
      modules: modules.size,
      findings: audit.findings,
      decision: audit.decision,
    };
    // The decision is hold for a matching and for a mismatched tree alike.
    assert.ok(isRetainedConsistent(audit), JSON.stringify(audit.findings));
    record.auditMode = r.audit.auditMode;
    record.kernels = r.audit.kernelsPassed;
    record.replayed = r.audit.replayedDeclarations;
  } else {
    assert.equal(r.status, 'proof_failed');
    assert.equal(r.phase, 'audit');
    assert.match(r.hint, /Proof\.lean:20:56/);
    assert.match(r.detail, /Spec\.expectedReturn/);
    assert.equal(assessment.decoded, null);
    assert.equal(
      record.captureSha256,
      '4ac43fd6d1a9f6d44e14211f3ce761b1f07c928cbc795dd952316830961a269c',
    );
    assert.deepEqual(i.artifact_verification.failures, [
      'missing retained result.json required by --require-exact-artifacts',
    ]);
  }
  results.push(record);
}
assert.deepEqual(captures[0], captures[1]);
assert.equal(requests[0], requests[1]);
const base = Object.entries(SCALAR_FIXTURE.inputs).map(([name, sha256]) => ({ name, sha256 }));
const variant = base.map((f) => (f.name === 'lib.rs' ? { ...f, sha256: results[1].source } : f));
const oldEvidence = { subject: SCALAR_FIXTURE.inputs };
const behavior = {};
for (const record of results) {
  const observed = (await readFile(join(root, record.trial, 'observed'), 'utf8')).trim();
  behavior[record.trial === 'base' ? 'base' : 'variant'] = {
    compiled: true,
    captured: record.bits === observed,
    observed,
  };
}
const freshResult = parse(await readFile(join(root, 'changed', 'receipt.json')));
const { control } = evaluateEditControl({ base, variant, oldEvidence, freshResult, behavior });
assert.equal(control, 'expected-rejection-observed');
console.log(
  JSON.stringify(
    { matchingNormalizedRequests: true, control, behavior, results, promotable: false },
    null,
    2,
  ),
);
