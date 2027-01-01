#!/usr/bin/env node
/**
 * Design-system guard.
 *
 * Enforces one token namespace and one scale for colour, type, radius and
 * depth. Every failure here is the class of silent drift that produced the
 * light-theme regressions: a literal one node away from a themed value, a
 * var() pointing at a token that was never defined, or a fallback masking it.
 *
 * Rules (module CSS only — globals.css is the home of raw values):
 *  1. every var(--token) must be defined in globals.css or in the same file
 *  2. no var(--token, fallback) — fallbacks hide theme failures
 *  3. no hex / rgb / rgba / hsl / hsla literals (tokens or color-mix only)
 *  4. font-size must come from the type scale (or em / rem / % / clamp)
 *  5. border-radius must come from the radius scale
 *  6. z-index must come from the layer scale
 *
 * !important counts are reported as warnings so drift is visible in review.
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const SRC = path.join(root, 'src');
const GLOBALS = path.join(SRC, 'globals.css');

function cssFiles(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') cssFiles(p, acc);
    } else if (entry.name.endsWith('.css')) {
      acc.push(p);
    }
  }
  return acc;
}

const files = cssFiles(SRC);
const globals = fs.readFileSync(GLOBALS, 'utf8');
const globalTokens = new Set([...globals.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)].map((m) => m[1]));

// Custom properties a component sets from TSX at runtime, or that a library
// (Radix) injects. They are not theme tokens, so they may legitimately be
// referenced with a fallback; everything else must be a token from globals.css.
const RUNTIME_PROPS = [/^--m$/, /^--p$/, /^--i$/, /^--d$/, /^--n$/, /^--j$/, /^--wire-(?:top|left|width)$/, /^--radix-/];
const isRuntimeProp = (name) => RUNTIME_PROPS.some((re) => re.test(name));

const HEX_LITERAL = /#[0-9a-fA-F]{3,8}\b/;
const COLOR_FN = /\b(?:rgba?|hsla?)\(([^)]*)\)/g;

/**
 * A raw colour is a literal no token produced. `hsl(var(--color-text-1) / 0.06)`
 * derives from a token (the long-standing pattern for alpha overlays) and is
 * allowed; `hsl(150 55% 46%)` and `rgba(16, 185, 129, 0.6)` are not.
 */
function hasRawColour(value) {
  if (HEX_LITERAL.test(value)) return true;
  for (const m of value.matchAll(COLOR_FN)) {
    if (!m[1].includes('var(')) return true;
  }
  return false;
}

const VAR_REF = /var\(\s*(--[a-zA-Z0-9-]+)/g;
const FONT_OK = /^(var\(--text-[a-z0-9-]+\)|[\d.]+(?:em|rem|%)|clamp\(.+\)|inherit|unset|initial)$/;
const RADIUS_OK = /^(var\(--radius-[a-z0-9]+\)|0|50%|inherit|unset|initial|calc\(.+\))$/;

const errors = [];
const warnings = [];
let important = 0;

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

for (const file of files) {
  if (file === GLOBALS) continue;
  const rel = path.relative(root, file);
  const text = stripComments(fs.readFileSync(file, 'utf8'));
  const localTokens = new Set([...text.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)].map((m) => m[1]));

  const lineAt = (index) => text.slice(0, index).split('\n').length;
  const declaration = /([-a-zA-Z]+)\s*:\s*((?:[^;{}]|\([^)]*\))*)/g;
  let match;
  while ((match = declaration.exec(text))) {
    const [, prop, raw] = match;
    const at = `${rel}:${lineAt(match.index)}`;
    const value = raw.replace(/!important/g, '').trim();
    if (/!important/.test(raw)) important++;
    if (!value) continue;

    for (const ref of value.matchAll(VAR_REF)) {
      if (isRuntimeProp(ref[1])) continue;
      if (!globalTokens.has(ref[1]) && !localTokens.has(ref[1])) {
        errors.push(`${at}  undefined token ${ref[1]}`);
      }
    }

    if (!prop.startsWith('--')) {
      for (const ref of value.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)\s*,/g)) {
        if (!isRuntimeProp(ref[1])) {
          errors.push(`${at}  token fallback hides failures: ${value.slice(0, 60)}`);
          break;
        }
      }
    }

    if (hasRawColour(value) && !prop.startsWith('--')) {
      errors.push(`${at}  raw colour literal in ${prop}: ${value.slice(0, 60)}`);
    }

    if (prop === 'font-size' && !FONT_OK.test(value)) {
      errors.push(`${at}  off-scale font-size: ${value}`);
    }

    if (/^border(-[a-z]+)*-radius$/.test(prop) && !value.startsWith('calc(')) {
      for (const part of value.split(/\s+/).filter(Boolean)) {
        if (!RADIUS_OK.test(part)) errors.push(`${at}  off-scale radius: ${part}`);
      }
    }

    if (prop === 'z-index') {
      if (!/^(var\(--z-[a-z-]+\)|calc\(var\(--z-[a-z-]+\)[^)]*\)|\d+)$/.test(value)) {
        errors.push(`${at}  off-scale z-index: ${value}`);
      } else {
        const n = Number(value);
        if (!Number.isNaN(n) && (n < 0 || n > 3)) errors.push(`${at}  raw z-index: ${value}`);
      }
    }
  }
}

if (important > 0) {
  warnings.push(`${important} \`!important\` declarations remain in module CSS (review for spec wars).`);
}
for (const w of warnings) console.warn(`warn  ${w}`);

if (errors.length) {
  console.error(`\nDesign-system check failed with ${errors.length} problem(s):\n`);
  for (const e of errors) console.error(`  ${e}`);
  console.error('\nFix by using a token from src/globals.css. Add a new semantic token there');
  console.error('instead of a literal, and never add a var() fallback.\n');
  process.exit(1);
}

console.log(
  `Design system OK — ${files.length - 1} module stylesheets, ${globalTokens.size} tokens, 0 literals, 0 fallbacks.`
);
if (warnings.length) console.log(`(${warnings.length} advisory warning${warnings.length === 1 ? '' : 's'} above)`);
