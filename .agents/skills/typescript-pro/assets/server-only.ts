/**
 * server-only.ts — re-export the official `server-only` package marker.
 *
 * Place `import './server-only';` (or `import 'server-only';`) at the top of any
 * module that must NEVER be bundled into the client. The bundler errors loudly
 * when a client component imports it.
 *
 * Pair with `client-only.ts` for the symmetric reverse.
 */

import 'server-only';
export {};
