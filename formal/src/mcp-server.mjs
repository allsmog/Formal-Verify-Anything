#!/usr/bin/env node
// Formal Verify Anything as an MCP server over stdio. The connected agent is the
// prover: it writes models and proofs, and these tools let Lean check them.
// MCP messages are newline-delimited JSON-RPC 2.0. Only stderr carries logs.
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { check, doctor, readModelTool, recordFinding, solve, verify, writeModelTool, PROJECT_ROOT } from './tools.mjs';

const SERVER = { name: 'formal-verify-anything', version: '0.4.0' };
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const problemSchema = {
  type: 'object', additionalProperties: false, required: ['id', 'statement'],
  description: 'One theorem. The statement is the full declaration through its type, without := or a proof.',
  properties: {
    id: { type: 'string', description: 'The theorem name, the same as in the statement.' },
    statement: { type: 'string', description: 'For example: theorem queue_respects_limit {limit : Nat} {q : Queue} (reach : Reachable limit q) : q.running ≤ limit' },
    imports: { type: 'array', items: { type: 'string' }, description: 'Init, Std, Mathlib modules, and FormalVerify.Models.<Name> modules that you wrote. Default: ["Mathlib"].' },
    opens: { type: 'array', items: { type: 'string' }, description: 'Namespaces to open, such as the namespace of your model.' },
  },
};
const proofSchema = { type: 'string', description: 'Tactic lines that follow ":= by", one tactic per line, without comments. Indent nested blocks with spaces.' };

const INSTRUCTIONS = `Formal Verify Anything gives you Lean 4 and Mathlib as a proof checker.
You write the model and the proofs. Lean decides. Nothing is verified until fva_verify returns VERIFIED.
Workflow: fva_doctor once; fva_write_model for a definitions-only Lean model of the code; fva_check to see goals and errors while you build a proof; fva_solve for easy goals; fva_verify for the final, audited result.
A failed search or a proof you cannot find says nothing about whether a claim is true. Report it as unproved.
For a suspected bug, prove a concrete counterexample, verify it with role "counterexample", then confirm it against the real code.
A counterexample receipt is evidence about the model only. Before you call anything a security finding, record it with fva_record_finding: the filing gate checks the attacker, the entry point, the configuration, the source of the claim, a harmless reproduction and prior reports.`;

