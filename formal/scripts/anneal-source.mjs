// Confirm reviewed bytes before using them. No upstream Cargo workspace or
// build script runs. A scalar behavior observation cannot qualify a proof.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { constants, closeSync, fstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SCALAR_FIXTURE } from '../src/providers/anneal/schema.mjs';
import { planScalarPilot, checkEditVariant } from '../src/providers/anneal/plan.mjs';

const locks={
  'trusted/toolchain-epoch-lock.json':'89f4f4471b864678c0463792ff317084069fd79ddd8bcd8b044bc23fdb89f9d1',
  'trusted/lean/foundation-lock.json':'1b5bc4f90fe40e230f9f3ef5918c14a760b0460211cf93579f1d7a4572fd760c',
  'trusted/lean/lean-toolchain':'ca5f1f601d34c49079e38d7e7041eb0f2a9c227fbc1df0f404820069a052330c',
  'Cargo.lock':'21797eccca1806144bb43d77e2afdf06a4bf156c6463e6327b12410cd7ae6c01',
  'flake.lock':'dc1fa460ac7721757d30e5c4bdd62edab26e5f6fb6c6434a2edf51408807228c',
};
if (process.argv.length!==3) { console.error('Usage: node formal/scripts/anneal-source.mjs PINNED_SOURCE_ROOT'); process.exit(64); }
process.once('uncaughtException', error => { console.error(process.env.FVA_DEBUG ? error.stack : error.message); process.exit(1); });
const root=resolve(process.argv[2]);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
function pinned(path, expected) {
  const fd=openSync(join(root,path),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const st=fstatSync(fd);
    if (!st.isFile() || st.size>4*1024*1024) throw new Error('Invalid pin file: '+path);
    const bytes=readFileSync(fd);
    if (sha(bytes)!==expected) throw new Error('Changed input: '+path);
    return bytes;
  } finally { closeSync(fd); }
}
for(const [file,hash] of Object.entries(locks)) pinned(file,hash);
const files=Object.fromEntries(Object.entries(SCALAR_FIXTURE.inputs).map(([name,hash])=>
  [name,pinned('trusted/cargo-anneal/assets/scalar/'+name,hash)]));
const inventory=entries=>Object.entries(entries).map(([name,data])=>({name,sha256:sha(data),root:'/input'}));
const edited=Buffer.from(files['lib.rs'].toString().replace('\n    0\n','\n    1\n'));
const base=inventory(files), variant=inventory({...files,'lib.rs':edited});
if (planScalarPilot({inputs:base}).status!=='planned' ||
    planScalarPilot({inputs:variant,variant:true}).status!=='planned' ||
    !checkEditVariant(base,variant).ok) throw new Error('Unapproved scalar or edit');
const cwd=mkdtempSync(join(tmpdir(),'fva-scalar-'));
const env=Object.fromEntries(['HOME','PATH','TMPDIR','RUSTUP_HOME','RUSTUP_TOOLCHAIN','SDKROOT']
  .filter(key=>process.env[key]).map(key=>[key,process.env[key]]));
const run=(file,args)=>execFileSync(file,args,{cwd,env,timeout:30000,maxBuffer:65536,encoding:'utf8'}).trim();
try {
  function observe(source,expect) {
    writeFileSync(join(cwd,'scalar.rs'),Buffer.concat([source,Buffer.from('\nfn main(){println!("{}", zero());}\n')]));
    run('rustc',['--edition=2021','scalar.rs','-o','observe']);
    const result=run(join(cwd,'observe'),[]);
    if (result!==String(expect)) throw new Error('Unexpected scalar observation');
    return Number(result);
  }
  const report={format:'fva.anneal.source-control/1',revision:SCALAR_FIXTURE.pin,locks,base,variant,
    stale:base.filter((v,i)=>v.sha256!==variant[i].sha256).map(v=>v.name),
    behavior:{rustc:run('rustc',['-vV']),base:observe(files['lib.rs'],0),variant:observe(edited,1)},
    nativeProof:'not-run',disposition:'hold',qualified:false};
  console.log(JSON.stringify(report,null,2));
} finally {rmSync(cwd,{recursive:true,force:true});}
