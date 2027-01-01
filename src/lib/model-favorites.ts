import { useState, useCallback, useMemo } from "react";

const STORAGE_KEY = "whirl:model-favorites";

export function useModelFavorites() {
  const [favorites, setFavorites] = useState<Set<string>>(() => {
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored) return new Set(JSON.parse(stored));
    } catch {
      // Ignore
    }
    return new Set(["Auto", "Fast", "Heavy", "Thinking"]);
  });

  const toggleFavorite = useCallback((key: string) => {
    setFavorites((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(Array.from(next)));
      } catch {
        // Ignore
      }
      return next;
    });
  }, []);

  const frozenFavorites = useMemo(() => favorites as ReadonlySet<string>, [favorites]);

  return { favorites: frozenFavorites, toggleFavorite };
}
