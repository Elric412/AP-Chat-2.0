/**
 * ContextBar
 *
 * Thin compatibility wrapper around the new `ContextMeter` component.
 * Preserves the exported symbol and live token budget contract.
 */

import { ContextMeter } from './ContextMeter';

export function ContextBar(): JSX.Element | null {
  return <ContextMeter />;
}

