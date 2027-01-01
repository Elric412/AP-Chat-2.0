# Goodies from Claude Code — catalog for ap-chat

Source: `refs/claude-code/src` (Claude Code, the terminal coding agent). Target: ap-chat (BYOK multi-model chat workspace). Each item is a feature, UX pattern, or subsystem present in Claude Code that ap-chat does not have or could improve. Grouped, not ranked. Effort hints: S = small, M = medium, L = large.


## 1. Conversation control and safety

- **Rewind / message selector (`/rewind`)** — jump back to an earlier message and discard later turns; pairs with file-history snapshots so code edits roll back too. ap-chat has BranchNavigator; could add true rewind-to-checkpoint. (M)
- **File history snapshots (`useFileHistorySnapshotInit`)** — per-turn snapshots of edited files enabling undo of agent file changes. ap-chat sandbox has revisions; expose a rewind. (M)
- **Compact command (`/compact`)** — manual context compaction with summary; plus auto-compact, micro-compact, time-based micro-compact, session-memory compact. ap-chat has CompactionDrawer; could add manual trigger and strategies. (M)
- **Context visualization (`/ctx_viz`, `/context`)** — show token budget breakdown by section. (S)
- **Side question (`/btw`)** — ask a quick question answered from cached context without polluting the main transcript or tool state. (M)
- **Double-press to cancel/confirm (`useDoublePress`)** — safety on destructive shortcuts. (S)
- **Exit on Ctrl+C twice (`useExitOnCtrlCD`)** — prevent accidental quit. (S)

## 2. Input and interaction

- **Vim mode (`/vim`, `useVimInput`)** — full vim keybindings in the input box. (L)
- **Voice mode (`/voice`, voice STT service)** — push-to-talk transcription with keyterms. (L)
- **Custom keybindings (`/keybindings`, loadUserBindings)** — user-overridable shortcut map with validation. (M)
- **Typeahead / unified suggestions (`useTypeahead`, `unifiedSuggestions`)** — smart completion for commands, files, @-mentions. ap-chat has SlashCommandMenu; could extend. (M)
- **Arrow-key history search (`useArrowKeyHistory`, `useHistorySearch`)** — search past prompts. (S)
- **Paste handler (`usePasteHandler`)** — image paste, large paste detection. (S)
- **Clipboard image hint (`useClipboardImageHint`)** — nudge when image in clipboard. (S)
- **Copy on select (`useCopyOnSelect`)** — terminal-style copy. (S)
- **Virtual scroll (`useVirtualScroll`)** — for long transcripts. (M)
- **Terminal size handling (`useTerminalSize`)** — responsive layout. (S)

## 3. Planning and task management

- **Plan mode (`EnterPlanMode`/`ExitPlanMode` tools, `/plan`)** — a read-only exploration phase before edits; publishes a plan the user approves. ap-chat has update_plan tool; could add explicit plan mode gating. (M)
- **Todo/task tools (`TodoWrite`, `TaskCreate/Get/List/Update/Stop/Output`)** — structured task tracking with dependencies. ap-chat has ToDosFloatingBar; could adopt task dependency graph. (M)
- **Worktree isolation (`EnterWorktree`/`ExitWorktree`)** — run work in a git worktree for parallel experiments. ap-chat sandbox could support. (L)
- **Task list watcher (`useTaskListWatcher`)** — live task status. (S)
- **Scheduled tasks / cron (`/tasks`, ScheduleCronTool, useScheduledTasks)** — recurring agent runs. (L)
- **Remote triggers (`RemoteTriggerTool`)** — fire tasks remotely. (M)

## 4. Memory and learning

