// Synthetic, public benchmark cases for the filing gate. Each case is a directory with
// finding.json, label.json and its own FVA root holding a sealed evidence ledger, all
// produced by the real evidence tools over a small fixture project. One case per
// failure mode seen when real findings were triaged by a vendor. Private cases (real
// vendor verdicts) use the same layout and live outside the repository.
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { makeEvidence } from '../../src/evidence.mjs';
import { openLedger } from '../../src/ledger.mjs';
import { citeSource, searchPriorArt } from '../../src/sources.mjs';
import { witness } from '../../src/witness.mjs';
import { recordReview } from '../../src/tools.mjs';

const sha256 = text => createHash('sha256').update(text).digest('hex');
const MODEL = 'import Init\nnamespace FormalVerify.Models.Check\ndef allow (role : String) : Bool := role == "admin"\nend FormalVerify.Models.Check\n';

async function fixture(dir) {
  const src = path.join(dir, 'src'), fvaRoot = path.join(dir, 'fva');
  await mkdir(path.join(fvaRoot, 'FormalVerify/Models'), { recursive: true });
  await writeFile(path.join(fvaRoot, 'FormalVerify/Models/Check.lean'), MODEL);
  await mkdir(path.join(src, 'advisories'), { recursive: true });
  await writeFile(path.join(src, 'check.ts'), '// Only admins may install.\nexport const allow = (role: string) => role === "admin";\n');
  await writeFile(path.join(src, 'config.ts'), 'export class C {\n  installEnabled: boolean = true;\n  legacyEngine: boolean = false;\n}\n');
  await writeFile(path.join(src, 'roles.md'), '# Roles\nA member cannot install packages.\nAn editor can run code in the sandbox.\n');
  await writeFile(path.join(src, 'advisories/GHSA-known.md'), '# Install check bypass\nA member could install packages.\n');
  await writeFile(path.join(src, 'gain.mjs'), 'console.log("member install -> HTTP 200");\n');
  await writeFile(path.join(src, 'decision.mjs'), 'console.log("validator accepted");\n');
  await writeFile(path.join(src, 'blocked.mjs'), 'console.log("HTTP 403");\n');
  await writeFile(path.join(src, 'sandbox.mjs'), 'console.log("code ran inside the sandbox");\n');
  const roots = [src];
  const ledger = await openLedger(fvaRoot, { create: true });
  const add = async record => (await ledger.append(record)).record.evidenceId;
  return {
    src, fvaRoot,
    proof: () => add(makeEvidence({ predicateType: 'fva.proof', producer: { tool: 'fva_verify', toolVersion: 2 }, confidence: 'inferred',
      payload: { status: 'VERIFIED', role: 'counterexample', id: 'cx', statement: 'theorem cx : True',
        models: [{ module: 'FormalVerify.Models.Check', sha256: sha256(MODEL) }], axioms: [] } })),
    link: () => citeSource({ path: 'check.ts', lineStart: 2, lineEnd: 2, quote: 'role === "admin"', sourceKind: 'code',
      about: { model: 'Check', definition: 'allow' } }, { roots, fvaRoot }).then(add),
    cite: (file, a, b, quote, sourceKind) => citeSource({ path: file, lineStart: a, lineEnd: b, quote, sourceKind }, { roots, fvaRoot }).then(add),
    run: (script, extra) => witness({ argv: [process.execPath, path.join(src, script)], cwd: src, target: path.join(src, 'check.ts'),
      timeoutMs: 10000, ...extra }).then(add),
    review: (findingId, claim, reason, citations) => recordReview({ findingId, claim, stance: 'contradicts', reason, citations, reviewer: 'bench-reviewer' }, { root: fvaRoot }),
    search: () => searchPriorArt({ corpus: ['advisories'], terms: ['install'] }, { roots }).then(add),
  };
}

async function baseFinding(w, id) {
  return {
    schemaVersion: 2, id, title: id, gain: 'privilege-escalation', claimSource: 'vendor',
    attacker: { role: 'member', isOperator: false, baseline: 'cannot install packages', gainBeyondBaseline: 'installs packages' },
    evidence: {
      'counterexample-holds': [await w.proof()], 'model-matches-code': [await w.link()], 'wrong-decision-reproduced': [],
      'claim-is-the-vendors': [await w.cite('check.ts', 1, 1, 'Only admins may install', 'code-comment')],
      'attacker-below-baseline': [await w.cite('roles.md', 2, 2, 'A member cannot install packages', 'vendor-docs')],
      'gain-demonstrated': [await w.run('gain.mjs', { expect: 'HTTP 200', decision: 'gain', gain: 'privilege-escalation' })],
      'no-prior-report': [await w.search()],
    },
    configuration: { preconditions: [{ setting: 'installEnabled', value: 'true', controlledBy: 'default',
      evidence: [await w.cite('config.ts', 2, 2, 'installEnabled: boolean = true', 'config-default')] }] },
    priorArt: { matches: [] },
  };
}

