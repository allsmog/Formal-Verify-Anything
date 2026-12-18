// Run from a trusted checkout. Only explicit --sync changes static version fields.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import manifest from '../release.json' with { type: 'json' };
import { BUNDLE_VERSION } from '../src/review/bundle.mjs';
import { PROVIDER_VERSION } from '../src/review/finite.mjs';
import { OUTPUT_VERSION } from '../src/review/service.mjs';
import { ANNEAL_PINS } from '../src/providers/anneal/schema.mjs';

const options = process.argv.slice(2);
assert.ok(!options.length || options.length === 1 && options[0] === '--sync');
const file = name => new URL('../../' + name, import.meta.url);
const read = name => readFile(file(name), 'utf8');
const json = async name => JSON.parse(await read(name));
for (const v of [manifest.product, manifest.plugin, manifest.package, manifest.server])
  assert.match(v, /^\d+\.\d+\.\d+$/);
assert.equal(manifest.protocols.cli, OUTPUT_VERSION);
assert.equal(manifest.protocols.bundle, BUNDLE_VERSION);
assert.equal(manifest.providers.finite.version, PROVIDER_VERSION);
for (const [k,v] of Object.entries(ANNEAL_PINS.research)) assert.equal(manifest.providers.anneal[k],v);
assert.equal((await read('lean-toolchain')).trim(),manifest.lean);
assert.equal((await read('.nvmrc')).trim(),manifest.node);
const lock = await json('formal/package-lock.json');
for (const item of [lock, lock.packages[''], await json('formal/package.json')])
  assert.equal(item.version,manifest.package);
const plugin = '.claude-plugin/plugin.json';
const citation = 'CITATION.cff';
if (options.length) {
  const meta = await json(plugin);
  meta.version = manifest.plugin;
  await writeFile(file(plugin), JSON.stringify(meta,null,2) + '\n');
  await writeFile(file(citation), (await read(citation)).replace(/^version: .+$/m, 'version: ' + manifest.product));
}
assert.equal((await json(plugin)).version,manifest.plugin);
assert.equal((await read(citation)).match(/^version: (.+)$/m)?.[1],manifest.product);
console.log('Consistent local metadata for ' + manifest.product + ' (' + manifest.channel + ')');
