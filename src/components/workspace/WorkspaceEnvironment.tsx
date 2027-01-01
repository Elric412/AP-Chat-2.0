import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Camera,
  CheckCircle2,
  ChevronRight,
  Download,
  ExternalLink,
  File,
  FilePlus,
  Folder,
  FolderPlus,
  GitBranch,
  Globe,
  Hammer,
  Network,
  Package,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Settings2,
  Square,
  Terminal,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import styles from './WorkspaceEnvironment.module.css';
import { WorkspaceTerminal } from './WorkspaceTerminal';
import { CapabilityPanel } from './CapabilityPanel';
import {
  workspaceApi,
  type WorkspaceToolRecordView,
  type WorkspaceToolRunView,
  type WorkspaceToolTestView,
} from '../../lib/workspace-client';
import type {
  WorkspaceCommandResult,
  WorkspaceEvent,
  WorkspaceFileEntry,
  WorkspaceFileWrite,
  WorkspaceGitResult,
  WorkspaceHealth,
  WorkspaceIsolationReport,
  WorkspacePreview,
  WorkspaceProcess,
  WorkspaceProjectProfile,
  WorkspaceRecord,
  WorkspaceSnapshot,
} from '../../workspace/types';

type TabId = 'explorer' | 'terminal' | 'processes' | 'preview' | 'changes' | 'build' | 'artifacts' | 'research' | 'tools' | 'capabilities';

interface WorkspaceEnvironmentProps {
  conversationId?: string | null;
  active: boolean;
}

interface DetailState {
  workspace: WorkspaceRecord;
  health: WorkspaceHealth;
  isolation: WorkspaceIsolationReport;
  previews: WorkspacePreview[];
}

interface OpenFileState {
  path: string;
  binary: boolean;
  content: string;
  revision: string;
  bytes: number;
  totalLines: number;
  truncated: boolean;
  mimeType: string | null;
}

interface Notice {
  tone: 'ok' | 'error' | 'info';
  text: string;
}

interface ProcessLogMeta {
  status: string;
  outputSeq: number;
  outputRetained: boolean;
}

interface TaskOutputState {
  label: string;
  result: WorkspaceCommandResult;
}

const TABS: readonly { id: TabId; label: string; icon: typeof File }[] = [
  { id: 'explorer', label: 'Explorer', icon: File },
  { id: 'terminal', label: 'Terminal', icon: Terminal },
  { id: 'processes', label: 'Processes', icon: Square },
  { id: 'preview', label: 'Preview', icon: Globe },
  { id: 'changes', label: 'Changes', icon: GitBranch },
  { id: 'build', label: 'Build & Test', icon: Hammer },
  { id: 'artifacts', label: 'Artifacts', icon: Package },
  { id: 'research', label: 'Research', icon: BookOpen },
  { id: 'tools', label: 'Tools', icon: Wrench },
  { id: 'capabilities', label: 'Capabilities', icon: Network },
];

