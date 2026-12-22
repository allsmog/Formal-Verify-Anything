import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {check, explain} from '../src/review/service.mjs';
import {runReviewCli} from '../src/review/cli.mjs';
import {tracePage} from '../src/review/trace-page.mjs';

test('keyboard report shows the changed dependency, recorded trace and assumptions as inert text', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(),'fva-trace-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const bundle = path.join(root,'receipt');
  const cwd = fileURLToPath(new URL('../../examples/queue/',import.meta.url));
  const result = await check({target:'./edited',contract:'./base',out:bundle,cwd});
  let page='';
  const io={cwd,stdout:s=>{ page+=s; },stderr:()=>{}};
  assert.equal(await runReviewCli(['trace',bundle,'--against','./base'],io),0);
  for (const text of ['queue.model.json','guard changed','atomic check','<td>6</td>',result.base.receiptSha256])
    assert.ok(page.includes(text),text);
  for (const target of page.matchAll(/href="#(\w+)"/g)) assert.ok(page.includes('id="'+target[1]+'"'));
  const plain = await explain({bundle,cwd});
  plain.contract.question = '<script>alert(1)</script>';
  assert.doesNotMatch(tracePage(plain),/<script|<iframe|<img/i);
  assert.match(tracePage(plain),/&lt;script&gt;/);
});
