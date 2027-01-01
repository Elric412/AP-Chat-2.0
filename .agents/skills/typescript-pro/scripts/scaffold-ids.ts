/**
 * scaffold-ids — generate src/ids.ts with branded ID schemas + types.
 *
 * Usage:
 *   npx tsx scripts/scaffold-ids.ts                     # default: User, Order
 *   npx tsx scripts/scaffold-ids.ts User Order Invoice  # custom list
 *   npx tsx scripts/scaffold-ids.ts --out src/lib/ids.ts User
 *
 * Generates a self-contained ids module:
 *   - Zod-validated branded UUID schemas
 *   - Inferred branded types
 *   - Constructor functions
 */

import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const args = process.argv.slice(2);
let outPath = 'src/ids.ts';
const outFlag = args.indexOf('--out');
if (outFlag !== -1 && args[outFlag + 1]) {
  outPath = args[outFlag + 1]!;
  args.splice(outFlag, 2);
}

const names = args.length ? args : ['User', 'Order'];

const fields = names
  .map((name) => {
    const id = `${name}Id`;
    return `export const ${id}Schema = z.string().uuid().brand<'${id}'>();
export type ${id} = z.infer<typeof ${id}Schema>;
export const ${id} = (raw: unknown): ${id} => ${id}Schema.parse(raw);`;
  })
  .join('\n\n');

const content = `// Auto-scaffolded by scripts/scaffold-ids.ts. Customize as needed.
//
// Branded IDs prevent passing a UserId where an OrderId was expected.
// Use the constructor (e.g. UserId(raw)) at boundaries to validate format
// AND brand the value in one step.

import { z } from 'zod';

${fields}

// Specialized strings — uncomment as needed
// export const EmailSchema   = z.string().email().brand<'Email'>();
// export type  Email         = z.infer<typeof EmailSchema>;
// export const Email         = (raw: unknown): Email => EmailSchema.parse(raw);

// export const SlugSchema    = z.string().regex(/^[a-z0-9-]+$/).brand<'Slug'>();
// export type  Slug          = z.infer<typeof SlugSchema>;
// export const Slug          = (raw: unknown): Slug => SlugSchema.parse(raw);

// export const IsoDateSchema = z.string().datetime().brand<'IsoDate'>();
// export type  IsoDate       = z.infer<typeof IsoDateSchema>;
// export const IsoDate       = (raw: unknown): IsoDate => IsoDateSchema.parse(raw);
`;

const target = resolve(outPath);
if (existsSync(target)) {
  console.error(`✗ Refusing to overwrite ${target}. Pass --out <other> if intended.`);
  process.exit(1);
}

mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, content, 'utf8');

console.log(`✓ Wrote ${target} with ${names.length} branded ID(s): ${names.map(n => `${n}Id`).join(', ')}`);
console.log(`\nNext: import { UserId, OrderId } from '@/ids';`);
