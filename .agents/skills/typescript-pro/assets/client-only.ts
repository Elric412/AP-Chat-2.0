/**
 * client-only.ts — re-export the official `client-only` package marker.
 *
 * Place `import './client-only';` at the top of any module that uses browser-only
 * APIs (window, document, localStorage). Errors loudly if a server component
 * tries to import it.
 */

import 'client-only';
export {};