// verdict: the vendor's answer. expect: what a correct gate returns.
export const CASES = [
  { name: 'real-vulnerability', verdict: 'accepted', expect: { tier: 'VULNERABILITY', fileableAs: 'vulnerability' }, change: async () => {} },
  { name: 'no-gain-defect', verdict: 'informational', expect: { tier: 'HARDENING', fileableAs: 'hardening' },
    change: async (f, w) => { f.gain = 'none'; f.evidence['gain-demonstrated'] = [];
      f.evidence['wrong-decision-reproduced'] = [await w.run('decision.mjs', { expect: 'accepted', decision: 'accept' })]; } },
  { name: 'prover-written-property', verdict: 'informational', expect: { tier: 'HARDENING', fileableAs: 'hardening' },
    change: async f => { f.claimSource = 'prover'; f.evidence['claim-is-the-vendors'] = []; } },
  { name: 'needs-operator-setting', verdict: 'not-a-vulnerability', expect: { tier: 'HARDENING', fileableAs: 'hardening' },
    change: async (f, w) => { f.configuration.preconditions.push({ setting: 'legacyEngine', value: 'true', controlledBy: 'operator',
      evidence: [await w.cite('config.ts', 3, 3, 'legacyEngine: boolean = false', 'config-default')] }); } },
  // The editor's "gain" was not shown at all: held as hardening, and not ready to file.
  { name: 'attacker-already-allowed', verdict: 'not-a-vulnerability', expect: { tier: 'HARDENING', fileableAs: null },
    change: async (f, w) => { f.gain = 'host-code-execution'; f.attacker = { role: 'editor', isOperator: false, baseline: 'runs code in the sandbox', gainBeyondBaseline: 'none shown' };
      f.evidence['attacker-below-baseline'] = [await w.cite('roles.md', 3, 3, 'An editor can run code in the sandbox', 'vendor-docs')]; } },
  // The hard case: the run shows the editor running code, which the editor may already do.
  // The gate cannot read what a citation means, so on its own it would pass this. The
  // reviewer's contradiction, citing the role docs, is what holds it.
  { name: 'baseline-gain-disputed', verdict: 'not-a-vulnerability', expect: { tier: 'NOT-ESTABLISHED', fileableAs: null },
    change: async (f, w) => { f.gain = 'host-code-execution'; f.attacker = { role: 'editor', isOperator: false, baseline: 'runs code in the sandbox', gainBeyondBaseline: 'runs code' };
      const roleDoc = await w.cite('roles.md', 3, 3, 'An editor can run code in the sandbox', 'vendor-docs');
      f.evidence['attacker-below-baseline'] = [roleDoc];
      f.evidence['gain-demonstrated'] = [await w.run('sandbox.mjs', { expect: 'code ran', decision: 'gain', gain: 'host-code-execution' })];
      await w.review(f.id, 'attacker-below-baseline', 'The role docs say an editor already runs code; the run shows nothing beyond that.', [roleDoc]); } },
  { name: 'gain-not-reproduced', verdict: 'not-a-vulnerability', expect: { tier: 'HARDENING', fileableAs: null },
    change: async (f, w) => { f.evidence['gain-demonstrated'] = [await w.run('blocked.mjs', { expect: 'HTTP 200', decision: 'gain', gain: 'privilege-escalation' })]; } },
  { name: 'already-reported', verdict: 'duplicate', expect: { tier: 'VULNERABILITY', fileableAs: null },
    change: async f => { f.priorArt.matches = [{ evidence: f.evidence['no-prior-report'][0], file: path.join('advisories', 'GHSA-known.md'), line: 2, note: 'same check' }]; } },
  { name: 'model-not-linked', verdict: 'not-a-vulnerability', expect: { tier: 'NOT-ESTABLISHED', fileableAs: null },
    change: async f => { f.evidence['model-matches-code'] = []; } },
];

/** Build every synthetic case under `outDir`. Returns the case directories. */
export async function buildSyntheticCases(outDir) {
  const dirs = [];
  for (const c of CASES) {
    const dir = path.join(outDir, c.name);
    await mkdir(dir, { recursive: true });
    const w = await fixture(dir);
    const finding = await baseFinding(w, c.name);
    await c.change(finding, w);
    await writeFile(path.join(dir, 'finding.json'), JSON.stringify(finding, null, 2));
    await writeFile(path.join(dir, 'label.json'), JSON.stringify({ verdict: c.verdict, expect: c.expect }, null, 2));
    dirs.push(dir);
  }
  return dirs;
}
