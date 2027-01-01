/** Paged storage for oversized tool output (see `src/tools/spill.ts`). */

import { getDB } from './connection';

export interface ToolSpillRecord {
  id: string;
  text: string;
  createdAt: number;
}

export async function putToolSpill(id: string, text: string): Promise<void> {
  const db = await getDB();
  await db.put('tool_spills', { id, text, createdAt: Date.now() });
}

export async function getToolSpill(id: string): Promise<string | undefined> {
  const db = await getDB();
  const record = await db.get('tool_spills', id) as ToolSpillRecord | undefined;
  return record?.text;
}

export async function listToolSpills(): Promise<ToolSpillRecord[]> {
  const db = await getDB();
  return (await db.getAll('tool_spills')) as ToolSpillRecord[];
}

export async function deleteToolSpill(id: string): Promise<void> {
  const db = await getDB();
  await db.delete('tool_spills', id);
}

export async function clearToolSpills(): Promise<void> {
  const db = await getDB();
  await db.clear('tool_spills');
}

/** Store implementation handed to the spill module by default in the browser. */
export const browserSpillStore = {
  put: putToolSpill,
  get: getToolSpill,
  list: listToolSpills,
  delete: deleteToolSpill,
  clear: clearToolSpills,
};

