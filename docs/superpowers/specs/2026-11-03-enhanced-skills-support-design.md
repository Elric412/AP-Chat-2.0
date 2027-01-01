# Enhanced Skills Support Design

**Date**: 2026-11-03  
**Topic**: Enhanced Skills Support (Whirl Custom Skills, Dynamic Mentions, Progressive Runtime Resolution)  
**Status**: Pending Review  

---

## 1. Intent & The Why

In conversational AI and agentic workflows, domain expertise should be modular, user-controllable, and token-efficient. Currently, the application contains static built-in skills and mock stubs in `src/lib/skills-data.ts`. The user has provided reference architecture from Whirl (`CustomSkillForm`, `SkillsCard`, `useCustomSkills`, `customSkills.ts`, and `skillStore.ts`), which establishes a best-in-class paradigm:

1. **Instruction packs**: Skills are named behavioral instruction packs that guide model behavior without polluting the system prompt when inactive.
2. **Bring-your-own (Custom) & Curated skills**: Users can create hand-written skills with a name, description, and up to 100,000 characters of detailed instructions, as well as enable or disable curated built-in skills.
3. **Progressive disclosure (`load_skill`)**: The model only sees a compact catalog (name + description) on ordinary turns, pulling full instructions on demand via `load_skill`.
4. **First-class `@mentions`**: When the user explicitly types `@SkillName` or selects a skill from the Whirl Composer's `+` Attach Menu, the skill is directly recognized and its instructions are inlined for that turn.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **G1: Settings & Skills Management UI**: Implement the polished Whirl skills interface (`SkillsCard`, `CustomSkillForm`, `InstalledRow`, custom glyphs, inline expand/edit, deletion confirmation dialog) accessible directly within Settings and via navigation shortcuts.
- **G2: Custom Skill CRUD & Validation**: Support adding, editing, toggling, and deleting custom skills with validation (name <= 60 chars, description <= 240 chars, instructions <= 100k chars, max 20 custom skills).
- **G3: Dynamic Composer Mentions**: Replace the static stub in `src/lib/skills-data.ts` with a live hook `useMentionableSkills()` that returns all enabled skills (built-in and custom) so `@SkillName` autocompletes with proper icons in the Whirl composer and appears in `AttachMenu`.
- **G4: Explicit Mention Inlining**: When a skill is `@mentioned` in the composer prompt, auto-inline its full instructions into the prompt for immediate guidance.
- **G5: Runtime Progressive Disclosure (`load_skill`)**: Equip both client (`local-chat-runner.ts`) and server (`chat-executor.ts` + `ServerToolExecutor`) with the `load_skill` tool and compact catalog injection, allowing models to fetch instructions dynamically.
- **G6: Unified Local-First Hybrid Persistence**: Persist skills in local storage/IndexedDB with sync to the server's durable store (`/api/skills`), allowing full functionality offline as well as server run parity.

### Non-Goals
- Migrating the backend to Convex (we preserve our Node.js / Express durable store architecture while implementing identical API contracts).
- Enforcing paid billing gates for local execution.

### Anti-Goals
- Dumping full instructions for all available skills into every turn's system prompt (wasting thousands of prompt tokens and diluting model focus).
- Keeping disconnected, hardcoded mock skills in the composer (`creative-writing`, `math-solver`, `code-review`).

---

## 3. Constraints

- **Name limit**: 1 to 60 characters, trimmed.
- **Description limit**: Up to 240 characters.
- **Instructions limit**: Up to 100,000 characters.
- **Custom skill quota**: Maximum 20 custom skills per user/workspace.
- **Tool execution safety**: `load_skill` is read-only, deterministic, parallel-safe, and only returns enabled skills.

---

## 4. Approaches Considered

1. **Approach 1: Unified Local-First Hybrid with Full Whirl Parity (Chosen)**
   - Dual-layer storage (IndexedDB/localStorage + server durable store sync).
   - Full Whirl UI components with seamless dark/light theme integration.
   - Dynamic mentions in composer and runtime `load_skill` resolution.
   - *Advantage*: Works offline, resilient, zero lag, identical experience in local and server run modes.

2. **Approach 2: Client-Only LocalStorage Integration**
   - No server endpoints; skills only exist in browser state.
   - *Rejected*: Server-side runs (`/api/runs`) would not have access to custom skills unless transmitted in full inside the prompt payload every time.

3. **Approach 3: Server-Authoritative API-First Store**
   - Strictly remote API calls for every toggle and draft change.
   - *Rejected*: Breaks offline preview and introduces unnecessary network latency on UI toggles.

---

## 5. Architectural Specification

### 5.1 Data Model (`src/types/skills.ts`)
```ts
export interface CustomSkill {
  id: string;
  name: string;
  description?: string;
  instructions: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}
```

### 5.2 Server Endpoints (`src/server/api/routes.ts` & `durable-store.ts`)
- `GET /api/skills`: Returns list of custom skills and system built-ins.
- `POST /api/skills`: Creates a custom skill with validation.
- `PUT /api/skills/:id`: Updates name, description, or instructions.
- `PATCH /api/skills/:id/toggle`: Toggles enabled state.
- `DELETE /api/skills/:id`: Deletes a custom skill.

### 5.3 Client Data Layer (`src/lib/custom-skills.ts` & `src/lib/skills-data.ts`)
- `useCustomSkills()`: React hook providing `skills`, `addSkill`, `updateSkill`, `setSkillEnabled`, `removeSkill`.
- `useMentionableSkills()`: React hook aggregating enabled custom skills and built-in skills into `MentionTarget[]` with custom glyphs / icon SVG.
- Syncs state reactively via Zustand store or local storage event listeners.

### 5.4 UI Components (`src/components/whirl/` & `src/pages/SettingsPage.tsx`)
- `CustomSkillForm`: Form with character counters, validation, smooth expanding textarea, and clean buttons.
- `SkillsCard`: Settings card rendering both built-in/installed skills and custom skills, inline form for creation/editing, and a confirmation dialog for deletion.
- `SettingsPage`: Dedicated "Skills" tab (and route `/settings/skills`) plus integration in the settings sidebar with matching icon (`BookOpen` / `Sparkles`).

### 5.5 Runtime & Tool Execution
- **System Prompt**: Injects compact catalog: `- **SkillName**: Description`.
- **Mentions**: If `@SkillName` appears in the user message, immediately inline `<skill name="SkillName">...instructions...</skill>`.
- **`load_skill` Tool**: Registered in `src/tools/registry.ts`. When called with `{ name: string }` or `{ id: string }`, searches enabled store/built-in skills first, then custom skills, returning the instructions cleanly.
- Implemented in both `src/hooks/local-chat-runner.ts` and `src/server/tools/server-tool-executor.ts`.

---

## 6. What's Left to the Builder

- Exact layout transitions using Tailwind / Framer Motion matching Whirl styling.
- Adding unit/integration tests in `src/test/` to verify skill creation, mention resolution, and `load_skill` execution.
