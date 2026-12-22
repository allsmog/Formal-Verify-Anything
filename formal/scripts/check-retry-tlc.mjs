#!/usr/bin/env node
// Optional independent pilot. Accept only the pinned TLC release and
// freshly generated built-in models. Never execute a supplied specification.
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runPilot } from '../src/experiments/finite/run.mjs';
import { readRegularFile } from '../src/review/scope.mjs';

const pin = 'b6cd3c359d6b9f5ee8af6699fb8e0e87606cbbff644954fbe79fd8f4b68da6f7';
async function compare(jarPath) {
  const {bytes} = await readRegularFile(jarPath, 4515105, 'TLC');
  if (createHash('sha256').update(bytes).digest('hex') !== pin) throw new Error('Unsupported TLC build');
  const root = await mkdtemp(path.join(os.tmpdir(), 'fva-tlc-'));
  try {
    const jar = path.join(root, 'tla2tools.jar');
    await writeFile(jar, bytes, {flag:'wx',mode:0o400});
    const pilot = runPilot();
    const observations = [];
    for (const {name,tla,cfg,manifest} of pilot.exports) {
      const dir = path.join(root, name);
      await mkdir(dir);
      await writeFile(path.join(dir,'FvaRetry.tla'),tla,{flag:'wx'});
      await writeFile(path.join(dir,'FvaRetry.cfg'),cfg,{flag:'wx'});
      const child = spawnSync('java', ['-Xmx256m','-XX:+UseParallelGC','-Djava.io.tmpdir='+dir,
        '-Duser.home='+dir,'-cp',jar,'tlc2.TLC','-workers','1','-noGenerateSpecTE','FvaRetry'], {
        cwd:dir, timeout:30000, killSignal:'SIGKILL', maxBuffer:1024*1024, encoding:'utf8',
        env:{PATH:process.env.PATH,HOME:dir,TMPDIR:dir,LANG:'C'}
      });
      const expected = pilot.retry.find(row=>row.name===name);
      const output = child.stdout || '';
      let actual = 'inconclusive';
      if (!child.error && child.status === 0 && output.includes('Model checking completed. No error has been found.'))
        actual = 'established';
      if (!child.error && (expected.property === 'safety'
        ? child.status === 12 && output.includes('Invariant Safety is violated')
        : child.status === 13 && output.includes('Temporal property Progress was violated')))
        actual = 'refuted';
      observations.push({name,expected:expected.result,actual,agrees:actual===expected.result && actual!=='inconclusive',
        exit:child.status,scope:expected.scope,modelSha256:manifest.modelSha256,tlaSha256:manifest.tlaSha256,
        cfgSha256:manifest.cfgSha256,outputSha256:createHash('sha256').update(output).digest('hex')});
    }
    return {checker:'TLC',release:'1.8.0',jarSha256:pin,scope:'five built-in instances only',observations};
  } finally {await rm(root,{recursive:true,force:true});}
}

if (process.argv.length!==3) {
  console.error('Usage: node formal/scripts/check-retry-tlc.mjs /path/to/tla2tools.jar');
  process.exitCode=64;
} else {
  try {
    const report=await compare(process.argv[2]);
    console.log(JSON.stringify(report,null,2));
    if (report.observations.length!==5 || report.observations.some(row=>!row.agrees)) process.exitCode=1;
  } catch (error) {
    console.error(error.message);
    process.exitCode=2;
  }
}
