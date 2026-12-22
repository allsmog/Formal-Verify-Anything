import test from 'node:test';
import assert from 'node:assert/strict';
import { matchFiniteProfile } from '../src/review/capabilities.mjs';
import { BUILD, buildContract, buildSubject, buildRequest } from '../src/review/requests.mjs';
import { evaluateClaim, combineDecisions } from '../src/review/policy.mjs';
import { digestObject } from '../src/review/canonical.mjs';
import invariant from '../../examples/queue/base/queue.invariant.json' with { type: 'json' };

const contract = buildContract(invariant);
const subject = buildSubject({repository:'example.queue',entry:'admission',modelSha256:'1'.repeat(64),closureSha256:'2'.repeat(64)});
const { requestSha256, objects } = buildRequest(contract,subject);
const bundle = {invariant,contract,subject,build:BUILD,requestSha256,requestObjects:objects};
test('finite replay refuses unsupported semantics and instructions before authorization', () => {
  assert.deepEqual(matchFiniteProfile(bundle),{ok:true});
  for (const change of [
    b=>{ b.contract.coverage='universal'; }, b=>{ b.contract.semantics='non-atomic'; },
    b=>{ b.requestObjects.binding.observation='capacity'; }, b=>{ b.build.checkerVersion='2'; },
    b=>{ b.requestObjects.providerLock.providerVersion='next'; }, b=>{ b.requestObjects.budget.maxStates++; },
    b=>{ b.requestObjects.budget.maxEdges--; }, b=>{ b.requestObjects.plan.fallbacks.push('other'); },
    b=>{ b.requestObjects.policy.requireApproval=false; }, b=>{ delete b.requestObjects.binding; }
  ]) {
    const altered=structuredClone(bundle);
    change(altered);
    assert.equal(matchFiniteProfile(altered).ok,false);
  }
});

function row(result, extra={}) {
  const receipt={requestSha256,result,gaps:[],basis:'exhaustion'};
  return {receipt,receiptSha256:digestObject(receipt),checkedHere:true,origin:'local',artifactsVerified:true,
    coverage:contract.coverage,scope:contract.scope,...extra};
}
const check = (evidence,options={}) => evaluateClaim({contract,contractSha256:digestObject(contract),targetSha256:requestSha256,
  approval:{status:'approved',reasons:[]},evidence,...options}).view;

test('only checked results of matching scope and known coverage can pass', () => {
  const success=row('established');
  assert.equal(check([success]).decision,'pass');
  for (const key of ['constructor','__proto__','toString','unrecognized',[]]) {
    assert.equal(check([{...success,coverage:key}]).decision,'hold');
    assert.equal(check([success],{requiredCoverage:key}).decision,'hold');
    assert.equal(combineDecisions([{required:true,view:{decision:key,reasons:[]}}]).decision,'hold');
  }
  for (const extra of [{scope:'program'},{checkedHere:'yes'},{artifactsVerified:1},{coverage:'bounded'}])
    assert.equal(check([row('established',extra)]).decision,'hold');
  assert.equal(check([success],{requiredCoverage:'universal'}).decision,'hold');
  for (const state of ['timeout','cancelled','malformed','inconclusive','unsupported'])
    assert.equal(check([row(state)]).decision,'hold');
  assert.equal(check([success],{targetSha256:'0'.repeat(64)}).decision,'hold');
  for (const cases of [[success,row('refuted')],[row('refuted'),success]]) {
    const verdict=check(cases);
    assert.equal(verdict.decision,'disputed');
    assert.equal(new Set(verdict.evidence).size,2);
  }
});
