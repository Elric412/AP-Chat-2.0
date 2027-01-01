import { normalizeAndValidateToolCall, repairStatsSnapshot } from '../src/agent/validate';
import type { ToolDefinition } from '../src/types/tools';

const tools: ToolDefinition[] = [
  { name: 'read_file', description: 'r', requiresApproval: false, parameters: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } }, required: ['path'] } },
  { name: 'write_file', description: 'w', requiresApproval: false, parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
  { name: 'install_package', description: 'i', requiresApproval: false, parameters: { type: 'object', properties: { packages: { type: 'array', items: { type: 'string' } } }, required: ['packages'] } },
  { name: 'run_code', description: 'c', requiresApproval: false, parameters: { type: 'object', properties: { language: { type: 'string', enum: ['python', 'javascript'] }, code: { type: 'string' } }, required: ['language', 'code'] } },
];
const corpus: Array<{ name: string; tool: string; args: unknown; expectOk: boolean }> = [
  { name: 'valid read', tool: 'read_file', args: { path: 'a.txt' }, expectOk: true },
  { name: 'valid write json-string', tool: 'write_file', args: { path: 'p.json', content: '{"a":1}' }, expectOk: true },
  { name: 'null optional', tool: 'read_file', args: { path: 'a.txt', offset: null }, expectOk: true },
  { name: 'stringified array', tool: 'install_package', args: { packages: '["numpy"]' }, expectOk: true },
  { name: 'bare string', tool: 'install_package', args: { packages: 'numpy' }, expectOk: true },
  { name: 'degenerate link', tool: 'read_file', args: { path: '[notes.md](notes.md)' }, expectOk: true },
  { name: 'enum alias', tool: 'run_code', args: { language: 'py', code: 'print(1)' }, expectOk: true },
  { name: 'missing required', tool: 'run_code', args: { language: 'python' }, expectOk: false },
  { name: 'unknown tool', tool: 'nope_tool', args: {}, expectOk: false },
  { name: 'ambiguous bare', tool: 'install_package', args: { packages: 42 }, expectOk: false },
];
let ok = 0, repaired = 0, valid = 0;
for (const c of corpus) {
  const r = normalizeAndValidateToolCall({ toolName: c.tool, arguments: c.args }, tools);
  const pass = r.ok === c.expectOk;
  if (pass) ok++;
  if (r.ok && r.repairsApplied.length) repaired++;
  if (r.ok && !r.repairsApplied.length) valid++;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${c.name}: ok=${r.ok} status=${r.status} repairs=[${r.repairsApplied.join(',')}] errors=${r.errors.join(';')}`);
  if (c.name === 'valid write json-string' && r.canonicalCall.arguments.content !== '{"a":1}') console.log('  !! CORRUPTED valid content');
}
console.log(`\nscore ${ok}/${corpus.length}, repaired ${repaired}, valid-unchanged ${valid}`);
console.log('stats', JSON.stringify(repairStatsSnapshot(), null, 1));
