import { useState, useEffect, useCallback } from "react";
import type { CustomSkill } from "@/types/skills";
import { apiClient } from "./api-client";
import { invalidateCapabilityCatalog } from "@/tools/catalog-cache";
import {
  MAX_CUSTOM_SKILLS_PER_USER,
  normalizeSkillName,
  normalizeSkillDescription,
  normalizeSkillInstructions,
} from "@/types/skills";

const STORAGE_KEY = "whirl-custom-skills";
const SYNC_EVENT = "whirl:custom-skills-changed";

export type { CustomSkill };
export type { SkillFileEntry } from "@/types/skills";

function readLocalCustomSkills(): CustomSkill[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed as CustomSkill[];
  } catch {
    return [];
  }
}

function writeLocalCustomSkills(skills: CustomSkill[]): void {
  // A skill body is disclosed on demand; an edit makes any cached copy stale.
  invalidateCapabilityCatalog({ kind: 'skill' });
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(skills));
  } catch {
    // Strip inline resource payloads if localStorage quota is exceeded;
    // SkillFilesModal and read_skill_file fetch contents from /api/skills/:id/file on demand.
    try {
      const compact = skills.map(({ resources: _resources, ...rest }) => rest);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(compact));
    } catch {
      /* ignore storage quota errors */
    }
  }
  try {
    window.dispatchEvent(new CustomEvent(SYNC_EVENT, { detail: skills }));
  } catch {
    /* ignore non-DOM environments */
  }
}

/** Synchronous getter for non-React runtimes, tools, and prompts */
export function getStoredCustomSkills(): CustomSkill[] {
  return readLocalCustomSkills();
}

/**
 * Persist one skill locally and notify mounted lists.
 *
 * Archive imports happen outside React (the uploader is a plain module), so
 * they cannot call `useCustomSkills`. Writing through the same storage and
 * event path keeps the Skills panel in sync with an import.
 */
export function saveLocalCustomSkill(skill: CustomSkill): void {
  const current = readLocalCustomSkills();
  writeLocalCustomSkills([skill, ...current.filter((existing) => existing.id !== skill.id)]);
}

/**
 * React hook for managing custom skills — bring-your-own hand-written instructions.
 * Local-first with optimistic updates, synchronized across components and
 * backed up by the durable store API when available.
 */
