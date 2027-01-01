import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Must run before the dynamic server import below: `node:sqlite` is loaded at
// module scope there, and an import statement would hoist above this guard.
import { assertRuntime } from './src/server/boot/assert-runtime';

assertRuntime();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const distServerPath = path.resolve(__dirname, 'dist', 'server.mjs');

// Local runs (`npm run dev`) have no platform env injection. Load the standard
// dotenv files without overriding variables already set by the shell or host.
if (typeof process.loadEnvFile === 'function') {
  for (const file of ['.env.development.local', '.env.local', '.env']) {
    const fullPath = path.resolve(__dirname, file);
    if (!fs.existsSync(fullPath)) continue;
    try {
      process.loadEnvFile(fullPath);
    } catch {
      // A malformed env file is reported by the shell tooling; the server still starts.
    }
  }
}

const isProduction =
  process.env.NODE_ENV === 'production' &&
  fs.existsSync(distServerPath);

if (isProduction) {
  // Production deployment rollout: execute pre-bundled server
  await import(distServerPath);
} else {
  // Local development runtime (e.g. `npm run dev` with tsx): execute TypeScript server
  await import('./src/server/main.ts');
}
