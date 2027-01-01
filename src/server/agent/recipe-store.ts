/**
 * Server-side persistence for agent-authored composite tools.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { RecipeStore, ToolRecipe } from '../../agent/toolsmith';
import { resolveDataDir } from '../storage/paths';

export class JsonFileRecipeStore implements RecipeStore {
  constructor(private readonly filePath: string) {}

  private read(): ToolRecipe[] {
    try {
      if (!fs.existsSync(this.filePath)) return [];
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as unknown;
      return Array.isArray(parsed) ? parsed as ToolRecipe[] : [];
    } catch (error) {
      console.warn('[agent-toolsmith] could not read recipe store', error);
      return [];
    }
  }

  private write(recipes: ToolRecipe[]): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tempPath, JSON.stringify(recipes, null, 2), 'utf-8');
    fs.renameSync(tempPath, this.filePath);
  }

  async list(scope?: string): Promise<ToolRecipe[]> {
    return this.read().filter((recipe) => !scope || recipe.scope === scope);
  }

  async put(recipe: ToolRecipe): Promise<void> {
    this.write([...this.read().filter((item) => item.id !== recipe.id), recipe]);
  }

  async remove(id: string): Promise<void> {
    this.write(this.read().filter((recipe) => recipe.id !== id));
  }
}

export const serverRecipeStore = new JsonFileRecipeStore(
  path.join(resolveDataDir(), 'agent-recipes.json'),
);
