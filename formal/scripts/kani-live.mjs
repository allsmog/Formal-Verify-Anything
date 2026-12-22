// Explicit local experiment. No project, path or harness from a receipt runs here.
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateHarness } from '../src/providers/kani/harness.mjs';
import { assessKaniRun, compareSettings } from '../src/providers/kani/replay.mjs';
import { runFiniteOracle } from '../src/providers/kani/oracle.mjs';
import { runStage } from '../../workers/anneal-linux/native-exec.mjs';
import { builtinSpec, withSettings } from '../../workers/kani/fixtures.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
const settings = { kaniVersion:'0.68.0', target:'aarch64-apple-darwin',
  rustToolchain:'nightly-2026-08-21', panicStrategy:'abort', edition:'2021', overflow:'panic', optLevel:'0' };
const args = ['lib.rs', '-Z', 'concrete-playback', '--concrete-playback', 'print'];
const env = Object.fromEntries(['PATH', 'DYLD_LIBRARY_PATH', 'RUSTUP_HOME', 'RUSTUP_TOOLCHAIN', 'CARGO_HOME',
  'TMPDIR', 'SDKROOT', 'DEVELOPER_DIR'].filter(key => process.env[key]).map(key => [key, process.env[key]]));
const root = mkdtempSync(join(tmpdir(), 'fva-kani-'));
// Each program gets its own process group, so a timeout also stops the solver Kani
// started. Ctrl-C no longer reaches that group by itself and is forwarded here.
const interrupted = new AbortController();
process.once('uncaughtException', error => {
  rmSync(root, { recursive: true, force: true });
  console.error(process.env.FVA_DEBUG ? error.stack : error.message);
  process.exit(1);
});
for (const name of ['SIGINT','SIGTERM']) process.once(name, () => interrupted.abort());
async function invoke(program, argv, extra = {}, codes = [0]) {
  const p = await runStage({file:program, args:argv, cwd:root, env:{...env, HOME:root, ...extra}, wallMs:60000,
    signal:interrupted.signal});
  const stdout=p.stdout.toString('utf8'), stderr=p.stderr.toString('utf8');
  if (p.spawnError || p.stopped || p.signal || !codes.includes(p.exitCode)) throw new Error(
    [program, p.spawnError, p.stopped, p.signal, p.exitCode, stderr.slice(-800)].join(' '));
  return {status:p.exitCode, stdout, stderr};
}

// Compile only the fixed local source. Playback values enter as decimal argv,
// never Rust expressions or imported playback source.
async function compiledPlayback(source, id, replay) {
  const clamp = id.startsWith('clamp-');
  const overflow = id==='midpoint-plain';
  const main = overflow ?
    'std::panic::set_hook(Box::new(|info| { if info.to_string().contains("attempt to add with overflow") { println!("overflow"); std::process::exit(0); } })); let mut it = std::env::args().skip(1); let a:u8=it.next().unwrap().parse().unwrap(); let b:u8=it.next().unwrap().parse().unwrap(); assert!(a<=b); println!("{}", midpoint(a,b));' : clamp ?
    'let x: i8 = std::env::args().nth(1).unwrap().parse().unwrap(); println!("{} {}", clamp(x), x.clamp(0,100));' :
    'let mut it = std::env::args().skip(1); let a:u8=it.next().unwrap().parse().unwrap(); let b:u8=it.next().unwrap().parse().unwrap(); assert!(a<=b); println!("{} {}", midpoint(a,b), (a as u16+b as u16)/2);';
  writeFileSync(join(root,'check.rs'), source+'\nfn main() { '+main+' }\n');
  await invoke('rustc',['check.rs','--edition=2021','-C','overflow-checks=yes','-C','opt-level=0','-C','panic=abort','-o','check']);
  const observed = await invoke(join(root,'check'), replay.observations.map(x=>x.value), {}, [0]);
  if (overflow) return {observed:observed.stdout.trim(),confirmed:observed.stdout.trim()==='overflow'
    && replay.observed.outcome==='panic'};
  const parts=observed.stdout.trim().split(' ');
  const valid = observed.status===0 && parts.length===2 && parts.every(x=>/^-?\d+$/.test(x))
    && parts[0]!==parts[1] && parts[0]===replay.observed.result;
  return {observed:parts, confirmed:valid};
}

async function measure(id, optLevel = '0') {
  const spec=withSettings(builtinSpec(id), {...settings,optLevel});
  const h=generateHarness(spec);
  const source=h.files.find(x=>x.path==='src/lib.rs');
  writeFileSync(join(root,'lib.rs'), source.text);
  const flags='--edition=2021 -C overflow-checks=yes -C opt-level='+optLevel+' -C panic=abort';
  const result=await invoke('kani-driver',args,{RUSTFLAGS:flags},[0,1]);
  const a=assessKaniRun({spec,run:{specSha256:h.specSha256,argv:['kani-driver',...args],
    settings:spec.settings,exitCode:result.status,output:result.stdout}});
  const oracle=runFiniteOracle(h.typed,spec.settings.overflow);
  const compiled=a.status==='counterexample-replayed' ? await compiledPlayback(source.text,id,a.replay) : null;
  const agrees=oracle.status==='completed' && (oracle.failures===0
    ? a.status==='bounded-result' && result.status===0
    : a.status==='counterexample-replayed' && result.status===1 && compiled?.confirmed===true);
  return {id, settings:spec.settings, specSha256:h.specSha256, sourceSha256:source.sha256, argv:args, flags,
    exit:result.status, stdoutSha256:digest(result.stdout),stderrSha256:digest(result.stderr),
    status:a.status, reasons:a.reasons.slice(0,8), replay:a.replay, compiled, oracle, agrees};
}
try {
  if (process.argv.length!==2) throw new Error('kani-live.mjs runs the fixed local corpus only');
  const version=(await invoke('kani-driver',['--version'])).stdout.trim();
  const rustc=(await invoke('rustc',['-vV'])).stdout.trim();
  if (version!=='Kani Rust Verifier 0.68.0 (standalone)\nCBMC 6.11.0'
    || !rustc.includes('host: '+settings.target) || !rustc.includes('commit-hash: 8925ea358')
    || process.env.RUSTUP_TOOLCHAIN!==settings.rustToolchain+'-'+settings.target)
    throw new Error('Unrecognized native pilot toolchain');
  const results=[];
  for (const id of ['clamp-i8-cap100','clamp-i8-cap99','midpoint-widened','midpoint-wrapping','midpoint-plain']) results.push(await measure(id));
  const base=results[0], changed=await measure(base.id,'1');
  const stale=base.sourceSha256===changed.sourceSha256 && base.specSha256!==changed.specSha256
    && !compareSettings(base.settings,changed.settings).match;
  const passed=stale && changed.agrees && results.every(x=>x.agrees);
  console.log(JSON.stringify({format:'fva.local-kani/1',version,rustc,results,changed,stale,passed,
    promotable:false,scope:'Fixed arithmetic harnesses, local toolchain only'},null,2));
  if (!passed) process.exitCode=1;
} finally { rmSync(root,{recursive:true,force:true}); }
