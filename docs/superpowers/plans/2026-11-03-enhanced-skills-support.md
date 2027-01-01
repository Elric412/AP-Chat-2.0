# Enhanced Skills Support Implementation Plan

**Goal:** Provide end-to-end support for custom and installed skills with Whirl UI components in Settings, dynamic `@mention` completion in the Whirl Composer, and progressive runtime disclosure via the `load_skill` tool in both browser and server execution paths.

**Spec:** `docs/superpowers/specs/2026-11-03-enhanced-skills-support-design.md`

---

### Task 1: Core Data Types, Storage, and Backend Endpoints

**Files:**
- Modify: `src/types/skills.ts`
- Create: `src/lib/custom-skills.ts`
- Modify: `src/server/storage/durable-store.ts`
- Modify: `src/server/api/routes.ts`

- [ ] **Step 1:** Define `CustomSkill` and `InstalledSkill` types in `src/types/skills.ts`, along with normalization helper functions (`normalizeName`, `normalizeDescription`, `normalizeInstructions`, and character/quota limits: name <= 60, desc <= 240, instructions <= 100k, max 20 custom skills).
- [ ] **Step 2:** Implement local-first `useCustomSkills` hook in `src/lib/custom-skills.ts` managing client state and synchronizing with backend API.
- [ ] **Step 3:** Add custom skills methods to `durableStore` in `src/server/storage/durable-store.ts`.
- [ ] **Step 4:** Add REST endpoints (`GET /api/skills`, `POST /api/skills`, `PUT /api/skills/:id`, `PATCH /api/skills/:id/toggle`, `DELETE /api/skills/:id`) in `src/server/api/routes.ts`.

---

### Task 2: Whirl Custom Skill Components

**Files:**
- Create: `src/components/whirl/custom-skill-form.tsx`
- Create: `src/components/whirl/installed-row.tsx`
- Create: `src/components/whirl/skills-card.tsx`

- [ ] **Step 1:** Create `src/components/whirl/custom-skill-form.tsx` matching the user's provided reference with field labels, name/description/instructions validation, character limits, and error handling.
- [ ] **Step 2:** Create `src/components/whirl/installed-row.tsx` providing row rendering for installed/store skills and custom skills with toggles, icons, action buttons, and skeleton loaders.
- [ ] **Step 3:** Create `src/components/whirl/skills-card.tsx` integrating `useCustomSkills`, installed skills, inline add/edit flows, and delete confirmation dialog with full accessibility.

---

### Task 3: Settings Page & Navigation Integration

**Files:**
- Modify: `src/pages/SettingsPage.tsx`
- Modify: `src/components/layout/Sidebar.tsx`

- [ ] **Step 1:** Register `'skills'` as a top-level tab in `SettingsPage.tsx` with dedicated heading, icon (`Sparkles` / `BookOpen`), and route support (`/settings/skills`).
- [ ] **Step 2:** Render `SkillsCard` inside the Settings content area when the `skills` tab is active.
- [ ] **Step 3:** Update `Sidebar.tsx` navigation so the Skills shortcut seamlessly opens or navigates to Skills management.

---

### Task 4: Dynamic Composer Mentions & Attach Menu

**Files:**
- Modify: `src/lib/skills-data.ts`
- Modify: `src/components/whirl/attach-menu.tsx`
- Modify: `src/components/whirl/composer.tsx`

- [ ] **Step 1:** Update `useMentionableSkills()` in `src/lib/skills-data.ts` to dynamically fetch all enabled skills (built-in and custom) as `MentionTarget[]`.
- [ ] **Step 2:** Verify `AttachMenu` in `src/components/whirl/attach-menu.tsx` lists live mentionable skills with their appropriate icons/glyphs.
- [ ] **Step 3:** Ensure `@` auto-completion and skill pill rendering in `src/components/whirl/composer.tsx` correctly tracks custom skill names.

---

### Task 5: Runtime Resolution, Mention Inlining & `load_skill` Tool

**Files:**
- Modify: `src/tools/registry.ts`
- Modify: `src/engine/skill-injector.ts`
- Modify: `src/hooks/local-chat-runner.ts`
- Modify: `src/server/tools/server-tool-executor.ts`
- Modify: `src/server/executors/chat-executor.ts`

- [ ] **Step 1:** Register `load_skill` tool in `src/tools/registry.ts` (accepting `{ name: string }` or `{ id: string }`).
- [ ] **Step 2:** Update `buildSkillCatalogOnlyBlock` and mention-inlining in `src/engine/skill-injector.ts` so `@mentioned` skills have their instructions automatically embedded for the turn.
- [ ] **Step 3:** Implement `load_skill` execution in `src/hooks/local-chat-runner.ts` for browser-based runs.
- [ ] **Step 4:** Implement `load_skill` execution in `src/server/tools/server-tool-executor.ts` and ensure `executeChatRun` in `src/server/executors/chat-executor.ts` discovers custom skills alongside directory skills.

---

### Task 6: Unit Tests & Build Verification

**Files:**
- Create: `src/test/custom-skills.test.ts`
- Verification: Run tests and `compile_applet`.
