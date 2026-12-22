#!/usr/bin/env node
// Local shim for the intended `fva` binary. No package name or registry is assumed.
// Usage: node bin/fva.mjs demo queue
import { main } from '../formal/src/cli.mjs';

main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
  process.stderr.write(`${JSON.stringify({ status: 'ERROR', code: error.code ?? 'invalid_invocation', message: error.message })}\n`);
  process.exitCode = 2;
});
