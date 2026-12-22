import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import manifest from '../release.json' with { type:'json' };

test('product and protocol versions agree across review CLI and packaged metadata', () => {
  const run = (...args) => execFileSync(process.execPath, args, {cwd:new URL('../../',import.meta.url),encoding:'utf8'});
  assert.match(run('formal/scripts/release-check.mjs'),/Consistent local metadata/);
  assert.deepEqual(JSON.parse(run('bin/fva.mjs','--version','--json')),manifest);
  const line = run('bin/fva.mjs','--version');
  for (const value of [manifest.product,manifest.channel,manifest.protocols.cli,manifest.protocols.bundle])
    assert.ok(line.includes(value));
});
