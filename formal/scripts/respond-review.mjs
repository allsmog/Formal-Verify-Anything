// A request is data. The operator supplies both local paths independently.
// Never infer a source location, provider, approval, code or command from JSON.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { parseStrictJson, SHA_PATTERN, sha256Hex } from '../src/review/canonical.mjs';
import { check, compare } from '../src/review/service.mjs';

async function readRequest(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    const bytes = Buffer.alloc(16385);
    if (!stat.isFile() || stat.size > 16384) throw new Error('Expected a small regular request file');
    const {bytesRead} = await handle.read(bytes);
    if (bytesRead !== stat.size) throw new Error('Request changed or incomplete');
    return bytes.subarray(0,bytesRead);
  } finally { await handle.close(); }
}

async function main([file,base,target,...extra]) {
  if (!file || !target || extra.length) throw new Error('Usage: respond-review.mjs REQUEST BASE TARGET');
  const raw = await readRequest(file);
  const q = parseStrictJson(raw);
  if (!q || Object.keys(q).sort().join()!=='contractSha256,format,propertyId,questionId,requestSha256'
      || q.format!=='kuzushi.fva-request/1' || typeof q.questionId!=='string'
      || !/^[A-Za-z0-9_.-]{1,128}$/.test(q.questionId) || typeof q.propertyId!=='string'
      || ![q.contractSha256,q.requestSha256].every(x=>typeof x==='string' && SHA_PATTERN.test(x)))
    throw new Error('Invalid model request');
  const binding = await compare({base,against:target});
  if (binding.headRequestSha256!==q.requestSha256 || binding.contract.contractSha256!==q.contractSha256
      || binding.contract.propertyId!==q.propertyId || binding.unresolved.length || binding.contract.scope!=='model')
    throw new Error('Target or base contract changed. Refresh the request.');
  const answer = await check({target, contract:base});
  if (answer.base.requestSha256!==q.requestSha256 || answer.base.contractSha256!==q.contractSha256
      || answer.contract.propertyId!==q.propertyId || answer.target.unresolved.length)
    throw new Error('Request changed during verification');
  const {result, basis, trace, receiptSha256, gaps} = answer.base;
  const {post, assumptions, exclusions, coverage, scope} = answer.contract;
  const response = JSON.stringify({format:'fva.kuzushi-response/1', requestFileSha256:sha256Hex(raw),
    request:q, result,basis,trace,receiptSha256,gaps,post,assumptions,exclusions,coverage,scope});
  if (Buffer.byteLength(response)>524287) throw new Error('Response exceeds reader limit');
  console.log(response);
}
main(process.argv.slice(2)).catch(err=>{console.error(err.message); process.exitCode=2;});