- **Typed auto-memory (memdir)** — persistent file-based memory with taxonomy (user/feedback/project/reference), MEMORY.md index with truncation, mutual-exclusion with main-agent writes. ap-chat has memory tools; could adopt taxonomy + index. (M)
- **Auto memory extraction (`extractMemories`)** — forked agent writes memories at end of turn, coalescing/trailing runs. (L)
- **Auto-dream consolidation (`autoDream`)** — background consolidation of memories. (L)
- **Session memory (`SessionMemory`)** — per-session distilled notes. (M)
- **Find relevant memories (`findRelevantMemories`)** — select memories by relevance. (S)
- **Memory age / staleness (`memoryAge`)** — track and surface stale memories. (S)
- **Team memory (`teamMemPaths`, team sync)** — shared memory across teammates. (L)
- **Daily log mode (KAIROS)** — append-only daily logs distilled nightly. (M)
- **Searching past context** — grep memory dir + session transcripts. (S)

## 5. Documentation and knowledge

- **Magic Docs** — markdown files with `# MAGIC DOC:` header auto-maintained by a forked agent on idle turns. (M)
- **MCP resources (`ListMcpResourcesTool`, `ReadMcpResourceTool`)** — browse/read MCP-provided resources. (M)
- **LSP integration (`LSPTool`, lsp service, diagnostics)** — code intelligence, go-to-def, diagnostics, passive feedback. ap-chat has lsp dir; could surface diagnostics in UI. (L)
- **NotebookEdit** — edit Jupyter notebooks. (M)

## 6. Agent orchestration

- **Coordinator mode (`coordinatorMode`)** — a coordinator agent orchestrating workers. (L)
- **Agent swarms / teams (`TeamCreate/Delete`, `SendMessage`, in-process teammates)** — ap-chat already has swarm; could adopt teammate mailbox pattern. (M)
- **Fork subagent (`fork` command)** — fork a subagent with shared context. (M)
- **Mailbox bridge / inbox poller (`useMailboxBridge`, `useInboxPoller`)** — async message passing between agents. (M)
- **Agent summary service (`AgentSummary`)** — summarize agent runs. (S)
- **Tool use summary (`toolUseSummaryGenerator`)** — summarize tool calls. (S)
- **Ultraplan (`ultraplan`)** — extended planning mode. (M)
- **Proactive/brief (`proactive`, `brief`)** — proactive assistant turns. (M)
- **Advisor (`advisor`)** — advice mode. (S)

## 7. Remote, bridge, and integration

- **Bridge / remote control (`bridge`, `replBridge`)** — control a local session from mobile/web. (L)
- **Teleport (`/teleport`, `useTeleportResume`)** — resume a remote session locally. (L)
- **Direct connect / SSH session** — connect to remote environments. (L)
- **Chrome integration (`/chrome`, usePromptsFromClaudeInChrome)** — browser automation via extension. (L)
- **Desktop/mobile handoff (`/desktop`, `/mobile`)** — move session across devices. (M)
- **IDE integration (`/ide`, useIDEIntegration, useDiffInIDE)** — editor integration, diff in IDE. (L)
- **Remote env setup (`/remote-env`, `/remote-setup`)** — configure remote execution. (M)

## 8. UX polish and feedback

- **Prompt suggestion + speculation (`PromptSuggestion`, speculation)** — predict next user input and precompute response. (L)
- **Away summary (`useAwaySummary`, generateAwaySummary)** — recap when user returns. (M)
- **Tips system (`tipRegistry`, `tipScheduler`, `tipHistory`)** — contextual tips. (S)
- **Status line (`/statusline`, statusline.tsx)** — customizable footer. (S)
- **Cost and usage commands (`/cost`, `/usage`, `/stats`, `/extra-usage`)** — ap-chat has cost tracking; could add slash commands. (S)
- **Effort levels (`/effort`)** — quick effort toggle. (S)
- **Fast mode (`/fast`)** — toggle fast model. (S)
- **Theme/color (`/theme`, `/color`)** — runtime theme switching; per-agent color. (S)
- **Output styles (`/output-style`)** — selectable output formatting. (S)
- **Stickers (`/stickers`)** — fun. (S)
- **Buddy companion (`buddy`)** — animated companion sprite with stats. (M)
- **Thinkback (`/thinkback`)** — year-in-review animation. (M)
- **Notifications (`notifier`, useNotifyAfterTimeout)** — desktop notifications. (S)
- **Prevent sleep (`preventSleep`)** — keep machine awake during long runs. (S)
- **Diagnostic tracking (`diagnosticTracking`)** — collect diagnostics. (S)

