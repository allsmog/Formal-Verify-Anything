import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import os from 'node:os';
import path from 'node:path';

test('finite pilot exports only into a new directory', async t => {
  const temp=await mkdtemp(path.join(os.tmpdir(),'fva-export-'));
  t.after(()=>rm(temp,{recursive:true,force:true}));
  const out=path.join(temp,'export');
  const script=fileURLToPath(new URL('../src/experiments/finite/run.mjs',import.meta.url));
  const run=target=>spawnSync(process.execPath,[script,'--out',target],{timeout:15000});
  assert.equal(run(out).status,0);
  const file=path.join(out,'durable-at-most-once','FvaRetry.cfg');
  await writeFile(file,'preserve');
  assert.notEqual(run(out).status,0);
  const link=path.join(temp,'link');
  await symlink(out,link,'junction');
  assert.notEqual(run(link).status,0);
  assert.equal(await readFile(file,'utf8'),'preserve');
});
