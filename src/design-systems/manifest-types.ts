import type { DesignSystemSummary } from '../types/design-systems';

/** One bundled document in the generated manifest. */
export interface BundledDesignSystemEntry extends DesignSystemSummary {
  /** Key of the lazy raw import in the browser bundle. */
  moduleKey: string;
  bytes: number;
}
