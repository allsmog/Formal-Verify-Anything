// Trusted driver, local objects only. Never check out or execute candidate code.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { compare } from '../review/service.mjs';
import { reviewSummary } from './pr.mjs';

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const part = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const maxBytes = 1024 * 1024;

export function revisionFiles(repo, id, subdir) {
  if (!oid.test(id) || typeof subdir !== 'string' || subdir.length > 240 ||
      !subdir.split('/').every(p => part.test(p))) throw new Error('Invalid pinned input');
  const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: repo, timeout: 5000, maxBuffer: maxBytes, stdio: ['ignore','pipe','pipe'],
    env: { PATH: process.env.PATH, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' }
  });
  if (git('cat-file','-t',id).toString().trim() !== 'commit') throw new Error('Expected a commit');
  const records = git('ls-tree','-z',id + ':' + subdir).toString().split('\0');
  if (records.pop() !== '' || !records.length || records.length > 16) throw new Error('Unsupported directory');
  const names = new Set();
  let total = 0;
  return records.map(record => {
    const match = /^100644 blob ([a-f0-9]+)\t([A-Za-z0-9_.-]+\.json)$/.exec(record);
    if (!match || !oid.test(match[1]) || !part.test(match[2]) || names.has(match[2].toLowerCase()))
      throw new Error('Only distinct regular JSON inputs are supported');
    names.add(match[2].toLowerCase());
    const bytes = git('cat-file','blob',match[1]);
    if ((total += bytes.length) > maxBytes) throw new Error('Input exceeds one MiB');
    return [match[2], bytes];
  });
}

export async function revisionSummary({repo, subdir, base, baseId, headId, expectedRequest, trustDir}) {
  const root = await mkdtemp(path.join(os.tmpdir(),'fva-revision-'));
  try {
    for (const [name, id] of [['base',baseId],['head',headId]]) {
      const dir = path.join(root,name);
      await mkdir(dir);
      for (const [file, bytes] of revisionFiles(repo,id,subdir))
        await writeFile(path.join(dir,file),bytes,{flag:'wx',mode:0o600});
    }
    const initial = await compare({base,against:path.join(root,'base'),trustDir});
    if (!initial.base.receiptSha256 || initial.freshness !== 'current')
      throw new Error('Protected receipt does not cover base revision');
    const report = await reviewSummary({base,head:path.join(root,'head'),baseId,headId,expectedRequest,trustDir});
    report.markdown += '\nInput source verified against the two local Git objects. No merge result tested.\n';
    return report;
  } finally {
    await rm(root,{recursive:true,force:true});
  }
}