const TOOLS = [
  { name: 'fva_doctor', description: 'Check that Lean, Mathlib and the FVA bridge are ready, and list the models that exist. Makes no changes.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} }, run: () => doctor() },
  { name: 'fva_write_model', description: 'Write or replace a definitions-only Lean model, FormalVerify/Models/<name>.lean, and build it. The model may hold inductive types, structures, def, abbrev, instance and deriving, with imports of Init, Std, Mathlib or other models. Theorems, axioms, sorry, #commands, macros and set_option are refused. Put the namespace FormalVerify.Models.<name> around the definitions, and give each definition a doc comment that names the source file and lines it models.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['name', 'source'], properties: {
      name: { type: 'string', description: 'A capitalized identifier, such as ConcurrencyQueue.' },
      source: { type: 'string', description: 'The complete Lean source of the model.' } } },
    run: args => writeModelTool(args) },
  { name: 'fva_read_model', description: 'Read back a model that exists, with its sha256.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string' } } },
    run: args => readModelTool(args) },
  { name: 'fva_check', description: 'Elaborate a theorem with a partial or complete proof. Returns OPEN with the remaining goals, CLOSED when no goals remain, or ERROR with messages located by proof line. Send an empty proof to see the initial goal. This is exploration only and never counts as verification.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['problem'], properties: {
      problem: problemSchema, proof: proofSchema,
      heartbeats: { type: 'integer', description: 'Lean heartbeat limit. Default 400000.' } } },
    run: args => check(args) },
  { name: 'fva_solve', description: 'Run the built-in bounded tactic search on a theorem. It uses no model and solves easy goals, such as concrete computations. A failure means only that the search ran out of budget.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['problem'], properties: {
      problem: problemSchema, maxCompilerCalls: { type: 'integer', description: 'Default 48.' } } },
    run: args => solve(args) },
  { name: 'fva_verify', description: 'The final gate. Compiles the standalone theorem and proof twice in fresh Lean processes, refuses sorry, new axioms and escapes, and audits the kernel dependencies. Writes a receipt. Only a VERIFIED result may be reported as proved.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['problem', 'proof'], properties: {
      problem: problemSchema, proof: proofSchema,
      heartbeats: { type: 'integer', description: 'Lean heartbeat limit. Default 400000.' },
      exportDir: { type: 'string', description: 'Optional absolute directory. The proof, receipt and models are copied to <exportDir>/<id>/.' },
      role: { type: 'string', enum: ['property', 'counterexample'], description: 'property (default): the theorem states that the code keeps a rule. counterexample: the theorem shows the model breaking a rule. A counterexample receipt is marked model-only evidence.' } } },
    run: args => verify(args) },
  { name: 'fva_record_finding', description: 'Record a suspected security finding and run the filing gate. The gate needs the attacker and what that attacker can already do, the entry point and the input type it delivers, who controls each configuration precondition, where the broken claim comes from, the evidence for the path from the entry point, a harmless reproduction against the real code, and the prior reports searched. It returns FILEABLE or HELD with a classification (OUT_OF_THREAT_MODEL, CONFIG_DEPENDENT, UNREACHABLE_INPUT, HARDENING, NEEDS_REPRODUCTION, NEEDS_PRIOR_ART_CHECK, POSSIBLE_DUPLICATE, NO_COUNTEREXAMPLE) and writes <exportDir>/findings/<id>.json. See the skill reference security.md for every field.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['finding', 'exportDir'], properties: {
      finding: { type: 'object', description: 'The finding record: id, title, claim {text, source {kind, reference, quote}}, threatModel {attacker, attackerIsOperator, entryPoint, inputType, baseline, gain, exceedsBaseline, vendorThreatModel}, configuration {defaultConfiguration, preconditions [{setting, value, controlledBy: attacker|default|license|normal-use|operator|admin}]}, reachability {path, inputDomainMatchesEntryPoint, evidence}, counterexampleReceipts [paths relative to exportDir], reproduction {level, benign, command, expected, observed, environment}, priorArt {searched, matches}.' },
      exportDir: { type: 'string', description: 'The absolute directory that holds the exported receipts. The record is written to <exportDir>/findings/<id>.json.' } } },
    run: args => recordFinding(args) },
];

const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const log = text => process.stderr.write(`[fva-mcp] ${text}\n`);

async function handle(message) {
  const { id, method, params } = message;
  const reply = result => { if (id !== undefined) send({ jsonrpc: '2.0', id, result }); };
  const fail = (code, text) => { if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code, message: text } }); };
  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion;
      return reply({ protocolVersion: PROTOCOLS.includes(requested) ? requested : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } }, serverInfo: SERVER, instructions: INSTRUCTIONS });
    }
    case 'ping': return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case 'tools/call': {
      const tool = TOOLS.find(t => t.name === params?.name);
      if (!tool) return fail(-32602, `Unknown tool: ${params?.name}`);
      try {
        // A REJECTED proof or a Lean ERROR is a normal answer from the checker, so isError stays false.
        const result = await tool.run(params.arguments ?? {});
        return reply({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result, isError: false });
      } catch (error) {
        // Guard refusals and invalid input are tool results the agent can act on, not protocol errors.
        return reply({ content: [{ type: 'text', text: JSON.stringify({ status: 'REFUSED', reason: error.message, code: error.code ?? null }) }],
          isError: true });
      }
    }
    default:
      if (method?.startsWith('notifications/')) return undefined;
      return fail(-32601, `Method not found: ${method}`);
  }
}

export function serve() {
  log(`serving ${SERVER.name} ${SERVER.version} for ${PROJECT_ROOT}`);
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  // Lean work is CPU-bound, so calls run one at a time in arrival order.
  let queue = Promise.resolve();
  input.on('line', line => {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); }
    catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    queue = queue.then(() => handle(message)).catch(error => log(error.stack ?? String(error)));
  });
  input.on('close', () => { queue.then(() => process.exit(0)); });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) serve();
