import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compare } from '../src/review/service.mjs';
import { sha256Hex } from '../src/review/canonical.mjs';

test('external requests stay bound to the supplied model, property and exact bytes', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'fva-roundtrip-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'request.json');
  const script=fileURLToPath(new URL('../scripts/respond-review.mjs',import.meta.url));
  const root=fileURLToPath(new URL('../../examples/queue/',import.meta.url));
  const base=join(root,'base'), against=join(root,'edited');
  const comparison=await compare({base,against});
  const q={format:'kuzushi.fva-request/1',questionId:'Q-1',contractSha256:comparison.contract.contractSha256,
    requestSha256:comparison.headRequestSha256,propertyId:comparison.contract.propertyId};
  function invoke(text,target=against){
    writeFileSync(file,text);
    return JSON.parse(execFileSync(process.execPath,[script,file,base,target],{timeout:10000,stdio:'pipe'}));
  }
  const raw=JSON.stringify(q)+'\n', result=invoke(raw);
  assert.equal(result.requestFileSha256,sha256Hex(Buffer.from(raw)));
  assert.equal(result.result,'refuted');
  assert.equal(result.trace.final,6);
  assert.deepEqual(result.request,q);
  assert.throws(()=>invoke(raw,base));
  assert.throws(()=>invoke(JSON.stringify({...q,command:'unexpected'})));
  assert.throws(()=>invoke(raw.replace('{','{"questionId":"Q-1",')));
  assert.throws(()=>invoke(JSON.stringify({...q,propertyId:'another.property'})));
  assert.throws(()=>invoke(JSON.stringify({...q,contractSha256:'1'.repeat(64)})));
});
