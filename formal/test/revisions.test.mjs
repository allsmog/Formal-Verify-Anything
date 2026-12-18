import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { revisionFiles, revisionSummary } from '../src/reports/revisions.mjs';
import { check, approve } from '../src/review/service.mjs';

test('revision report uses frozen blobs, rejects a swapped base, modified guard and a symlink', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(),'fva-git-test-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  // Detached loose objects in a disposable object database. Never update a ref or index.
  const repo = path.join(root,'objects.git');
  const run = (args,input) => execFileSync('git',args,{cwd:root,input,encoding:'utf8',
    env:{PATH:process.env.PATH,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}}).trim();
  run(['init','-q','--bare','--template=',repo]);
  const git = (args,input) => run(['--git-dir='+repo,...args],input);
  const example = name => new URL('../../examples/queue/'+name+'/',import.meta.url);
  async function fixture(name,mode='100644') {
    const entries = [];
    for (const file of ['fva-review.json','queue.model.json','queue.invariant.json']) {
      const blob = git(['hash-object','-w','--stdin'],await readFile(new URL(file,example(name))));
      entries.push(mode+' blob '+blob+'\t'+file);
    }
    const tree = git(['mktree'],entries.join('\n')+'\n');
    const top = git(['mktree'],'040000 tree '+tree+'\tqueue\n');
    const actor = 'Test <fixture@example.invalid> 1700000000 +0000';
    return git(['hash-object','-t','commit','-w','--stdin'],'tree '+top+'\nauthor '+actor+'\ncommitter '+actor+'\n\nfixture\n');
  }
  const baseId = await fixture('base');
  const edited = await fixture('weakened');
  assert.throws(() => revisionFiles(repo,baseId,'../queue'));
  assert.throws(() => revisionFiles(repo,'HEAD','queue'));
  const linked = await fixture('base','120000');
  assert.throws(() => revisionFiles(repo,linked,'queue'));
  const base = path.join(root,'base'), trustDir = path.join(root,'trust');
  const target = fileURLToPath(example('base'));
  const original = await check({target,contract:target,out:base});
  await approve({bundle:base,reviewer:'test',confirm:original.base.contractSha256,trustDir});
  const params = {repo,subdir:'queue',base,baseId,headId:baseId,trustDir,expectedRequest:original.base.requestSha256};
  assert.equal((await revisionSummary(params)).decision,'pass');
  assert.notEqual((await revisionSummary({...params,headId:edited})).exitCode,0);
  await assert.rejects(revisionSummary({...params,baseId:edited}),/base revision/);
});
