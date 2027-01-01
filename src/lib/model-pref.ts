import { useState, useCallback } from "react";

export type SetModelPref = (key: string, options?: { explicit?: boolean }) => void;

const MODEL_PREF_KEY = "whirl:model";

export function useModelPref(): [string, SetModelPref] {
  const [model, setModelInternal] = useState<string>(() => {
    try {
      return localStorage.getItem(MODEL_PREF_KEY) || localStorage.getItem("composer-model") || "Auto";
    } catch {
      return "Auto";
    }
  });

  const setModel: SetModelPref = useCallback((nextModel: string) => {
    setModelInternal(nextModel);
    try {
      localStorage.setItem(MODEL_PREF_KEY, nextModel);
      localStorage.setItem("composer-model", nextModel);
    } catch {
      // Ignore
    }
  }, []);

  return [model, setModel];
}