## 9. Git and code workflows

- **Review / security-review / bughunter / autofix-pr** — specialized review commands. (M)
- **Commit / commit-push-pr** — git helpers. (S)
- **PR comments (`/pr_comments`)** — view PR comments. (M)
- **Diff command (`/diff`)** — show turn diffs. (S)
- **Files command (`/files`)** — list tracked files. (S)
- **Branch/tag (`/branch`, `/tag`)** — conversation branching/tagging. ap-chat has BranchNavigator; could add tags. (S)
- **Rewind** — see section 1.

## 10. Extensibility

- **Plugin system with marketplace (`/plugin`, `/reload-plugins`, pluginLoader)** — install plugins from marketplaces. ap-chat has create_plugin/manage_plugins tools; could add marketplace. (L)
- **Skills system (bundled skills, skill dirs, plugin skills, dynamic skills)** — ap-chat has skills; could adopt dynamic discovery. (M)
- **Hooks system (`/hooks`)** — user-defined hooks on events. (M)
- **MCP management (`/mcp`, McpAuthTool)** — connect/manage MCP servers. ap-chat has mcp; could improve UX. (M)
- **Add-dir (`/add-dir`)** — add working directories. (S)
- **Tool search (`ToolSearchTool`)** — deferred tool loading to save context. (M)
- **Config tool (`ConfigTool`)** — runtime config changes. (S)
- **AskUserQuestion tool** — structured questions to user. (S)
- **SyntheticOutput tool** — structured output. (S)
- **Sleep tool** — wait. (S)

## 11. Reliability and debugging

- **Doctor (`/doctor`)** — environment diagnostics. (M)
- **Insights (`/insights`)** — session analytics report. (M)
- **VCR (`vcr`)** — record/replay API calls for testing. (M)
- **Heapdump / perf-issue / ant-trace** — debugging. (S)
- **Break-cache** — cache debugging. (S)
- **Backfill-sessions** — session repair. (S)
- **OAuth refresh** — token refresh. (S)
- **Debug-tool-call** — tool debugging. (S)
- **Rate limit messages/options (`rateLimitMessages`, `/rate-limit-options`)** — better rate-limit UX. (S)
- **Mock limits (`/mock-limits`)** — testing. (S)

## 12. Special modes

- **Fast mode (`/fast`)** — speed toggle. (S)
- **Effort (`/effort`)** — reasoning effort. (S, ap-chat has ThinkingEffortController)
- **Onboarding (`/onboarding`)** — first-run flow. (S)
- **Init / init-verifiers (`/init`)** — generate project instructions (CLAUDE.md). (M)
- **Passes (`/passes`)** — promotional passes. (S)
- **Extra usage (`/extra-usage`)** — billing extras. (S)
- **Remote managed settings (`remoteManagedSettings`)** — enterprise settings sync. (L)
- **Settings sync (`settingsSync`)** — sync settings across devices. (M)
- **Policy limits (`policyLimits`)** — enterprise policy. (M)

## Top picks for ap-chat (recommended first)

1. Prompt suggestion chips (PromptSuggestion) — high UX value, fits chat. (L)
2. /btw side question — low risk, high value. (M)
3. Rewind to checkpoint with file snapshots — strong safety story. (M)
4. Auto-memory extraction + typed taxonomy — aligns with existing memory tools. (L)
5. Magic Docs — fits canvas/artifacts. (M)
6. Away summary — easy win for long sessions. (M)
7. Vim mode + keybindings — power users. (L)
8. Plan mode gating — aligns with update_plan. (M)
9. AskUserQuestion tool — better clarification UX. (S)
10. Tool search for deferred loading — context savings. (M)