export function useCustomSkills() {
  const [skills, setSkills] = useState<CustomSkill[] | undefined>(undefined);

  const reload = useCallback(() => {
    const local = readLocalCustomSkills();
    setSkills(local);
  }, []);

  useEffect(() => {
    reload();

    const handleSync = () => reload();
    window.addEventListener(SYNC_EVENT, handleSync);
    window.addEventListener("storage", handleSync);

    // Initial server fetch sync if running with backend
    fetch("/api/skills", { headers: apiClient.getAuthHeaders() })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data && Array.isArray(data.skills)) {
          const serverList = data.skills as CustomSkill[];
          const localList = readLocalCustomSkills();
          // Merge server skills with local skills by ID, favoring more recently updated
          const map = new Map<string, CustomSkill>();
          for (const s of localList) map.set(s.id, s);
          for (const s of serverList) {
            const existing = map.get(s.id);
            if (!existing || s.updatedAt >= existing.updatedAt) {
              map.set(s.id, s);
            }
          }
          const merged = Array.from(map.values()).sort(
            (a, b) => b.createdAt - a.createdAt
          );
          writeLocalCustomSkills(merged);
          setSkills(merged);
        }
      })
      .catch(() => {
        /* Backend may not be available; local-first fallback holds */
      });

    return () => {
      window.removeEventListener(SYNC_EVENT, handleSync);
      window.removeEventListener("storage", handleSync);
    };
  }, [reload]);

  const addSkill = useCallback(
    async (args: {
      name: string;
      description?: string;
      instructions: string;
    }): Promise<string> => {
      const current = readLocalCustomSkills();
      if (current.length >= MAX_CUSTOM_SKILLS_PER_USER) {
        throw new Error(
          `You can have up to ${MAX_CUSTOM_SKILLS_PER_USER} custom skills. Remove one first.`
        );
      }

      const name = normalizeSkillName(args.name);
      const description = normalizeSkillDescription(args.description);
      const instructions = normalizeSkillInstructions(args.instructions);
      const now = Date.now();
      const id = `custom-${Math.random().toString(36).slice(2, 9)}-${now}`;

      const newSkill: CustomSkill = {
        id,
        name,
        description,
        instructions,
        enabled: true,
        createdAt: now,
        updatedAt: now,
      };

      const updated = [newSkill, ...current];
      writeLocalCustomSkills(updated);
      setSkills(updated);

      // Async background server sync
      fetch("/api/skills", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...apiClient.getAuthHeaders() },
        body: JSON.stringify(newSkill),
      }).catch(() => {});

      return id;
    },
    []
  );

  const updateSkill = useCallback(
    async (args: {
      id: string;
      name?: string;
      description?: string;
      instructions?: string;
      files?: CustomSkill["files"];
      resources?: CustomSkill["resources"];
      resourceSummary?: CustomSkill["resourceSummary"];
    }): Promise<void> => {
      const current = readLocalCustomSkills();
      const index = current.findIndex((s) => s.id === args.id);
      if (index === -1) throw new Error("Skill not found");

      const existing = current[index];
      const updatedSkill: CustomSkill = {
        ...existing,
        name: args.name !== undefined ? normalizeSkillName(args.name) : existing.name,
        description:
          args.description !== undefined
            ? normalizeSkillDescription(args.description)
            : existing.description,
        instructions:
          args.instructions !== undefined
            ? normalizeSkillInstructions(args.instructions)
            : existing.instructions,
        ...(args.files !== undefined ? { files: args.files } : {}),
        ...(args.resources !== undefined ? { resources: args.resources } : {}),
        ...(args.resourceSummary !== undefined ? { resourceSummary: args.resourceSummary } : {}),
        updatedAt: Date.now(),
      };

      const updated = [...current];
      updated[index] = updatedSkill;
      writeLocalCustomSkills(updated);
      setSkills(updated);

      fetch(`/api/skills/${encodeURIComponent(args.id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...apiClient.getAuthHeaders() },
        body: JSON.stringify(updatedSkill),
      }).catch(() => {});
    },
    []
  );

  const setSkillEnabled = useCallback(
    async (args: { id: string; enabled: boolean }): Promise<void> => {
      const current = readLocalCustomSkills();
      const index = current.findIndex((s) => s.id === args.id);
      if (index === -1) throw new Error("Skill not found");

      const updatedSkill: CustomSkill = {
        ...current[index],
        enabled: args.enabled,
        updatedAt: Date.now(),
      };

      const updated = [...current];
      updated[index] = updatedSkill;
      writeLocalCustomSkills(updated);
      setSkills(updated);

      fetch(`/api/skills/${encodeURIComponent(args.id)}/toggle`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...apiClient.getAuthHeaders() },
        body: JSON.stringify({ enabled: args.enabled }),
      }).catch(() => {});
    },
    []
  );

  const removeSkill = useCallback(
    async (args: { id: string }): Promise<void> => {
      const current = readLocalCustomSkills();
      const updated = current.filter((s) => s.id !== args.id);
      writeLocalCustomSkills(updated);
      setSkills(updated);

      fetch(`/api/skills/${encodeURIComponent(args.id)}`, {
        method: "DELETE",
        headers: apiClient.getAuthHeaders(),
      }).catch(() => {});
    },
    []
  );

  const refreshSkills = useCallback(async () => {
    try {
      const res = await fetch("/api/skills", { headers: apiClient.getAuthHeaders() });
      if (res.ok) {
        const data = await res.json();
        if (data && Array.isArray(data.skills)) {
          const serverList = data.skills as CustomSkill[];
          const localList = readLocalCustomSkills();
          const map = new Map<string, CustomSkill>();
          for (const s of localList) map.set(s.id, s);
          for (const s of serverList) {
            const existing = map.get(s.id);
            if (!existing || s.updatedAt >= existing.updatedAt) {
              map.set(s.id, s);
            }
          }
          const merged = Array.from(map.values()).sort(
            (a, b) => b.createdAt - a.createdAt
          );
          writeLocalCustomSkills(merged);
          setSkills(merged);
        }
      }
    } catch {
      reload();
    }
  }, [reload]);

  const registerImportedSkill = useCallback((skill: CustomSkill) => {
    const current = readLocalCustomSkills();
    const filtered = current.filter((s) => s.id !== skill.id);
    const updated = [skill, ...filtered];
    writeLocalCustomSkills(updated);
    setSkills(updated);
  }, []);

  return {
    skills,
    addSkill,
    updateSkill,
    setSkillEnabled,
    removeSkill,
    registerImportedSkill,
    refreshSkills,
  };
}