const SKIP_DIRS = new Set(['node_modules', '.git', '.cache', '__pycache__', '.venv', 'venv']);
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']);
const TEXT_EXT = new Set(['md', 'txt', 'json', 'csv', 'log', 'html', 'css', 'js', 'ts', 'py', 'yaml', 'yml']);

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatClock(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function joinPath(dir: string, name: string): string {
  const cleanName = name.trim().replace(/^\/+/, '');
  if (!cleanName) return dir;
  return dir ? `${dir}/${cleanName}` : cleanName;
}

function baseName(filePath: string): string {
  return filePath.split('/').pop() ?? filePath;
}

function extOf(filePath: string): string {
  const ext = baseName(filePath).split('.').pop() ?? '';
  return ext.toLowerCase();
}

function shouldRefreshFiles(type: string): boolean {
  return type.startsWith('file.') || type === 'snapshot.restored' || type === 'command.completed' || type === 'dependency.install_completed' || type.startsWith('tool.');
}

async function walkWorkspaceFiles(workspaceId: string, dir = '', depth = 0, out: string[] = []): Promise<string[]> {
  if (depth > 4 || out.length >= 400) return out;
  const res = await workspaceApi.listFiles(workspaceId, dir);
  for (const entry of res.entries) {
    if (out.length >= 400) break;
    if (entry.kind === 'directory') {
      if (SKIP_DIRS.has(entry.name)) continue;
      await walkWorkspaceFiles(workspaceId, entry.path, depth + 1, out);
    } else if (entry.kind === 'file') {
      out.push(entry.path);
    }
  }
  return out;
}

function eventSummary(event: WorkspaceEvent): string {
  const d = event.data ?? {};
  const parts: string[] = [];
  for (const key of ['command', 'path', 'name', 'toolId', 'manager', 'port', 'processId', 'snapshotId', 'action', 'status', 'exitCode', 'reason']) {
    const value = d[key];
    if (value !== undefined && value !== null && value !== '') {
      parts.push(`${key}=${String(value)}`);
    }
  }
  return parts.join(' · ');
}

export function WorkspaceEnvironment({ conversationId, active }: WorkspaceEnvironmentProps): JSX.Element {
  const [booted, setBooted] = useState(false);
  const [workspaces, setWorkspaces] = useState<WorkspaceRecord[]>([]);
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [detail, setDetail] = useState<DetailState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [tab, setTab] = useState<TabId>('explorer');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);

  // Explorer
  const [cwdPath, setCwdPath] = useState('');
  const [entries, setEntries] = useState<WorkspaceFileEntry[]>([]);
  const [openFile, setOpenFile] = useState<OpenFileState | null>(null);
  const [editContent, setEditContent] = useState('');
  const [newEntry, setNewEntry] = useState<{ kind: 'file' | 'folder' | null; name: string }>({ kind: null, name: '' });
  const [renameValue, setRenameValue] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<{ path: string; line: number; text: string }[] | null>(null);

  // Processes & terminals
  const [processes, setProcesses] = useState<WorkspaceProcess[]>([]);
  const [previews, setPreviews] = useState<WorkspacePreview[]>([]);
  const [selectedProcessId, setSelectedProcessId] = useState<string | null>(null);
  const [logText, setLogText] = useState('');
  const [logMeta, setLogMeta] = useState<ProcessLogMeta | null>(null);
  const [processCommand, setProcessCommand] = useState('');
  const [processCwd, setProcessCwd] = useState('');
  const [previewWidth, setPreviewWidth] = useState<'full' | 'tablet' | 'phone'>('full');
  const [previewNonce, setPreviewNonce] = useState(0);

  // Build & test
  const [project, setProject] = useState<WorkspaceProjectProfile | null>(null);
  const [taskOutput, setTaskOutput] = useState<TaskOutputState | null>(null);
  const [diagnosticPath, setDiagnosticPath] = useState('');
  const [diagnostics, setDiagnostics] = useState<{ available: boolean; state: string; reason: string | null; result?: unknown } | null>(null);

  // Changes
  const [gitStatus, setGitStatus] = useState<WorkspaceGitResult | null>(null);
  const [gitDiff, setGitDiff] = useState<WorkspaceGitResult | null>(null);
  const [gitBranch, setGitBranch] = useState<WorkspaceGitResult | null>(null);
  const [gitLog, setGitLog] = useState<WorkspaceGitResult | null>(null);
  const [commitMessage, setCommitMessage] = useState('');
  const [snapshots, setSnapshots] = useState<WorkspaceSnapshot[]>([]);
  const [snapshotLabel, setSnapshotLabel] = useState('');

  // Artifacts & research
  const [artifactFiles, setArtifactFiles] = useState<string[]>([]);
  const [selectedArtifact, setSelectedArtifact] = useState<string | null>(null);
  const [artifactPreview, setArtifactPreview] = useState<{ kind: 'text'; text: string } | { kind: 'blob'; url: string; mime: string } | { kind: 'meta'; text: string } | null>(null);
  const [artifactShowAll, setArtifactShowAll] = useState(false);
  const [researchFiles, setResearchFiles] = useState<string[]>([]);
  const [researchPath, setResearchPath] = useState<string | null>(null);
  const [researchContent, setResearchContent] = useState('');
  const [researchDirty, setResearchDirty] = useState(false);
  const [researchRevision, setResearchRevision] = useState<string | undefined>(undefined);

  // Tools
  const [tools, setTools] = useState<WorkspaceToolRecordView[]>([]);
  const [selectedToolId, setSelectedToolId] = useState<string | null>(null);
  const [toolInput, setToolInput] = useState('{}');
  const [toolRunResult, setToolRunResult] = useState<WorkspaceToolRunView | null>(null);
  const [toolTestReport, setToolTestReport] = useState<WorkspaceToolTestView | null>(null);
  const [toolDraftOpen, setToolDraftOpen] = useState(false);
  const [toolDraft, setToolDraft] = useState({
    name: '',
    description: '',
    runtime: 'python' as 'python' | 'node',
    implementationPath: '',
    capabilities: 'compute',
    timeoutMs: '30000',
    inputSchema: '{\n  "type": "object",\n  "properties": {},\n  "required": [],\n  "additionalProperties": false\n}',
    tests: '[]',
  });

  // Events
  const [events, setEvents] = useState<WorkspaceEvent[]>([]);

  // Policy draft
  const [policyDraft, setPolicyDraft] = useState({
    executionProfile: 'isolated',
    networkMode: 'restricted',
    allowDependencyInstall: false,
    allowGitCommit: false,
    previewExposed: false,
    allowScriptTools: true,
    timeoutMs: 120000,
    maxProcesses: 24,
    memoryMb: 2048,
  });

  const pathRef = useRef('');
  const lastEventRef = useRef<string | null>(null);
  const logOffsetRef = useRef(0);
  const logSeqRef = useRef(0);
  const logProcessRef = useRef<string | null>(null);
  const logWorkspaceRef = useRef<string | null>(null);
  const blobUrlRef = useRef<string | null>(null);

  useEffect(() => { pathRef.current = cwdPath; }, [cwdPath]);

  useEffect(() => {
    return () => {
      if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current);
    };
  }, []);

  const run = useCallback(async <T,>(label: string, fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(label);
    try {
      return await fn();
    } catch (error) {
      setNotice({ tone: 'error', text: errText(error) });
      return undefined;
    } finally {
      setBusy((current) => (current === label ? null : current));
    }
  }, []);

  // ─── Workspace discovery ────────────────────────────────────────────────

  useEffect(() => {
    if (!active) return undefined;
    let dead = false;
    void (async () => {
      try {
        const res = await workspaceApi.list();
        if (dead) return;
        setWorkspaces(res.workspaces);
        setWorkspaceId((prev) => {
          if (prev && res.workspaces.some((item) => item.workspaceId === prev)) return prev;
          const attached = conversationId ? res.workspaces.find((item) => item.conversationIds.includes(conversationId)) : undefined;
          return attached?.workspaceId ?? res.workspaces[0]?.workspaceId ?? null;
        });
      } catch (error) {
        if (!dead) setNotice({ tone: 'error', text: errText(error) });
      } finally {
        if (!dead) setBooted(true);
      }
    })();
    return () => { dead = true; };
  }, [active, conversationId]);

  const loadFiles = useCallback(async (wsId: string, dir: string): Promise<void> => {
    try {
      const res = await workspaceApi.listFiles(wsId, dir);
      setEntries(res.entries);
    } catch (error) {
      setNotice({ tone: 'error', text: errText(error) });
    }
  }, []);

  const loadProcesses = useCallback(async (wsId: string): Promise<void> => {
    try {
      const res = await workspaceApi.listProcesses(wsId);
      setProcesses(res.processes);
      setPreviews(res.previews);
      // Forget a selection the server no longer knows about (workspace switch,
      // runtime restart) so the Terminal tab can pick a live shell again.
      setSelectedProcessId((prev) => (prev && !res.processes.some((item) => item.processId === prev) ? null : prev));
    } catch {
      // Polling failures are shown on the next explicit action; keep last state.
    }
  }, []);

  const loadEvents = useCallback(async (wsId: string): Promise<void> => {
    try {
      const res = await workspaceApi.listEvents(wsId, 120);
      setEvents(res.events);
      const last = res.events[res.events.length - 1];
      if (last && last.id !== lastEventRef.current) {
        const previous = lastEventRef.current;
        lastEventRef.current = last.id;
        if (previous && shouldRefreshFiles(last.type)) {
          void loadFiles(wsId, pathRef.current);
        }
      }
    } catch {
      // Observability polling is best-effort.
    }
  }, [loadFiles]);

  const loadDetail = useCallback(async (wsId: string): Promise<void> => {
    try {
      const d = await workspaceApi.get(wsId);
      setDetail(d);
      setPreviews(d.previews);
      setWorkspaces((prev) => prev.map((item) => (item.workspaceId === wsId ? d.workspace : item)));
    } catch (error) {
      setNotice({ tone: 'error', text: errText(error) });
    }
  }, []);

  // Reset per-workspace state and start polling.
  useEffect(() => {
    lastEventRef.current = null;
    setDetail(null);
    setEntries([]);
    setOpenFile(null);
    setEditContent('');
    setSearchResults(null);
    setProcesses([]);
    setPreviews([]);
    setSelectedProcessId(null);
    setLogText('');
    setLogMeta(null);
    logProcessRef.current = null;
    logWorkspaceRef.current = null;
    setProject(null);
    setTaskOutput(null);
    setDiagnostics(null);
    setGitStatus(null);
    setGitDiff(null);
    setGitBranch(null);
    setGitLog(null);
    setSnapshots([]);
    setArtifactFiles([]);
    setSelectedArtifact(null);
    setArtifactPreview(null);
    setResearchFiles([]);
    setResearchPath(null);
    setResearchContent('');
    setResearchDirty(false);
    setTools([]);
    setSelectedToolId(null);
    setToolRunResult(null);
    setToolTestReport(null);
    setEvents([]);
    setCwdPath('');
    pathRef.current = '';
    if (!active || !workspaceId) return undefined;
    let dead = false;
    void loadDetail(workspaceId);
    void loadFiles(workspaceId, '');
    void loadProcesses(workspaceId);
    void loadEvents(workspaceId);
    const poll = setInterval(() => {
      if (dead || document.visibilityState === 'hidden') return;
      void loadProcesses(workspaceId);
      void loadEvents(workspaceId);
    }, 2500);
    const detailTimer = setInterval(() => {
      if (dead || document.visibilityState === 'hidden') return;
      void loadDetail(workspaceId);
    }, 7000);
    return () => {
      dead = true;
      clearInterval(poll);
      clearInterval(detailTimer);
    };
  }, [active, workspaceId, loadDetail, loadFiles, loadProcesses, loadEvents]);

  // Derive policy draft when the record changes.
  useEffect(() => {
    if (!detail) return;
    const { policy, limits } = detail.workspace;
    setPolicyDraft({
      executionProfile: policy.executionProfile,
      networkMode: policy.networkMode,
      allowDependencyInstall: policy.allowDependencyInstall,
      allowGitCommit: policy.allowGitCommit,
      previewExposed: policy.previewExposed,
      allowScriptTools: policy.allowScriptTools,
      timeoutMs: limits.timeoutMs,
      maxProcesses: limits.maxProcesses,
      memoryMb: Math.round(limits.memoryBytes / (1024 * 1024)),
    });
    setDiagnosticPath((prev) => prev || detail.workspace.cwd || '');
  }, [detail]);

  // Files when folder changes or Explorer becomes active.
  useEffect(() => {
    if (!active || !workspaceId || tab !== 'explorer') return;
    void loadFiles(workspaceId, cwdPath);
  }, [active, workspaceId, tab, cwdPath, loadFiles]);

  // Tab-specific fresh data.
  useEffect(() => {
    if (!active || !workspaceId) return undefined;
    let dead = false;
    const loadTab = async (): Promise<void> => {
      try {
        if (tab === 'build') {
          const res = await workspaceApi.project(workspaceId);
          if (!dead) setProject(res.project);
        } else if (tab === 'changes') {
          const [status, diff, branch, log, snaps] = await Promise.all([
            workspaceApi.git(workspaceId, 'status'),
            workspaceApi.git(workspaceId, 'diff'),
            workspaceApi.git(workspaceId, 'branch'),
            workspaceApi.git(workspaceId, 'log'),
            workspaceApi.listSnapshots(workspaceId),
          ]);
          if (dead) return;
          setGitStatus(status.git);
          setGitDiff(diff.git);
          setGitBranch(branch.git);
          setGitLog(log.git);
          setSnapshots(snaps.snapshots);
        } else if (tab === 'artifacts') {
          const all = await walkWorkspaceFiles(workspaceId);
          if (dead) return;
          setArtifactFiles(all.filter((file) => {
            const lower = file.toLowerCase();
            const ext = extOf(lower);
            return lower.startsWith('artifacts/') || lower.startsWith('reports/') || lower.startsWith('output/') || lower.startsWith('dist/')
              || IMAGE_EXT.has(ext) || ext === 'pdf' || ext === 'csv' || ext === 'md';
          }));
        } else if (tab === 'research') {
          const all = await walkWorkspaceFiles(workspaceId);
          if (dead) return;
          setResearchFiles(all.filter((file) => file.startsWith('research/') || file.startsWith('reports/') || extOf(file) === 'md'));
        } else if (tab === 'tools') {
          const res = await workspaceApi.listTools(workspaceId);
          if (dead) return;
          setTools(res.tools);
          setSelectedToolId((prev) => (prev && res.tools.some((t) => t.id === prev) ? prev : res.tools[0]?.id ?? null));
        } else if (tab === 'preview' || tab === 'processes' || tab === 'terminal') {
          await loadProcesses(workspaceId);
        }
      } catch (error) {
        if (!dead) setNotice({ tone: 'error', text: errText(error) });
      }
    };
    void loadTab();
    return () => { dead = true; };
  }, [active, workspaceId, tab, loadProcesses]);

  // Incremental log stream for the selected process. Push transport: the
  // server holds one SSE connection per visible terminal and sends only new
  // output; each frame carries the offset to resume from, so a reconnect is
  // exact. Browsers without EventSource fall back to paced reads.
  const logTabActive = tab === 'terminal' || tab === 'processes';
  useEffect(() => {
    if (!active || !workspaceId || !selectedProcessId) {
      setLogMeta(null);
      return undefined;
    }
    const wsId = workspaceId;
    const pid = selectedProcessId;
    let dead = false;
    let timer: number | undefined;
    let inFlight = false;
    const processChanged = logProcessRef.current !== pid || logWorkspaceRef.current !== wsId;
    if (processChanged) {
      logProcessRef.current = pid;
      logWorkspaceRef.current = wsId;
      logOffsetRef.current = 0;
      logSeqRef.current = 0;
      setLogText('');
      setLogMeta(null);
    }
    if (!logTabActive) return undefined;

    if (typeof EventSource !== 'undefined') {
      let source: EventSource | null = null;
      let reconnectTimer: number | undefined;
      let ended = false;
      const applyFrame = (raw: string): { ended: boolean } => {
        let frame: { text?: string; nextOffset?: number; status?: string; outputSeq?: number; outputRetained?: boolean; reset?: boolean };
        try { frame = JSON.parse(raw) as typeof frame; } catch { return { ended: false }; }
        if (dead) return { ended: false };
        if (frame.reset) setLogText(frame.text ?? '');
        else if (frame.text) setLogText((prev) => (prev + frame.text!).slice(-240000));
        if (typeof frame.nextOffset === 'number') logOffsetRef.current = frame.nextOffset;
        if (typeof frame.outputSeq === 'number') logSeqRef.current = frame.outputSeq;
        if (typeof frame.status === 'string') {
          setLogMeta({
            status: frame.status,
            outputSeq: logSeqRef.current,
            outputRetained: frame.outputRetained !== false,
          });
        }
        return { ended: frame.status !== undefined && frame.status !== 'running' };
      };
      // Reconnect resumes from the applied offset rather than reopening the URL
      // the browser cached, so no frame is dropped or replayed.
      const connect = (): void => {
        if (dead || ended) return;
        source = new EventSource(workspaceApi.processLogStreamUrl(wsId, pid, logOffsetRef.current));
        source.addEventListener('log', (event) => {
          const outcome = applyFrame((event as MessageEvent<string>).data);
          if (outcome.ended) {
            ended = true;
            source?.close();
          }
        });
        source.addEventListener('end', (event) => {
          ended = true;
          applyFrame((event as MessageEvent<string>).data);
          source?.close();
        });
        source.addEventListener('stream_error', () => {
          ended = true;
          source?.close();
        });
        source.addEventListener('error', () => {
          source?.close();
          if (dead || ended) return;
          reconnectTimer = window.setTimeout(connect, 1000);
        });
      };
      connect();
      return () => {
        dead = true;
        if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
        source?.close();
      };
    }

    const schedule = (delay: number): void => {
      if (dead) return;
      timer = window.setTimeout(() => { void tick(); }, delay);
    };

    async function tick(): Promise<void> {
      if (dead || inFlight) return;
      if (document.visibilityState === 'hidden') {
        schedule(1000);
        return;
      }
      inFlight = true;
      let delay = 600;
      try {
        const res = await workspaceApi.readLog(wsId, pid, logOffsetRef.current, 16000);
        if (dead) return;
        const log = res.log;
        if (log.nextOffset < logOffsetRef.current) {
          logOffsetRef.current = log.nextOffset;
          setLogText(log.text);
        } else if (log.text) {
          logOffsetRef.current = log.nextOffset;
          setLogText((prev) => (prev + log.text).slice(-240000));
        } else {
          logOffsetRef.current = log.nextOffset;
        }
        setLogMeta({ status: log.status, outputSeq: log.outputSeq, outputRetained: log.outputRetained });
        delay = log.status === 'running' ? 600 : 2000;
      } catch {
        // The process may have been removed; the process list poll reports the new state.
        delay = 2000;
      } finally {
        inFlight = false;
        schedule(delay);
      }
    }

    void tick();
    return () => {
      dead = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [active, workspaceId, selectedProcessId, logTabActive]);

  const selectedProcess = useMemo(
    () => processes.find((item) => item.processId === selectedProcessId) ?? null,
    [processes, selectedProcessId],
  );

  // The Terminal tab always targets an interactive shell when one exists —
  // reopening the workspace or arriving from another tab selects the latest
  // running shell instead of showing an empty launch screen.
  useEffect(() => {
    if (!active || tab !== 'terminal') return;
    const selected = selectedProcessId
      ? processes.find((item) => item.processId === selectedProcessId) ?? null
      : null;
    if (selected?.interactive) return;
    // A selection that is not in the list yet was probably just created; wait
    // for the list refresh instead of snapping back to an older shell.
    if (selectedProcessId && !selected) return;
    const shells = processes.filter((item) => item.interactive);
    if (shells.length === 0) return;
    const runningShells = shells.filter((item) => item.status === 'running');
    const preferred = runningShells[runningShells.length - 1] ?? shells[shells.length - 1];
    setSelectedProcessId(preferred.processId);
  }, [active, tab, processes, selectedProcessId]);

  if (!active) return <div className={styles.root} />;

  const attachedHere = Boolean(conversationId && detail?.workspace.conversationIds.includes(conversationId));
  const isolation = detail?.isolation ?? null;
  const workspace = detail?.workspace ?? null;

  // ─── Actions ──────────────────────────────────────────────────────────

  const refreshWorkspaces = async (): Promise<void> => {
    const res = await workspaceApi.list();
    setWorkspaces(res.workspaces);
  };

  const handleCreateWorkspace = (): void => {
    void run('create', async () => {
      const res = await workspaceApi.create({
        name: `Workspace ${workspaces.length + 1}`,
        ...(conversationId ? { conversationId } : {}),
      });
      setWorkspaces((prev) => [
        res.workspace,
        ...prev.filter((item) => item.workspaceId !== res.workspace.workspaceId),
      ]);
      setWorkspaceId(res.workspace.workspaceId);
      const createdIsolation = res.workspace.lastIsolation;
      setNotice(createdIsolation && !createdIsolation.canExecute
        ? { tone: 'info', text: `Created ${res.workspace.name}. Commands and terminals stay refused until an enforced sandbox is available: ${createdIsolation.refusalReason ?? createdIsolation.detail}` }
        : createdIsolation?.adapter === 'vercel-sandbox'
          ? { tone: 'ok', text: `Created ${res.workspace.name}. Isolated terminals and processes run in Vercel Sandbox.` }
          : { tone: 'ok', text: `Created ${res.workspace.name}.` });
      try {
        await refreshWorkspaces();
      } catch {
        // Keep the optimistically added workspace visible if the follow-up list refresh fails.
      }
    });
  };

  const handleAttachConversation = (): void => {
    if (!workspaceId || !conversationId) return;
    void run('attach', async () => {
      await workspaceApi.attach(workspaceId, conversationId);
      await loadDetail(workspaceId);
      await refreshWorkspaces();
      setNotice({ tone: 'ok', text: 'This chat is now attached to the workspace.' });
    });
  };

  const handleSaveSettings = (): void => {
    if (!workspaceId) return;
    void run('settings', async () => {
      await workspaceApi.update(workspaceId, {
        policy: {
          executionProfile: policyDraft.executionProfile,
          networkMode: policyDraft.networkMode,
          allowDependencyInstall: policyDraft.allowDependencyInstall,
          allowGitCommit: policyDraft.allowGitCommit,
          previewExposed: policyDraft.previewExposed,
          allowScriptTools: policyDraft.allowScriptTools,
        },
        limits: {
          timeoutMs: policyDraft.timeoutMs,
          maxProcesses: policyDraft.maxProcesses,
          memoryBytes: policyDraft.memoryMb * 1024 * 1024,
        },
      });
      await loadDetail(workspaceId);
      await refreshWorkspaces();
      setNotice({ tone: 'ok', text: 'Workspace policy applied. Running processes were stopped so the new profile applies to everything.' });
    });
  };

  const handleSuspendToggle = (): void => {
    if (!workspaceId || !workspace) return;
    void run('suspend', async () => {
      if (workspace.status === 'suspended') await workspaceApi.resume(workspaceId);
      else await workspaceApi.suspend(workspaceId);
      await loadDetail(workspaceId);
    });
  };

  const openPath = async (filePath: string): Promise<void> => {
    if (!workspaceId) return;
    const res = await run('open', async () => workspaceApi.readFile(workspaceId, filePath));
    if (!res) return;
    const file = res.file;
    if (file.binary) {
      setOpenFile({ path: file.path, binary: true, content: '', revision: '', bytes: file.bytes, totalLines: 0, truncated: false, mimeType: file.mimeType });
      setEditContent('');
    } else {
      setOpenFile({
        path: file.path,
        binary: false,
        content: file.content,
        revision: file.revision,
        bytes: file.bytes,
        totalLines: file.totalLines,
        truncated: file.truncated,
        mimeType: null,
      });
      setEditContent(file.content);
    }
    setRenameValue(baseName(file.path));
  };

  const handleSaveFile = (): void => {
    if (!workspaceId || !openFile || openFile.binary) return;
    void run('save-file', async () => {
      const saved: { file: WorkspaceFileWrite } = await workspaceApi.writeFile(workspaceId, openFile.path, editContent, openFile.revision);
      setOpenFile({ ...openFile, content: editContent, revision: saved.file.revision, bytes: saved.file.bytes });
      setNotice({ tone: 'ok', text: `Saved ${openFile.path} · ${formatBytes(saved.file.bytes)}` });
      await loadFiles(workspaceId, cwdPath);
    });
  };

  const handleCreateEntry = (): void => {
    if (!workspaceId || !newEntry.kind || !newEntry.name.trim()) return;
    const target = joinPath(cwdPath, newEntry.name);
    void run('create-entry', async () => {
      if (newEntry.kind === 'folder') {
        await workspaceApi.mkdir(workspaceId, target);
      } else {
        await workspaceApi.writeFile(workspaceId, target, '');
        await openPath(target);
      }
      setNewEntry({ kind: null, name: '' });
      await loadFiles(workspaceId, cwdPath);
    });
  };

  const handleRenameOpen = (): void => {
    if (!workspaceId || !openFile || !renameValue.trim()) return;
    const target = joinPath(cwdPath, renameValue);
    if (target === openFile.path) return;
    void run('rename', async () => {
      await workspaceApi.rename(workspaceId, openFile.path, target);
      setOpenFile({ ...openFile, path: target });
      await loadFiles(workspaceId, cwdPath);
      setNotice({ tone: 'ok', text: `Renamed to ${target}.` });
    });
  };

  const handleDeleteOpen = (): void => {
    if (!workspaceId || !openFile) return;
    if (typeof window !== 'undefined' && !window.confirm(`Delete ${openFile.path}? This cannot be undone from the workspace.`)) return;
    void run('delete-file', async () => {
      await workspaceApi.deleteFile(workspaceId, openFile.path);
      setOpenFile(null);
      setEditContent('');
      await loadFiles(workspaceId, cwdPath);
    });
  };

  const handleSearch = (): void => {
    if (!workspaceId || !searchQuery.trim()) {
      setSearchResults(null);
      return;
    }
    void run('search', async () => {
      const res = await workspaceApi.search(workspaceId, searchQuery.trim());
      setSearchResults(res.search.matches);
      if (res.search.matches.length === 0) setNotice({ tone: 'info', text: 'No matches in the workspace.' });
    });
  };

  const handleStartTerminal = (): void => {
    if (!workspaceId) return;
    void run('start-terminal', async () => {
      const res = await workspaceApi.startTerminal(workspaceId);
      setSelectedProcessId(res.process.processId);
      await loadProcesses(workspaceId);
      setTab('terminal');
    });
  };

  const handleStartProcess = (): void => {
    if (!workspaceId || !processCommand.trim()) return;
    void run('start-process', async () => {
      const res = await workspaceApi.startProcess(workspaceId, {
        command: processCommand.trim(),
        ...(processCwd.trim() ? { cwd: processCwd.trim() } : {}),
        timeoutMs: 30 * 60_000,
      });
      setSelectedProcessId(res.process.processId);
      setProcessCommand('');
      await loadProcesses(workspaceId);
      setNotice({ tone: 'ok', text: `Started ${res.process.command} (${res.process.processId}).` });
    });
  };

  const handleStopProcess = (processId: string): void => {
    if (!workspaceId) return;
    void run('stop-process', async () => {
      await workspaceApi.stopProcess(workspaceId, processId);
      await loadProcesses(workspaceId);
    });
  };

  const handleTerminalInput = async (processId: string, data: string): Promise<void> => {
    if (!workspaceId) throw new Error('Select a workspace before sending terminal input.');
    await workspaceApi.sendInput(workspaceId, processId, data);
  };

  const handleExposePreview = (port: number, exposed: boolean): void => {
    if (!workspaceId) return;
    void run('preview-expose', async () => {
      const res = await workspaceApi.exposePreview(workspaceId, port, exposed);
      setPreviews((prev) => prev.map((item) => (item.port === port ? res.preview : item)));
      setPreviewNonce((n) => n + 1);
    });
  };

  const handleRunTask = (kind: 'install' | 'build' | 'test' | 'lint' | 'format'): void => {
    if (!workspaceId) return;
    void run(`task-${kind}`, async () => {
      let result: WorkspaceCommandResult;
      if (kind === 'install') {
        const res = await workspaceApi.install(workspaceId);
        result = res.result;
      } else {
        const res = await workspaceApi.runTask(workspaceId, kind);
        result = res.result;
      }
      setTaskOutput({ label: kind, result });
      await loadEvents(workspaceId);
      await loadFiles(workspaceId, pathRef.current);
    });
  };

  const handleStartDev = (): void => {
    if (!workspaceId || !project?.suggested.dev) return;
    void run('dev-start', async () => {
      const res = await workspaceApi.startProcess(workspaceId, { command: project.suggested.dev as string, timeoutMs: 30 * 60_000 });
      setSelectedProcessId(res.process.processId);
      await loadProcesses(workspaceId);
      setNotice({ tone: 'ok', text: `Started dev server: ${res.process.command}. Open Preview to inspect detected ports.` });
      setTab('preview');
    });
  };

  const handleDiagnostics = (): void => {
    if (!workspaceId) return;
    void run('lsp', async () => {
      const res = await workspaceApi.lsp(workspaceId, {
        method: 'diagnostics',
        ...(diagnosticPath.trim() ? { path: diagnosticPath.trim() } : {}),
      });
      setDiagnostics(res.lsp);
    });
  };

  const handleGitRefresh = (): void => {
    if (!workspaceId) return;
    void run('git', async () => {
      const [status, diff, branch, log, snaps] = await Promise.all([
        workspaceApi.git(workspaceId, 'status'),
        workspaceApi.git(workspaceId, 'diff'),
        workspaceApi.git(workspaceId, 'branch'),
        workspaceApi.git(workspaceId, 'log'),
        workspaceApi.listSnapshots(workspaceId),
      ]);
      setGitStatus(status.git);
      setGitDiff(diff.git);
      setGitBranch(branch.git);
      setGitLog(log.git);
      setSnapshots(snaps.snapshots);
    });
  };

  const handleCommit = (): void => {
    if (!workspaceId || !commitMessage.trim()) return;
    void run('commit', async () => {
      const res = await workspaceApi.commit(workspaceId, commitMessage.trim());
      setNotice(res.git.ok ? { tone: 'ok', text: 'Committed workspace changes.' } : { tone: 'error', text: res.git.stderr || res.git.stdout || 'Git commit failed.' });
      if (res.git.ok) setCommitMessage('');
      handleGitRefresh();
    });
  };

  const handleSnapshot = (): void => {
    if (!workspaceId) return;
    void run('snapshot', async () => {
      const res = await workspaceApi.snapshot(workspaceId, snapshotLabel.trim() || undefined);
      setSnapshotLabel('');
      setSnapshots((prev) => [res.snapshot, ...prev]);
      setNotice({ tone: 'ok', text: `Snapshot created: ${res.snapshot.files} files, ${formatBytes(res.snapshot.bytes)}.` });
    });
  };

  const handleRestore = (snapshotId: string): void => {
    if (!workspaceId) return;
    if (typeof window !== 'undefined' && !window.confirm('Restore this snapshot? Current workspace files will be replaced.')) return;
    void run('restore', async () => {
      await workspaceApi.restore(workspaceId, snapshotId);
      setOpenFile(null);
      setEditContent('');
      await loadFiles(workspaceId, '');
      setCwdPath('');
      handleGitRefresh();
      setNotice({ tone: 'ok', text: `Restored snapshot ${snapshotId}.` });
    });
  };

  const handleFork = (): void => {
    if (!workspaceId) return;
    void run('fork', async () => {
      const res = await workspaceApi.fork(workspaceId, `${workspace?.name ?? 'Workspace'} fork`);
      await refreshWorkspaces();
      setWorkspaceId(res.workspace.workspaceId);
      setNotice({ tone: 'ok', text: `Forked to ${res.workspace.name}.` });
    });
  };

  const loadArtifacts = async (): Promise<void> => {
    if (!workspaceId) return;
    const all = await walkWorkspaceFiles(workspaceId);
    setArtifactFiles(all);
  };

  const handleOpenArtifact = (filePath: string): void => {
    if (!workspaceId) return;
    setSelectedArtifact(filePath);
    setArtifactPreview(null);
    void run('artifact', async () => {
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
      const ext = extOf(filePath);
      if (IMAGE_EXT.has(ext) || ext === 'pdf') {
        const blob = await workspaceApi.readRawBytes(workspaceId, filePath);
        const url = URL.createObjectURL(blob);
        blobUrlRef.current = url;
        const mime = ext === 'pdf' ? 'application/pdf' : ext === 'svg' ? 'image/svg+xml' : `image/${ext === 'jpg' ? 'jpeg' : ext}`;
        setArtifactPreview({ kind: 'blob', url, mime });
      } else if (TEXT_EXT.has(ext)) {
        const res = await workspaceApi.readFile(workspaceId, filePath);
        if (res.file.binary) setArtifactPreview({ kind: 'meta', text: `Binary file (${formatBytes(res.file.bytes)}). Use Download to inspect it.` });
        else setArtifactPreview({ kind: 'text', text: res.file.content.slice(0, 20000) });
      } else {
        const stat = await workspaceApi.stat(workspaceId, filePath);
        setArtifactPreview({ kind: 'meta', text: `${filePath}\n${formatBytes(stat.stat.size)} · ${new Date(stat.stat.mtimeMs).toLocaleString()}` });
      }
    });
  };

  const handleDownloadArtifact = (filePath: string): void => {
    if (!workspaceId) return;
    void run('download', async () => {
      const blob = await workspaceApi.readRawBytes(workspaceId, filePath);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = baseName(filePath);
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    });
  };

  const handleOpenResearch = (filePath: string): void => {
    if (!workspaceId) return;
    void run('research-open', async () => {
      const res = await workspaceApi.readFile(workspaceId, filePath);
      if (res.file.binary) {
        setNotice({ tone: 'info', text: `${filePath} is binary; download it from Artifacts.` });
        return;
      }
      setResearchPath(filePath);
      setResearchContent(res.file.content);
      setResearchRevision(res.file.revision);
      setResearchDirty(false);
    });
  };

  const handleNewResearchNote = (): void => {
    if (!workspaceId) return;
    void run('research-new', async () => {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const filePath = `research/notes/note-${stamp}.md`;
      const content = '# Research note\n\n## Question\n\n## Evidence\n\n## Sources\n';
      await workspaceApi.writeFile(workspaceId, filePath, content);
      setResearchPath(filePath);
      setResearchContent(content);
      setResearchDirty(false);
      setResearchRevision(undefined);
      const all = await walkWorkspaceFiles(workspaceId);
      setResearchFiles(all.filter((file) => file.startsWith('research/') || file.startsWith('reports/') || extOf(file) === 'md'));
    });
  };

  const handleSaveResearch = (): void => {
    if (!workspaceId || !researchPath) return;
    void run('research-save', async () => {
      const saved = await workspaceApi.writeFile(workspaceId, researchPath, researchContent, researchRevision);
      setResearchRevision(saved.file.revision);
      setResearchDirty(false);
      setNotice({ tone: 'ok', text: `Saved ${researchPath}.` });
    });
  };

  const handleRefreshTools = (): void => {
    if (!workspaceId) return;
    void run('tools', async () => {
      const res = await workspaceApi.listTools(workspaceId);
      setTools(res.tools);
      setSelectedToolId((prev) => (prev && res.tools.some((item) => item.id === prev) ? prev : res.tools[0]?.id ?? null));
    });
  };

  const handleCreateTool = (): void => {
    if (!workspaceId) return;
    void run('tool-create', async () => {
      const schema = JSON.parse(toolDraft.inputSchema) as unknown;
      const tests = toolDraft.tests.trim() ? JSON.parse(toolDraft.tests) as unknown : [];
      const capabilities = toolDraft.capabilities.split(',').map((item) => item.trim()).filter(Boolean);
      const res = await workspaceApi.createTool(workspaceId, {
        name: toolDraft.name.trim(),
        description: toolDraft.description.trim(),
        runtime: toolDraft.runtime,
        implementationPath: toolDraft.implementationPath.trim(),
        inputSchema: schema,
        capabilities,
        executionPolicy: { timeoutMs: Number(toolDraft.timeoutMs) || 30000 },
        tests,
      });
      setTools((prev) => [...prev.filter((item) => item.id !== res.tool.id), res.tool]);
      setSelectedToolId(res.tool.id);
      setToolDraftOpen(false);
      setToolRunResult(null);
      setToolTestReport(null);
      setNotice({ tone: 'ok', text: `Registered ${res.tool.name} v${res.tool.version}.` });
    });
  };

  const handleToolTest = (toolId: string): void => {
    if (!workspaceId) return;
    void run('tool-test', async () => {
      const res = await workspaceApi.testTool(workspaceId, toolId);
      setToolTestReport(res.report);
      setToolRunResult(null);
    });
  };

  const handleToolRun = (toolId: string): void => {
    if (!workspaceId) return;
    void run('tool-run', async () => {
      const input = JSON.parse(toolInput) as Record<string, unknown>;
      const res = await workspaceApi.runTool(workspaceId, toolId, input);
      setToolRunResult(res.result);
      setToolTestReport(null);
    });
  };

  const handleToolToggle = (tool: WorkspaceToolRecordView): void => {
    if (!workspaceId) return;
    void run('tool-toggle', async () => {
      const res = await workspaceApi.setToolEnabled(workspaceId, tool.id, !tool.enabled);
      setTools((prev) => prev.map((item) => (item.id === tool.id ? res.tool : item)));
    });
  };

  const handleToolDelete = (tool: WorkspaceToolRecordView): void => {
    if (!workspaceId) return;
    if (typeof window !== 'undefined' && !window.confirm(`Remove script tool ${tool.name}? Its versions are removed from the registry.`)) return;
    void run('tool-delete', async () => {
      await workspaceApi.deleteTool(workspaceId, tool.id);
      setTools((prev) => prev.filter((item) => item.id !== tool.id));
      setSelectedToolId((prev) => (prev === tool.id ? null : prev));
    });
  };

  const selectedTool = tools.find((item) => item.id === selectedToolId) ?? null;
  const attached = attachedHere;
  const visibleArtifacts = artifactShowAll
    ? artifactFiles
    : artifactFiles.filter((file) => {
        const lower = file.toLowerCase();
        const ext = extOf(lower);
        return lower.startsWith('artifacts/') || lower.startsWith('reports/') || lower.startsWith('output/') || lower.startsWith('dist/')
          || IMAGE_EXT.has(ext) || ext === 'pdf' || ext === 'csv';
      });

  const breadcrumbs = cwdPath.split('/').filter(Boolean);
  const dirty = Boolean(openFile && !openFile.binary && editContent !== openFile.content);

  return (
    <div className={styles.root}>
      <div className={styles.topbar}>
        <div className={styles.workspacePicker}>
          <select
            className={styles.select}
            aria-label="Workspace"
            value={workspaceId ?? ''}
            onChange={(event) => setWorkspaceId(event.target.value || null)}
          >
            {workspaces.length === 0 && <option value="">No workspaces</option>}
            {workspaces.map((item) => (
              <option key={item.workspaceId} value={item.workspaceId}>
                {item.name} · {item.workspaceId.slice(-4)}
              </option>
            ))}
          </select>
          <button type="button" className={styles.iconButton} onClick={handleCreateWorkspace} disabled={busy === 'create'} title="New workspace" aria-label="New workspace">
            <Plus size={15} aria-hidden="true" />
          </button>
        </div>
        {isolation && (
          <span
            className={styles.statusChip}
            data-tone={isolation.enforced ? 'ok' : workspace?.policy.executionProfile === 'trusted-local' ? 'warn' : 'danger'}
            title={isolation.detail}
          >
            {isolation.enforced ? <CheckCircle2 size={12} aria-hidden="true" /> : <AlertTriangle size={12} aria-hidden="true" />}
            {isolation.enforced
              ? isolation.adapter === 'vercel-sandbox' ? 'Vercel Sandbox isolated' : 'OS isolated'
              : workspace?.policy.executionProfile === 'trusted-local' ? 'Trusted-local' : 'Isolation unavailable'}
          </span>
        )}
        {workspace && (
          <span className={styles.metaChip} title="Execution profile and network policy">
            {workspace.policy.executionProfile === 'isolated' ? 'isolated' : 'trusted-local'} · net {workspace.policy.networkMode}
          </span>
        )}
        {conversationId && workspace && !attached && (
          <button type="button" className={styles.textButton} onClick={handleAttachConversation} disabled={busy === 'attach'}>
            Attach chat
          </button>
        )}
        {attached && <span className={styles.attachedChip}>Chat attached</span>}
        <span className={styles.topbarSpacer} />
        {busy && <span className={styles.busyDot} aria-label={`Working: ${busy}`} />}
        <button
          type="button"
          className={styles.iconButton}
          data-active={activityOpen}
          onClick={() => setActivityOpen((prev) => !prev)}
          title="Activity timeline"
          aria-label="Toggle activity timeline"
        >
          <RefreshCw size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={styles.iconButton}
          data-active={settingsOpen}
          onClick={() => setSettingsOpen((prev) => !prev)}
          title="Workspace policy"
          aria-label="Toggle workspace policy"
        >
          <Settings2 size={15} aria-hidden="true" />
        </button>
      </div>

      {notice && (
        <div className={styles.notice} data-tone={notice.tone} role="status">
          <span className={styles.noticeText}>{notice.text}</span>
          <button type="button" className={styles.noticeClose} onClick={() => setNotice(null)} aria-label="Dismiss notice">
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      {workspace && workspace.status === 'suspended' && (
        <div className={styles.suspendedBar}>
          <AlertTriangle size={13} aria-hidden="true" />
          <span>Workspace is suspended. Files stay readable; commands and process starts are blocked until you resume it.</span>
          <button type="button" className={styles.textButton} onClick={handleSuspendToggle}>Resume</button>
        </div>
      )}

      {workspace && workspace.status !== 'suspended' && workspace.lifecycle && workspace.lifecycle.state !== 'ready' && (
        <div className={styles.suspendedBar}>
          <AlertTriangle size={13} aria-hidden="true" />
          <span>
            Workspace state: {workspace.lifecycle.state}
            {workspace.lifecycle.reason ? ` — ${workspace.lifecycle.reason}` : ''}
          </span>
        </div>
      )}

      {settingsOpen && workspace && (
        <div className={styles.settingsPanel}>
          <div className={styles.settingsGrid}>
            <label className={styles.field}>
              <span>Execution profile</span>
              <select
                className={styles.select}
                value={policyDraft.executionProfile}
                onChange={(event) => setPolicyDraft((prev) => ({ ...prev, executionProfile: event.target.value as 'isolated' | 'trusted-local' }))}
              >
                <option value="isolated">isolated (OS sandbox; uses Vercel Sandbox on serverless)</option>
                <option value="trusted-local">trusted-local (policy only; no OS isolation)</option>
              </select>
            </label>
            <label className={styles.field}>
              <span>Network mode</span>
              <select
                className={styles.select}
                value={policyDraft.networkMode}
                onChange={(event) => setPolicyDraft((prev) => ({ ...prev, networkMode: event.target.value as 'restricted' | 'open' }))}
              >
                <option value="restricted">restricted (no egress)</option>
                <option value="open">open (egress allowed inside sandbox)</option>
              </select>
            </label>
            <label className={styles.field}>
              <span>Timeout (ms)</span>
              <input
                className={styles.input}
                type="number"
                min={1000}
                max={900000}
                value={policyDraft.timeoutMs}
                onChange={(event) => setPolicyDraft((prev) => ({ ...prev, timeoutMs: Number(event.target.value) || 0 }))}
              />
            </label>
            <label className={styles.field}>
              <span>Max processes</span>
              <input
                className={styles.input}
                type="number"
                min={1}
                max={128}
                value={policyDraft.maxProcesses}
                onChange={(event) => setPolicyDraft((prev) => ({ ...prev, maxProcesses: Number(event.target.value) || 1 }))}
              />
            </label>
            <label className={styles.field}>
              <span>Memory limit (MB)</span>
              <input
                className={styles.input}
                type="number"
                min={64}
                max={16384}
                value={policyDraft.memoryMb}
                onChange={(event) => setPolicyDraft((prev) => ({ ...prev, memoryMb: Number(event.target.value) || 64 }))}
              />
            </label>
          </div>
          <div className={styles.toggleRow}>
            <label className={styles.checkbox}>
              <input type="checkbox" checked={policyDraft.allowDependencyInstall} onChange={(event) => setPolicyDraft((prev) => ({ ...prev, allowDependencyInstall: event.target.checked }))} />
              <span>Allow dependency installs</span>
            </label>
            <label className={styles.checkbox}>
              <input type="checkbox" checked={policyDraft.allowGitCommit} onChange={(event) => setPolicyDraft((prev) => ({ ...prev, allowGitCommit: event.target.checked }))} />
              <span>Allow git commits</span>
            </label>
            <label className={styles.checkbox}>
              <input type="checkbox" checked={policyDraft.allowScriptTools} onChange={(event) => setPolicyDraft((prev) => ({ ...prev, allowScriptTools: event.target.checked }))} />
              <span>Allow script tools</span>
            </label>
            <label className={styles.checkbox}>
              <input type="checkbox" checked={policyDraft.previewExposed} onChange={(event) => setPolicyDraft((prev) => ({ ...prev, previewExposed: event.target.checked }))} />
              <span>Expose new previews internally</span>
            </label>
          </div>
          {isolation && (
            <p className={styles.isolationLine} data-tone={isolation.canExecute ? 'ok' : 'warn'}>
              <strong>{isolation.adapter === 'bubblewrap' ? 'bubblewrap' : isolation.adapter === 'vercel-sandbox' ? 'Vercel Sandbox' : isolation.adapter}</strong> · fs {isolation.filesystemIsolation ? 'enforced' : 'not enforced'} · net {isolation.networkIsolation ? 'isolated' : 'not isolated'} · terminal {isolation.ptyAvailable ? 'available' : 'unavailable'}{isolation.refusalReason ? ` · ${isolation.refusalReason}` : ''}
            </p>
          )}
          <div className={styles.settingsActions}>
            <button type="button" className={styles.primaryButton} onClick={handleSaveSettings} disabled={busy === 'settings'}>
              <Save size={13} aria-hidden="true" /> Apply policy
            </button>
            <button type="button" className={styles.ghostButton} onClick={handleSuspendToggle}>
              {workspace.status === 'suspended' ? 'Resume workspace' : 'Suspend workspace'}
            </button>
            <span className={styles.hint}>Changing policy or limits stops running processes so the new profile applies uniformly.</span>
          </div>
        </div>
      )}

      {!booted ? (
        <div className={styles.emptyState}>Loading workspace…</div>
      ) : !workspace || !workspaceId ? (
        <div className={styles.emptyState}>
          <div className={styles.emptyCard}>
            <div className={styles.emptyIcon} aria-hidden="true"><Terminal size={22} /></div>
            <h3>No execution workspace yet</h3>
            <p>
              A workspace is a persistent directory with terminals, background processes, development tasks and previews.
              It stays attached to its conversation and is shared with the agent tools.
            </p>
            <button type="button" className={styles.primaryButton} onClick={handleCreateWorkspace} disabled={busy === 'create'}>
              <Plus size={14} aria-hidden="true" /> Create workspace{conversationId ? ' for this chat' : ''}
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className={styles.tabBar} role="tablist" aria-label="Workspace surfaces">
            {TABS.map((item) => {
              const Icon = item.icon;
              const activeTab = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={activeTab}
                  className={styles.tab}
                  data-active={activeTab}
                  onClick={() => setTab(item.id)}
                >
                  <Icon size={14} aria-hidden="true" />
                  <span>{item.label}</span>
                  {item.id === 'processes' && processes.some((p) => p.status === 'running') && <span className={styles.tabDot} aria-hidden="true" />}
                </button>
              );
            })}
          </div>

          <div className={styles.shell}>
            <div className={styles.main}>
              {tab === 'explorer' && (
                <div className={styles.explorerLayout}>
                  <div className={styles.filePane}>
                    <div className={styles.toolbar}>
                      <button type="button" className={styles.iconButton} onClick={() => setCwdPath('')} title="Workspace root" aria-label="Workspace root">
                        <Folder size={14} aria-hidden="true" />
                      </button>
                      <div className={styles.breadcrumbs}>
                        <button type="button" className={styles.crumb} onClick={() => setCwdPath('')}>root</button>
                        {breadcrumbs.map((part, index) => {
                          const target = breadcrumbs.slice(0, index + 1).join('/');
                          return (
                            <span key={target} className={styles.crumbWrap}>
                              <ChevronRight size={11} aria-hidden="true" />
                              <button type="button" className={styles.crumb} onClick={() => setCwdPath(target)}>{part}</button>
                            </span>
                          );
                        })}
                      </div>
                      <span className={styles.topbarSpacer} />
                      <button type="button" className={styles.iconButton} onClick={() => setNewEntry({ kind: 'file', name: '' })} title="New file" aria-label="New file">
                        <FilePlus size={14} aria-hidden="true" />
                      </button>
                      <button type="button" className={styles.iconButton} onClick={() => setNewEntry({ kind: 'folder', name: '' })} title="New folder" aria-label="New folder">
                        <FolderPlus size={14} aria-hidden="true" />
                      </button>
                      <button type="button" className={styles.iconButton} onClick={() => void loadFiles(workspaceId, cwdPath)} title="Refresh files" aria-label="Refresh files">
                        <RefreshCw size={13} aria-hidden="true" />
                      </button>
                    </div>
                    <div className={styles.searchRow}>
                      <Search size={13} aria-hidden="true" />
                      <input
                        className={styles.searchInput}
                        placeholder="Search workspace text…"
                        value={searchQuery}
                        onChange={(event) => setSearchQuery(event.target.value)}
                        onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) handleSearch(); }}
                      />
                      <button type="button" className={styles.smallButton} onClick={handleSearch} disabled={busy === 'search'}>Search</button>
                      {searchResults && (
                        <button type="button" className={styles.iconButton} onClick={() => { setSearchResults(null); setSearchQuery(''); }} aria-label="Clear search">
                          <X size={12} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                    {newEntry.kind && (
                      <div className={styles.inlineForm}>
                        <input
                          className={styles.input}
                          autoFocus
                          placeholder={newEntry.kind === 'file' ? 'new-file.ts' : 'new-folder'}
                          value={newEntry.name}
                          onChange={(event) => setNewEntry((prev) => ({ ...prev, name: event.target.value }))}
                          onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) handleCreateEntry(); if (event.key === 'Escape') setNewEntry({ kind: null, name: '' }); }}
                        />
                        <button type="button" className={styles.smallButton} onClick={handleCreateEntry}>Create</button>
                        <button type="button" className={styles.iconButton} onClick={() => setNewEntry({ kind: null, name: '' })} aria-label="Cancel">
                          <X size={12} aria-hidden="true" />
                        </button>
                      </div>
                    )}
                    {searchResults ? (
                      <div className={styles.fileList} role="list">
                        {searchResults.length === 0 && <div className={styles.muted}>No matches.</div>}
                        {searchResults.map((match, index) => (
                          <button
                            key={`${match.path}:${match.line}:${index}`}
                            type="button"
                            role="listitem"
                            className={styles.searchHit}
                            onClick={() => { setSearchResults(null); void openPath(match.path); }}
                          >
                            <span className={styles.hitPath}>{match.path}:{match.line}</span>
                            <span className={styles.hitText}>{match.text}</span>
                          </button>
                        ))}
                      </div>
                    ) : (
                      <div className={styles.fileList} role="list">
                        {entries.length === 0 && <div className={styles.muted}>Empty directory. Create a file or run a command.</div>}
                        {entries.map((entry) => (
                          <button
                            key={entry.path}
                            type="button"
                            role="listitem"
                            className={styles.fileRow}
                            data-active={openFile?.path === entry.path}
                            onClick={() => {
                              if (entry.kind === 'directory') {
                                setCwdPath(entry.path);
                                setOpenFile(null);
                              } else if (entry.kind === 'file') {
                                void openPath(entry.path);
                              }
                            }}
                          >
                            {entry.kind === 'directory'
                              ? <Folder size={14} aria-hidden="true" />
                              : <File size={14} aria-hidden="true" />}
                            <span className={styles.fileName}>{entry.name}</span>
                            {entry.kind === 'directory' && <ChevronRight size={12} className={styles.rowChevron} aria-hidden="true" />}
                            <span className={styles.fileMeta}>{entry.kind === 'file' ? formatBytes(entry.size) : 'dir'}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className={styles.editorPane}>
                    {openFile ? (
                      <>
                        <div className={styles.toolbar}>
                          <span className={styles.editorPath} title={openFile.path}>{openFile.path}</span>
                          {!openFile.binary && <span className={styles.dirtyDot} data-dirty={dirty} title={dirty ? 'Unsaved changes' : 'Saved'} />}
                          <span className={styles.topbarSpacer} />
                          {!openFile.binary && (
                            <button type="button" className={styles.primaryButton} onClick={handleSaveFile} disabled={!dirty || busy === 'save-file'}>
                              <Save size={13} aria-hidden="true" /> Save
                            </button>
                          )}
                          <button type="button" className={styles.iconButton} onClick={() => void openPath(openFile.path)} title="Reload from disk" aria-label="Reload file">
                            <RotateCcw size={13} aria-hidden="true" />
                          </button>
                          <button type="button" className={styles.iconButton} onClick={handleDeleteOpen} title="Delete file" aria-label="Delete file">
                            <Trash2 size={13} aria-hidden="true" />
                          </button>
                        </div>
                        <div className={styles.renameRow}>
                          <input
                            className={styles.input}
                            value={renameValue}
                            onChange={(event) => setRenameValue(event.target.value)}
                            aria-label="Rename file to"
                          />
                          <button type="button" className={styles.smallButton} onClick={handleRenameOpen} disabled={!renameValue.trim() || busy === 'rename'}>Rename</button>
                          <span className={styles.fileMeta}>{formatBytes(openFile.bytes)} · {openFile.totalLines} lines{openFile.truncated ? ` · window truncated at ${openFile.content.length} chars` : ''}</span>
                        </div>
                        {openFile.binary ? (
                          <div className={styles.binaryBox}>
                            <Package size={20} aria-hidden="true" />
                            <p>Binary file ({openFile.mimeType ?? 'application/octet-stream'}, {formatBytes(openFile.bytes)}).</p>
                            <button type="button" className={styles.ghostButton} onClick={() => handleDownloadArtifact(openFile.path)}>
                              <Download size={13} aria-hidden="true" /> Download
                            </button>
                          </div>
                        ) : (
                          <textarea
                            className={styles.editor}
                            spellCheck={false}
                            value={editContent}
                            onChange={(event) => setEditContent(event.target.value)}
                            aria-label={`Editor for ${openFile.path}`}
                          />
                        )}
                      </>
                    ) : (
                      <div className={styles.binaryBox}>
                        <File size={20} aria-hidden="true" />
                        <p>Select a file to view or edit it. Changes are read from disk, not a cached snapshot.</p>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {tab === 'terminal' && (
                <WorkspaceTerminal
                  active={active && tab === 'terminal'}
                  workspaceId={workspaceId}
                  isolation={isolation}
                  processes={processes}
                  selectedProcessId={selectedProcessId}
                  onSelectProcess={setSelectedProcessId}
                  onStartTerminal={handleStartTerminal}
                  starting={busy === 'start-terminal'}
                  onStopProcess={handleStopProcess}
                  onOpenPolicy={() => setSettingsOpen(true)}
                  onSendInput={handleTerminalInput}
                  logText={logText}
                  logMeta={logMeta}
                />
              )}

              {tab === 'processes' && (
                <div className={styles.processView}>
                  <div className={styles.toolbar}>
                    <input
                      className={styles.input}
                      placeholder="Command to start in background (e.g. npm run dev)"
                      value={processCommand}
                      onChange={(event) => setProcessCommand(event.target.value)}
                      onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) handleStartProcess(); }}
                    />
                    <input
                      className={`${styles.input} ${styles.inputNarrow}`}
                      placeholder="cwd (optional)"
                      value={processCwd}
                      onChange={(event) => setProcessCwd(event.target.value)}
                    />
                    <button type="button" className={styles.primaryButton} onClick={handleStartProcess} disabled={!processCommand.trim() || busy === 'start-process'}>
                      <Play size={13} aria-hidden="true" /> Start
                    </button>
                    <button type="button" className={styles.iconButton} onClick={() => void loadProcesses(workspaceId)} aria-label="Refresh processes">
                      <RefreshCw size={13} aria-hidden="true" />
                    </button>
                  </div>
                  <div className={styles.processLayout}>
                    <div className={styles.processList}>
                      {processes.length === 0 && <div className={styles.muted}>No processes yet. Start a dev server or background command.</div>}
                      {processes.map((proc) => (
                        <button
                          key={proc.processId}
                          type="button"
                          className={styles.processRow}
                          data-active={selectedProcessId === proc.processId}
                          onClick={() => setSelectedProcessId(proc.processId)}
                        >
                          <span className={styles.statusDot} data-status={proc.status} aria-hidden="true" />
                          <span className={styles.processCopy}>
                            <span className={styles.processCommand}>{proc.command}</span>
                            <span className={styles.fileMeta}>
                              {proc.status}{proc.exitCode !== null ? ` · exit ${proc.exitCode}` : ''}{proc.pid ? ` · pid ${proc.pid}` : ''}{proc.interactive ? ' · pty' : ''}
                              {proc.detectedPorts?.length ? ` · port ${proc.detectedPorts.join(', ')}` : ''}
                            </span>
                          </span>
                          {proc.status === 'running' && (
                            <span
                              role="button"
                              tabIndex={0}
                              className={styles.stopInline}
                              onClick={(event) => { event.stopPropagation(); handleStopProcess(proc.processId); }}
                              onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.stopPropagation(); handleStopProcess(proc.processId); } }}
                              aria-label={`Stop ${proc.processId}`}
                            >
                              <Square size={12} aria-hidden="true" />
                            </span>
                          )}
                        </button>
                      ))}
                    </div>
                    <div className={styles.processDetail}>
                      {selectedProcess ? (
                        <>
                          <div className={styles.toolbar}>
                            <span className={styles.processCommand}>{selectedProcess.command}</span>
                            <span className={styles.topbarSpacer} />
                            <span className={styles.fileMeta}>
                              {selectedProcess.status} · seq {logMeta?.outputSeq ?? selectedProcess.outputSeq} · {logMeta?.outputRetained === false ? 'log limited' : 'log retained'}
                            </span>
                            {selectedProcess.status === 'running' && (
                              <button type="button" className={styles.dangerButton} onClick={() => handleStopProcess(selectedProcess.processId)}>
                                <Square size={12} aria-hidden="true" /> Stop
                              </button>
                            )}
                            {previews.length > 0 && (
                              <button type="button" className={styles.smallButton} onClick={() => setTab('preview')}>
                                <Globe size={12} aria-hidden="true" /> Preview
                              </button>
                            )}
                          </div>
                          {selectedProcess.note && <p className={styles.warnText}>{selectedProcess.note}</p>}
                          <pre className={styles.logBox}>{logText || (selectedProcess.status === 'running' ? 'Waiting for output…' : '(no output recorded)')}</pre>
                        </>
                      ) : (
                        <div className={styles.muted}>Select a process to stream its log. Output is read incrementally from the workspace process store.</div>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {tab === 'preview' && (
                <div className={styles.previewView}>
                  <div className={styles.toolbar}>
                    <span className={styles.sectionLabel}>Detected previews</span>
                    <div className={styles.pillRow}>
                      {previews.length === 0 && <span className={styles.muted}>Start a dev server to detect a listening port from its output.</span>}
                      {previews.map((preview) => (
                        <button
                          key={preview.port}
                          type="button"
                          className={styles.previewChip}
                          onClick={() => { setPreviewNonce((n) => n + 1); }}
                          title="Reload preview"
                        >
                          <span className={styles.statusDot} data-status={preview.exposed ? 'running' : 'exited'} aria-hidden="true" />
                          :{preview.port} · {preview.exposed ? 'exposed' : 'internal'}
                        </button>
                      ))}
                    </div>
                    <span className={styles.topbarSpacer} />
                    <button type="button" className={styles.iconButton} onClick={() => { void loadProcesses(workspaceId); setPreviewNonce((n) => n + 1); }} aria-label="Refresh previews">
                      <RefreshCw size={13} aria-hidden="true" />
                    </button>
                  </div>
                  {previews.length === 0 ? (
                    <div className={styles.binaryBox}>
                      <Globe size={22} aria-hidden="true" />
                      <p>No preview detected yet. Start an application with a dev script or a background command; ports printed in its output appear here for controlled internal exposure.</p>
                      <button type="button" className={styles.ghostButton} onClick={() => setTab('build')}>Open Build &amp; Test</button>
                    </div>
                  ) : previews.map((preview) => (
                    <div key={preview.port} className={styles.previewBlock}>
                      <div className={styles.toolbar}>
                        <span className={styles.processCommand}>Port {preview.port}</span>
                        <span className={styles.fileMeta}>process {preview.processId ?? '—'}</span>
                        <span className={styles.topbarSpacer} />
                        <button
                          type="button"
                          className={preview.exposed ? styles.ghostButton : styles.primaryButton}
                          onClick={() => handleExposePreview(preview.port, !preview.exposed)}
                        >
                          {preview.exposed ? 'Hide preview' : 'Expose internally'}
                        </button>
                        <select
                          className={styles.select}
                          aria-label="Preview width"
                          value={previewWidth}
                          onChange={(event) => setPreviewWidth(event.target.value as 'full' | 'tablet' | 'phone')}
                        >
                          <option value="full">Full width</option>
                          <option value="tablet">Tablet 768</option>
                          <option value="phone">Phone 390</option>
                        </select>
                        {preview.exposed && (
                          <a
                            className={styles.smallButton}
                            href={`${preview.url}?preview=${previewNonce}`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            <ExternalLink size={12} aria-hidden="true" /> New tab
                          </a>
                        )}
                      </div>
                      <p className={styles.hint}>
                        {preview.exposed
                          ? 'The internal proxy only reaches this loopback port and rewrites root-relative HTML/CSS/JS imports. Paths built dynamically in app code may still need a relative base.'
                          : 'Previews stay internal until explicitly exposed. Exposing routes requests through the authenticated workspace proxy.'}
                      </p>
                      {preview.exposed ? (
                        <div className={styles.previewFrameWrap} data-width={previewWidth}>
                          <iframe
                            key={`${preview.port}:${previewNonce}:${preview.exposed}`}
                            className={styles.previewFrame}
                            title={`Preview on port ${preview.port}`}
                            src={`${preview.url}?preview=${previewNonce}`}
                            sandbox="allow-scripts allow-same-origin allow-forms allow-modals"
                          />
                        </div>
                      ) : (
                        <div className={styles.binaryBox}>
                          <Globe size={20} aria-hidden="true" />
                          <p>Preview on port {preview.port} is present but not exposed.</p>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {tab === 'changes' && (
                <div className={styles.scrollPane}>
                  <div className={styles.toolbar}>
                    <span className={styles.sectionLabel}><GitBranch size={13} aria-hidden="true" /> Git</span>
                    <button type="button" className={styles.smallButton} onClick={handleGitRefresh} disabled={busy === 'git'}>
                      <RefreshCw size={12} aria-hidden="true" /> Refresh
                    </button>
                    <span className={styles.topbarSpacer} />
                    <button type="button" className={styles.ghostButton} onClick={handleFork} disabled={busy === 'fork'}>
                      Fork workspace
                    </button>
                  </div>
                  {!gitStatus && <div className={styles.muted}>No git data loaded yet. In a workspace repository, status, branch, log and diff appear here. Initialize one with <code>git init</code> in the terminal or shell.</div>}
                  {gitStatus && (
                    <>
                      <div className={styles.metaGrid}>
                        <div><span className={styles.metaLabel}>Branch</span><code>{gitBranch?.ok ? (gitBranch.stdout.trim() || '(detached)') : gitBranch?.stderr.trim() || 'unavailable'}</code></div>
                        <div><span className={styles.metaLabel}>Status</span><pre className={styles.inlinePre}>{gitStatus.ok ? (gitStatus.stdout.trim() || 'clean') : gitStatus.stderr.trim() || 'not a git repository'}</pre></div>
                      </div>
                      <div className={styles.commitRow}>
                        <input
                          className={styles.input}
                          placeholder="Commit message (requires allowGitCommit policy)"
                          value={commitMessage}
                          onChange={(event) => setCommitMessage(event.target.value)}
                        />
                        <button type="button" className={styles.primaryButton} onClick={handleCommit} disabled={!commitMessage.trim() || busy === 'commit'}>
                          Commit
                        </button>
                      </div>
                      <details className={styles.details} open>
                        <summary>Working tree diff</summary>
                        <pre className={styles.logBox}>{gitDiff?.stdout.trim() || (gitDiff?.ok ? '(no unstaged changes)' : gitDiff?.stderr.trim() || 'unavailable')}</pre>
                      </details>
                      <details className={styles.details}>
                        <summary>Recent commits</summary>
                        <pre className={styles.logBox}>{gitLog?.stdout.trim() || (gitLog?.ok ? '(no commits yet)' : gitLog?.stderr.trim() || 'unavailable')}</pre>
                      </details>
                    </>
                  )}
                  <div className={styles.toolbar}>
                    <span className={styles.sectionLabel}><Camera size={13} aria-hidden="true" /> Snapshots</span>
                  </div>
                  <div className={styles.commitRow}>
                    <input
                      className={styles.input}
                      placeholder="Snapshot label (optional)"
                      value={snapshotLabel}
                      onChange={(event) => setSnapshotLabel(event.target.value)}
                    />
                    <button type="button" className={styles.primaryButton} onClick={handleSnapshot} disabled={busy === 'snapshot'}>
                      Create snapshot
                    </button>
                  </div>
                  {snapshots.length === 0 ? (
                    <div className={styles.muted}>No snapshots. Snapshots copy workspace files (excluding node_modules, caches, .git) into a restorable point.</div>
                  ) : (
                    <div className={styles.snapshotList}>
                      {snapshots.map((snap) => (
                        <div key={snap.snapshotId} className={styles.snapshotRow}>
                          <div className={styles.processCopy}>
                            <span className={styles.processCommand}>{snap.label || snap.snapshotId}</span>
                            <span className={styles.fileMeta}>{new Date(snap.createdAt).toLocaleString()} · {snap.files} files · {formatBytes(snap.bytes)}{snap.excluded.length ? ` · excluded ${snap.excluded.join(', ')}` : ''}</span>
                          </div>
                          <button type="button" className={styles.smallButton} onClick={() => handleRestore(snap.snapshotId)} disabled={busy === 'restore'}>
                            <RotateCcw size={12} aria-hidden="true" /> Restore
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {tab === 'build' && (
                <div className={styles.scrollPane}>
                  <div className={styles.toolbar}>
                    <span className={styles.sectionLabel}><Hammer size={13} aria-hidden="true" /> Project</span>
                    <span className={styles.topbarSpacer} />
                    <button
                      type="button"
                      className={styles.smallButton}
                      onClick={() => { void run('project', async () => { const res = await workspaceApi.project(workspaceId); setProject(res.project); }); }}
                      disabled={busy === 'project'}
                    >
                      <RefreshCw size={12} aria-hidden="true" /> Detect
                    </button>
                  </div>
                  {project ? (
                    <>
                      <div className={styles.metaGrid}>
                        <div><span className={styles.metaLabel}>Ecosystems</span><span>{project.ecosystems.join(', ') || 'none detected'}</span></div>
                        <div><span className={styles.metaLabel}>Frameworks</span><span>{project.frameworks.join(', ') || 'none detected'}</span></div>
                        <div><span className={styles.metaLabel}>Manifests</span><span>{project.manifests.join(', ') || 'none'}</span></div>
                        <div><span className={styles.metaLabel}>Package managers</span><span>{project.packageManagers.join(', ') || 'none'}</span></div>
                        <div><span className={styles.metaLabel}>Language servers</span><span>{project.languageServers.join(', ') || 'none available'}</span></div>
                      </div>
                      <pre className={styles.suggestedBox}>{Object.entries(project.suggested).map(([key, value]) => `${key.padEnd(8)} ${value ?? '—'}`).join('\n')}</pre>
                      <div className={styles.buttonRow}>
                        <button type="button" className={styles.primaryButton} onClick={() => handleRunTask('install')} disabled={busy === 'task-install'}>
                          Install dependencies
                        </button>
                        <button type="button" className={styles.ghostButton} onClick={() => handleRunTask('build')} disabled={busy === 'task-build'}>Build</button>
                        <button type="button" className={styles.ghostButton} onClick={() => handleRunTask('test')} disabled={busy === 'task-test'}>Test</button>
                        <button type="button" className={styles.ghostButton} onClick={() => handleRunTask('lint')} disabled={busy === 'task-lint'}>Lint</button>
                        <button type="button" className={styles.ghostButton} onClick={() => handleRunTask('format')} disabled={busy === 'task-format'}>Format</button>
                        <button type="button" className={styles.ghostButton} onClick={handleStartDev} disabled={!project.suggested.dev || busy === 'dev-start'}>Start dev server</button>
                      </div>
                      {!workspace.policy.allowDependencyInstall && (
                        <p className={styles.hint}>Dependency installs are disabled by workspace policy. Enable “Allow dependency installs” in the policy panel; installs also need network access when the registry is remote.</p>
                      )}
                    </>
                  ) : (
                    <div className={styles.muted}>Detecting project…</div>
                  )}
                  {taskOutput && (
                    <div className={styles.taskResult}>
                      <div className={styles.toolbar}>
                        <span className={styles.sectionLabel}>{taskOutput.label}</span>
                        <span className={styles.statusChip} data-tone={taskOutput.result.status === 'success' ? 'ok' : 'danger'}>
                          {taskOutput.result.status} · exit {taskOutput.result.exitCode ?? '—'} · {taskOutput.result.durationMs} ms
                        </span>
                      </div>
                      {taskOutput.result.error && <p className={styles.warnText}>{taskOutput.result.error}</p>}
                      <pre className={styles.logBox}>{[taskOutput.result.stdout, taskOutput.result.stderr].filter(Boolean).join('\n') || '(no output)'}</pre>
                    </div>
                  )}
                  <div className={styles.toolbar}>
                    <span className={styles.sectionLabel}>Language diagnostics</span>
                  </div>
                  <div className={styles.commitRow}>
                    <input
                      className={styles.input}
                      placeholder="File path for diagnostics (e.g. src/app.ts)"
                      value={diagnosticPath}
                      onChange={(event) => setDiagnosticPath(event.target.value)}
                    />
                    <button type="button" className={styles.primaryButton} onClick={handleDiagnostics} disabled={busy === 'lsp'}>Diagnostics</button>
                  </div>
                  {diagnostics && (
                    <pre className={styles.logBox}>
                      {diagnostics.available
                        ? diagnostics.state === 'ok'
                          ? JSON.stringify(diagnostics.result, null, 2)
                          : `${diagnostics.state}: ${diagnostics.reason ?? 'unavailable'}`
                        : `LSP unavailable: ${diagnostics.reason ?? 'not supported on this host'}`}
                    </pre>
                  )}
                </div>
              )}

              {tab === 'artifacts' && (
                <div className={styles.artifactsLayout}>
                  <div className={styles.filePane}>
                    <div className={styles.toolbar}>
                      <span className={styles.sectionLabel}><Package size={13} aria-hidden="true" /> Artifacts</span>
                      <span className={styles.topbarSpacer} />
                      <label className={styles.checkbox}>
                        <input type="checkbox" checked={artifactShowAll} onChange={(event) => setArtifactShowAll(event.target.checked)} />
                        <span>All files</span>
                      </label>
                      <button
                        type="button"
                        className={styles.iconButton}
                        onClick={() => { void run('artifacts', loadArtifacts); }}
                        aria-label="Refresh artifacts"
                      >
                        <RefreshCw size={13} aria-hidden="true" />
                      </button>
                    </div>
                    <div className={styles.fileList} role="list">
                      {visibleArtifacts.length === 0 && <div className={styles.muted}>No generated artifacts yet. Reports, images, datasets and build outputs appear here.</div>}
                      {visibleArtifacts.map((filePath) => (
                        <button
                          key={filePath}
                          type="button"
                          role="listitem"
                          className={styles.fileRow}
                          data-active={selectedArtifact === filePath}
                          onClick={() => handleOpenArtifact(filePath)}
                        >
                          <File size={14} aria-hidden="true" />
                          <span className={styles.fileName}>{filePath}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className={styles.editorPane}>
                    {selectedArtifact ? (
                      <>
                        <div className={styles.toolbar}>
                          <span className={styles.editorPath}>{selectedArtifact}</span>
                          <span className={styles.topbarSpacer} />
                          <button type="button" className={styles.smallButton} onClick={() => handleDownloadArtifact(selectedArtifact)}>
                            <Download size={12} aria-hidden="true" /> Download
                          </button>
                        </div>
                        <div className={styles.artifactPreview}>
                          {!artifactPreview && <div className={styles.muted}>Loading preview…</div>}
                          {artifactPreview?.kind === 'text' && <pre className={styles.logBox}>{artifactPreview.text}</pre>}
                          {artifactPreview?.kind === 'meta' && <pre className={styles.logBox}>{artifactPreview.text}</pre>}
                          {artifactPreview?.kind === 'blob' && artifactPreview.mime === 'application/pdf' && (
                            <iframe className={styles.previewFrame} title={selectedArtifact} src={artifactPreview.url} />
                          )}
                          {artifactPreview?.kind === 'blob' && artifactPreview.mime !== 'application/pdf' && (
                            <img className={styles.artifactImage} src={artifactPreview.url} alt={selectedArtifact} />
                          )}
                        </div>
                      </>
                    ) : (
                      <div className={styles.binaryBox}>
                        <Package size={20} aria-hidden="true" />
                        <p>Select an artifact to preview it or download it. Events record the file writes and commands that produced it.</p>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {tab === 'research' && (
                <div className={styles.artifactsLayout}>
                  <div className={styles.filePane}>
                    <div className={styles.toolbar}>
                      <span className={styles.sectionLabel}><BookOpen size={13} aria-hidden="true" /> Research files</span>
                      <span className={styles.topbarSpacer} />
                      <button type="button" className={styles.primaryButton} onClick={handleNewResearchNote} disabled={busy === 'research-new'}>
                        <Plus size={12} aria-hidden="true" /> Note
                      </button>
                    </div>
                    <div className={styles.fileList} role="list">
                      {researchFiles.length === 0 && <div className={styles.muted}>No research notes or reports yet. Create a note, or have the agent save findings under research/ or reports/.</div>}
                      {researchFiles.map((filePath) => (
                        <button
                          key={filePath}
                          type="button"
                          role="listitem"
                          className={styles.fileRow}
                          data-active={researchPath === filePath}
                          onClick={() => handleOpenResearch(filePath)}
                        >
                          <File size={14} aria-hidden="true" />
                          <span className={styles.fileName}>{filePath}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className={styles.editorPane}>
                    {researchPath ? (
                      <>
                        <div className={styles.toolbar}>
                          <span className={styles.editorPath}>{researchPath}</span>
                          <span className={styles.dirtyDot} data-dirty={researchDirty} aria-hidden="true" />
                          <span className={styles.topbarSpacer} />
                          <button type="button" className={styles.primaryButton} onClick={handleSaveResearch} disabled={!researchDirty || busy === 'research-save'}>
                            <Save size={13} aria-hidden="true" /> Save
                          </button>
                        </div>
                        <textarea
                          className={styles.editor}
                          spellCheck={false}
                          value={researchContent}
                          onChange={(event) => { setResearchContent(event.target.value); setResearchDirty(true); }}
                          aria-label={`Research note ${researchPath}`}
                        />
                      </>
                    ) : (
                      <div className={styles.binaryBox}>
                        <BookOpen size={20} aria-hidden="true" />
                        <p>Research notes, saved evidence and reports live in the workspace under <code>research/</code> and <code>reports/</code>. They persist across turns and reloads with full provenance.</p>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {tab === 'capabilities' && <CapabilityPanel />}

              {tab === 'tools' && (
                <div className={styles.toolsView}>
                  <div className={styles.toolbar}>
                    <span className={styles.sectionLabel}><Wrench size={13} aria-hidden="true" /> Script tools</span>
                    <span className={styles.topbarSpacer} />
                    <button type="button" className={styles.primaryButton} onClick={() => setToolDraftOpen((prev) => !prev)}>
                      <Plus size={12} aria-hidden="true" /> Register tool
                    </button>
                    <button type="button" className={styles.iconButton} onClick={handleRefreshTools} aria-label="Refresh tools">
                      <RefreshCw size={13} aria-hidden="true" />
                    </button>
                  </div>
                  {toolDraftOpen && (
                    <div className={styles.toolDraft}>
                      <div className={styles.settingsGrid}>
                        <label className={styles.field}>
                          <span>Name (slug)</span>
                          <input className={styles.input} placeholder="project-audit" value={toolDraft.name} onChange={(event) => setToolDraft((prev) => ({ ...prev, name: event.target.value }))} />
                        </label>
                        <label className={styles.field}>
                          <span>Runtime</span>
                          <select className={styles.select} value={toolDraft.runtime} onChange={(event) => setToolDraft((prev) => ({ ...prev, runtime: event.target.value as 'python' | 'node' }))}>
                            <option value="python">python</option>
                            <option value="node">node</option>
                          </select>
                        </label>
                        <label className={styles.field}>
                          <span>Implementation path (inside workspace)</span>
                          <input className={styles.input} placeholder="scripts/project_audit.py" value={toolDraft.implementationPath} onChange={(event) => setToolDraft((prev) => ({ ...prev, implementationPath: event.target.value }))} />
                        </label>
                        <label className={styles.field}>
                          <span>Capabilities (comma separated)</span>
                          <input className={styles.input} placeholder="compute, files.read" value={toolDraft.capabilities} onChange={(event) => setToolDraft((prev) => ({ ...prev, capabilities: event.target.value }))} />
                        </label>
                        <label className={styles.field}>
                          <span>Timeout (ms)</span>
                          <input className={styles.input} type="number" min={1000} max={300000} value={toolDraft.timeoutMs} onChange={(event) => setToolDraft((prev) => ({ ...prev, timeoutMs: event.target.value }))} />
                        </label>
                      </div>
                      <label className={styles.field}>
                        <span>Description</span>
                        <input className={styles.input} value={toolDraft.description} onChange={(event) => setToolDraft((prev) => ({ ...prev, description: event.target.value }))} />
                      </label>
                      <div className={styles.draftGrid}>
                        <label className={styles.field}>
                          <span>Input JSON schema</span>
                          <textarea className={styles.codeInput} spellCheck={false} value={toolDraft.inputSchema} onChange={(event) => setToolDraft((prev) => ({ ...prev, inputSchema: event.target.value }))} />
                        </label>
                        <label className={styles.field}>
                          <span>Test cases (JSON array)</span>
                          <textarea className={styles.codeInput} spellCheck={false} value={toolDraft.tests} onChange={(event) => setToolDraft((prev) => ({ ...prev, tests: event.target.value }))} />
                        </label>
                      </div>
                      <div className={styles.buttonRow}>
                        <button type="button" className={styles.primaryButton} onClick={handleCreateTool} disabled={busy === 'tool-create'}>Register version</button>
                        <span className={styles.hint}>Scripts run only through the workspace runtime, with the workspace process policy, timeout and isolation. Network capability is refused unless workspace networking is open.</span>
                      </div>
                    </div>
                  )}
                  <div className={styles.toolsLayout}>
                    <div className={styles.toolList}>
                      {tools.length === 0 && <div className={styles.muted}>No script tools yet. Write a script in Explorer, then register it here with its schema and tests.</div>}
                      {tools.map((tool) => (
                        <button
                          key={tool.id}
                          type="button"
                          className={styles.processRow}
                          data-active={selectedToolId === tool.id}
                          onClick={() => { setSelectedToolId(tool.id); setToolRunResult(null); setToolTestReport(null); }}
                        >
                          <span className={styles.statusDot} data-status={tool.enabled ? 'running' : 'exited'} aria-hidden="true" />
                          <span className={styles.processCopy}>
                            <span className={styles.processCommand}>{tool.name} <small>v{tool.version}</small></span>
                            <span className={styles.fileMeta}>{tool.runtime} · {tool.capabilities.join(', ')} · {tool.tests.length} tests{tool.enabled ? '' : ' · disabled'}</span>
                          </span>
                        </button>
                      ))}
                    </div>
                    <div className={styles.toolDetail}>
                      {selectedTool ? (
                        <>
                          <div className={styles.toolbar}>
                            <span className={styles.processCommand}>{selectedTool.name} v{selectedTool.version}</span>
                            <span className={styles.topbarSpacer} />
                            <button type="button" className={styles.ghostButton} onClick={() => handleToolToggle(selectedTool)} disabled={busy === 'tool-toggle'}>
                              {selectedTool.enabled ? 'Disable' : 'Enable'}
                            </button>
                            <button type="button" className={styles.dangerButton} onClick={() => handleToolDelete(selectedTool)} disabled={busy === 'tool-delete'}>
                              <Trash2 size={12} aria-hidden="true" /> Remove
                            </button>
                          </div>
                          <p className={styles.hint}>{selectedTool.description}</p>
                          <div className={styles.metaGrid}>
                            <div><span className={styles.metaLabel}>Implementation</span><code>{selectedTool.implementationPath}</code></div>
                            <div><span className={styles.metaLabel}>Capabilities</span><span>{selectedTool.capabilities.join(', ')}</span></div>
                            <div><span className={styles.metaLabel}>Timeout</span><span>{selectedTool.executionPolicy.timeoutMs} ms</span></div>
                            <div><span className={styles.metaLabel}>Provenance</span><span>{selectedTool.provenance.createdBy} · {new Date(selectedTool.provenance.updatedAt).toLocaleString()}</span></div>
                          </div>
                          <details className={styles.details}>
                            <summary>Input schema</summary>
                            <pre className={styles.logBox}>{JSON.stringify(selectedTool.inputSchema, null, 2)}</pre>
                          </details>
                          <div className={styles.toolbar}>
                            <span className={styles.sectionLabel}>Run</span>
                            <span className={styles.topbarSpacer} />
                            <button type="button" className={styles.ghostButton} onClick={() => handleToolTest(selectedTool.id)} disabled={busy === 'tool-test'}>
                              <CheckCircle2 size={12} aria-hidden="true" /> Run tests
                            </button>
                            <button type="button" className={styles.primaryButton} onClick={() => handleToolRun(selectedTool.id)} disabled={busy === 'tool-run' || !selectedTool.enabled}>
                              <Play size={12} aria-hidden="true" /> Invoke
                            </button>
                          </div>
                          <textarea className={styles.codeInputSmall} spellCheck={false} value={toolInput} onChange={(event) => setToolInput(event.target.value)} aria-label="Tool input JSON" />
                          {toolTestReport && (
                            <div className={styles.resultBlock}>
                              <span className={styles.statusChip} data-tone={toolTestReport.passed ? 'ok' : 'danger'}>
                                {toolTestReport.passed ? 'all tests passed' : 'tests failed'} · {toolTestReport.results.length} cases
                              </span>
                              {toolTestReport.results.map((result) => (
                                <div key={result.name} className={styles.testRow} data-passed={result.passed}>
                                  <span>{result.passed ? 'PASS' : 'FAIL'} · {result.name}</span>
                                  <span className={styles.fileMeta}>{result.detail} · exit {result.exitCode ?? '—'} · {result.durationMs} ms</span>
                                </div>
                              ))}
                            </div>
                          )}
                          {toolRunResult && (
                            <div className={styles.resultBlock}>
                              <span className={styles.statusChip} data-tone={toolRunResult.status === 'success' ? 'ok' : 'danger'}>
                                {toolRunResult.status} · exit {toolRunResult.exitCode ?? '—'} · {toolRunResult.durationMs} ms · {toolRunResult.isolation}
                              </span>
                              {toolRunResult.parseError && <p className={styles.warnText}>{toolRunResult.parseError}</p>}
                              <pre className={styles.logBox}>{toolRunResult.output !== null && typeof toolRunResult.output === 'object' ? JSON.stringify(toolRunResult.output, null, 2) : toolRunResult.stdout || '(no stdout)'}{toolRunResult.stderr ? `\n--- stderr ---\n${toolRunResult.stderr}` : ''}</pre>
                            </div>
                          )}
                        </>
                      ) : (
                        <div className={styles.muted}>Select a script tool to test, invoke or manage it.</div>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>

            {activityOpen && (
              <aside className={styles.activityPanel} aria-label="Workspace activity">
                <div className={styles.activityHeader}>
                  <span>Activity</span>
                  <button type="button" className={styles.iconButton} onClick={() => setActivityOpen(false)} aria-label="Close activity">
                    <X size={12} aria-hidden="true" />
                  </button>
                </div>
                <div className={styles.activityList}>
                  {events.length === 0 && <div className={styles.muted}>No events recorded yet.</div>}
                  {events.toReversed().map((event) => (
                    <div key={event.id} className={styles.eventRow} data-type={event.type}>
                      <span className={styles.eventTime}>{formatClock(event.at)}</span>
                      <span className={styles.eventType}>{event.type}</span>
                      {eventSummary(event) && <span className={styles.eventData}>{eventSummary(event)}</span>}
                    </div>
                  ))}
                </div>
              </aside>
            )}
          </div>
        </>
      )}
    </div>
  );
}
