import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  AlertTriangle,
  ArrowDown,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  CornerDownLeft,
  Download,
  History,
  Keyboard,
  Minus,
  Plus,
  RotateCcw,
  Search,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import styles from './WorkspaceTerminal.module.css';
import { workspaceApi } from '../../lib/workspace-client';
import { stripAnsi } from '../../lib/ansi';
import { XtermTerminalView, type XtermTerminalApi } from './XtermTerminalView';
import type { WorkspaceIsolationReport, WorkspaceProcess } from '../../workspace/types';

export interface TerminalLogMeta {
  status: string;
  outputSeq: number;
  outputRetained: boolean;
}

interface WorkspaceTerminalProps {
  active: boolean;
  workspaceId: string | null;
  isolation: WorkspaceIsolationReport | null;
  processes: WorkspaceProcess[];
  selectedProcessId: string | null;
  onSelectProcess: (processId: string) => void;
  onStartTerminal: () => void;
  starting: boolean;
  onStopProcess: (processId: string) => void;
  onOpenPolicy: () => void;
  onSendInput: (processId: string, data: string) => Promise<void>;
  logText: string;
  logMeta: TerminalLogMeta | null;
}

const MAX_HISTORY = 120;
const MIN_FONT_SIZE = 10;
const MAX_FONT_SIZE = 18;
const DEFAULT_FONT_SIZE = 12;
const QUICK_COMMANDS = ['pwd', 'ls -la', 'git status', 'npm test'] as const;
const HISTORY_STORAGE_PREFIX = 'apchat.terminal.history.';
const PREFS_STORAGE_KEY = 'apchat.terminal.prefs';

const memoryHistoryStore = new Map<string, string[]>();

interface TerminalPrefs {
  wrap: boolean;
  fontSize: number;
}

function loadPrefs(): TerminalPrefs {
  if (typeof window === 'undefined') return { wrap: true, fontSize: DEFAULT_FONT_SIZE };
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return { wrap: true, fontSize: DEFAULT_FONT_SIZE };
    const parsed = JSON.parse(raw) as Partial<TerminalPrefs>;
    const fontSize = typeof parsed.fontSize === 'number' && Number.isFinite(parsed.fontSize)
      ? Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, Math.round(parsed.fontSize)))
      : DEFAULT_FONT_SIZE;
    return { wrap: parsed.wrap !== false, fontSize };
  } catch {
    return { wrap: true, fontSize: DEFAULT_FONT_SIZE };
  }
}

function savePrefs(prefs: TerminalPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

function loadHistory(key: string): string[] {
  const cached = memoryHistoryStore.get(key);
  if (cached) return cached;
  let loaded: string[] = [];
  if (typeof window !== 'undefined') {
    try {
      const raw = window.localStorage.getItem(`${HISTORY_STORAGE_PREFIX}${key}`);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          loaded = parsed
            .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
            .slice(-MAX_HISTORY);
        }
      }
    } catch {
      loaded = [];
    }
  }
  memoryHistoryStore.set(key, loaded);
  return loaded;
}

function persistHistory(key: string, list: string[]): void {
  memoryHistoryStore.set(key, list);
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(`${HISTORY_STORAGE_PREFIX}${key}`, JSON.stringify(list));
  } catch {
    // Ignore storage errors.
  }
}

function rememberCommand(key: string, raw: string): string[] {
  const command = raw.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  if (!command.trim()) return loadHistory(key);
  const current = loadHistory(key);
  const next = current.filter((item) => item !== command);
  next.push(command);
  if (next.length > MAX_HISTORY) next.splice(0, next.length - MAX_HISTORY);
  persistHistory(key, next);
  return next;
}

function clearStoredHistory(key: string): string[] {
  persistHistory(key, []);
  return [];
}

function statusLabel(proc: WorkspaceProcess): string {
  if (proc.status === 'running') return 'running';
  if (proc.exitCode !== null && proc.exitCode !== undefined) {
    return `${proc.status.replace(/_/g, ' ')} · exit ${proc.exitCode}`;
  }
  return proc.status.replace(/_/g, ' ');
}

function fallbackCopy(text: string): boolean {
  if (typeof document === 'undefined') return false;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(area);
  return ok;
}

export function WorkspaceTerminal({
  active,
  workspaceId,
  isolation,
  processes,
  selectedProcessId,
  onSelectProcess,
  onStartTerminal,
  starting,
  onStopProcess,
  onOpenPolicy,
  onSendInput,
  logText,
  logMeta,
}: WorkspaceTerminalProps) {
  const terminals = useMemo(() => processes.filter((proc) => proc.interactive), [processes]);
  const selectedProcess = useMemo(
    () => terminals.find((proc) => proc.processId === selectedProcessId) ?? null,
    [terminals, selectedProcessId],
  );
  const selectedId = selectedProcess?.processId ?? null;
  const running = selectedProcess?.status === 'running';
  const isRemote = isolation?.adapter === 'vercel-sandbox';
  const canExecute = !isolation || isolation.canExecute;
  const ptyCapable = Boolean(!isRemote && isolation?.ptyAvailable !== false);
  const canInterrupt = Boolean(running && ptyCapable);
  const historyKey = workspaceId ?? 'workspace';

  const initialPrefs = useMemo(() => loadPrefs(), []);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [inputError, setInputError] = useState<string | null>(null);
  const [clearedLength, setClearedLength] = useState(0);
  const [showHistory, setShowHistory] = useState(false);
  const [historyFilter, setHistoryFilter] = useState('');
  const [historyCommands, setHistoryCommands] = useState<string[]>(() => loadHistory(historyKey));
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [followOutput, setFollowOutput] = useState(true);
  const [hasUnseen, setHasUnseen] = useState(false);
  const [fontSize, setFontSize] = useState(initialPrefs.fontSize);
  const [rawMode, setRawMode] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [matchCount, setMatchCount] = useState(0);
  const [sessionNames, setSessionNames] = useState<Record<string, string>>({});
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const xtermApiRef = useRef<XtermTerminalApi | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const historySearchRef = useRef<HTMLInputElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const composerAreaRef = useRef<HTMLDivElement | null>(null);
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const followRef = useRef(true);
  const historyIndexRef = useRef(-1);
  const draftRef = useRef('');
  const previousProcessRef = useRef<string | null>(null);
  const previousTextRef = useRef('');
  const copiedTimerRef = useRef<number | null>(null);
  const lastSizeRef = useRef('');

  useEffect(() => {
    setHistoryCommands(loadHistory(historyKey));
  }, [historyKey]);

  useEffect(() => {
    savePrefs({ wrap: true, fontSize });
  }, [fontSize]);

  useEffect(() => {
    if (!ptyCapable && rawMode) setRawMode(false);
  }, [ptyCapable, rawMode]);

  useEffect(() => {
    if (previousProcessRef.current === selectedId) return;
    previousProcessRef.current = selectedId;
    previousTextRef.current = '';
    historyIndexRef.current = -1;
    draftRef.current = '';
    followRef.current = true;
    setInput('');
    setInputError(null);
    setClearedLength(0);
    setShowHistory(false);
    setHistoryFilter('');
    setFollowOutput(true);
    setHasUnseen(false);
    setCopied(false);
    setCopyFailed(false);
    setActiveMatchIndex(0);
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [selectedId]);

  useEffect(() => {
    if (!active || !selectedId) return;
    const activeTab = tabsRef.current?.querySelector<HTMLElement>('[aria-pressed="true"]');
    activeTab?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active, selectedId, terminals.length]);

  useEffect(() => {
    if (!active || !selectedId || !running) return undefined;
    const frame = window.requestAnimationFrame(() => {
      if (rawMode) xtermApiRef.current?.focus();
      else inputRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [active, selectedId, running, rawMode]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(132, Math.max(28, el.scrollHeight))}px`;
  }, [input]);

  const handleXtermResize = useCallback((cols: number, rows: number): void => {
    if (!workspaceId || !selectedId || !running) return;
    const key = `${selectedId}:${cols}x${rows}`;
    if (lastSizeRef.current === key) return;
    lastSizeRef.current = key;
    void workspaceApi.resizeProcess(workspaceId, selectedId, cols, rows).catch(() => undefined);
  }, [workspaceId, selectedId, running]);

  const previousBufferRef = useRef('');
  useEffect(() => {
    const previous = previousBufferRef.current;
    previousBufferRef.current = logText;
    if (clearedLength > 0 && previous && !logText.startsWith(previous)) {
      setClearedLength(0);
    }
  }, [logText, clearedLength]);

  useEffect(() => {
    const el = scrollRef.current;
    const hasNewText = logText !== previousTextRef.current;
    previousTextRef.current = logText;
    if (!el) return;
    if (followRef.current) {
      el.scrollTop = el.scrollHeight;
      setHasUnseen(false);
    } else if (hasNewText) {
      setHasUnseen(true);
    }
  }, [logText, clearedLength, selectedId]);

  useEffect(() => {
    if (!active) return;
    if (followRef.current) {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    }
  }, [active]);

  useEffect(() => {
    if (!showHistory) return undefined;
    const handlePointerDown = (event: PointerEvent): void => {
      if (!composerAreaRef.current?.contains(event.target as Node)) setShowHistory(false);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [showHistory]);

  useEffect(() => {
    if (showHistory) {
      window.requestAnimationFrame(() => historySearchRef.current?.focus({ preventScroll: true }));
    }
  }, [showHistory]);

  useEffect(() => {
    if (searchOpen) {
      window.requestAnimationFrame(() => searchInputRef.current?.focus({ preventScroll: true }));
    }
  }, [searchOpen]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const visibleBuffer = useMemo(() => {
    const hidden = Math.min(clearedLength, logText.length);
    return logText.slice(hidden);
  }, [logText, clearedLength]);

  const searchQueryTrimmed = searchQuery.trim();
  useEffect(() => {
    const api = xtermApiRef.current;
    if (!api) return;
    if (!searchOpen || !searchQueryTrimmed) {
      api.clearSearch();
      setMatchCount(0);
      setActiveMatchIndex(0);
      return;
    }
    api.clearSearch();
    api.findNext(searchQueryTrimmed);
  }, [searchOpen, searchQueryTrimmed]);

  const filteredHistory = useMemo(() => {
    const needle = historyFilter.trim().toLowerCase();
    const reversed = historyCommands.map((command, index) => ({ command, index })).reverse();
    if (!needle) return reversed;
    return reversed.filter((entry) => entry.command.toLowerCase().includes(needle));
  }, [historyCommands, historyFilter]);

  const focusPrompt = useCallback(() => {
    if (rawMode) xtermApiRef.current?.focus();
    else inputRef.current?.focus({ preventScroll: true });
  }, [rawMode]);

  const scrollToBottom = useCallback((_smooth = false): void => {
    xtermApiRef.current?.scrollToBottom();
  }, []);

  const jumpToLatest = (): void => {
    followRef.current = true;
    setFollowOutput(true);
    setHasUnseen(false);
    scrollToBottom(true);
  };

  const clearView = (): void => {
    setClearedLength(logText.length);
    xtermApiRef.current?.clear();
    followRef.current = true;
    setFollowOutput(true);
    setHasUnseen(false);
    setShowHistory(false);
    focusPrompt();
    scrollToBottom();
  };

  const sendRawSequence = useCallback(async (seq: string): Promise<void> => {
    if (!selectedProcess || !running) return;
    setInputError(null);
    try {
      await onSendInput(selectedProcess.processId, seq);
      followRef.current = true;
      setFollowOutput(true);
      setHasUnseen(false);
    } catch (error) {
      setInputError(error instanceof Error ? error.message : String(error));
    }
  }, [onSendInput, running, selectedProcess]);

  const handleCopy = async (): Promise<void> => {
    const text = xtermApiRef.current?.getSelection() || stripAnsi(visibleBuffer);
    if (!text) return;
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      } else {
        ok = fallbackCopy(text);
      }
    } catch {
      ok = fallbackCopy(text);
    }
    setCopied(ok);
    setCopyFailed(!ok);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      setCopyFailed(false);
      copiedTimerRef.current = null;
    }, 1600);
  };

  const handleDownloadLog = (): void => {
    const text = stripAnsi(visibleBuffer);
    if (!text || typeof document === 'undefined') return;
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const safeName = (selectedProcess?.processId ?? 'terminal').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'terminal';
    link.href = url;
    link.download = `terminal-${safeName}.log`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const submitInput = async (): Promise<void> => {
    if (!selectedProcess || !running || sending) return;
    const raw = input;
    const normalized = raw.replace(/\r\n?/g, '\n');
    const data = normalized.endsWith('\n') ? normalized : `${normalized}\n`;
    setSending(true);
    setInputError(null);
    setShowHistory(false);
    try {
      await onSendInput(selectedProcess.processId, data);
      if (raw.trim()) setHistoryCommands(rememberCommand(historyKey, raw));
      historyIndexRef.current = -1;
      draftRef.current = '';
      setInput('');
      followRef.current = true;
      setFollowOutput(true);
      setHasUnseen(false);
      window.requestAnimationFrame(() => {
        scrollToBottom();
        focusPrompt();
      });
    } catch (error) {
      setInputError(error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
    }
  };

  const handleSubmit = (event: FormEvent): void => {
    event.preventDefault();
    void submitInput();
  };

  const completeFromHistory = (): string | null => {
    if (!input) return null;
    for (let i = historyCommands.length - 1; i >= 0; i -= 1) {
      const candidate = historyCommands[i];
      if (candidate.startsWith(input) && candidate !== input) return candidate;
    }
    return null;
  };

  const navigateHistory = (direction: -1 | 1): void => {
    if (historyCommands.length === 0) return;
    if (historyIndexRef.current === -1) {
      if (direction > 0) return;
      draftRef.current = input;
      historyIndexRef.current = historyCommands.length;
    }
    const next = Math.min(historyCommands.length, Math.max(0, historyIndexRef.current + direction));
    if (next >= historyCommands.length) {
      historyIndexRef.current = -1;
      setInput(draftRef.current);
      return;
    }
    historyIndexRef.current = next;
    setInput(historyCommands[next]);
    setInputError(null);
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const key = event.key.toLowerCase();
    const el = event.currentTarget;

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void submitInput();
      return;
    }
    if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const completed = completeFromHistory();
      if (completed) {
        event.preventDefault();
        setInput(completed);
        historyIndexRef.current = -1;
        setInputError(null);
        return;
      }
      if (ptyCapable && running && selectedProcess && input.trim().length > 0) {
        event.preventDefault();
        void sendRawSequence(`${input}\t`);
      }
      return;
    }
    if (event.ctrlKey && !event.metaKey && !event.altKey) {
      if (key === 'c' && el.selectionStart === el.selectionEnd && canInterrupt) {
        event.preventDefault();
        void sendRawSequence('\x03');
        return;
      }
      if (key === 'd' && input.length === 0 && canInterrupt) {
        event.preventDefault();
        void sendRawSequence('\x04');
        return;
      }
      if (key === 'z' && canInterrupt) {
        event.preventDefault();
        void sendRawSequence('\x1a');
        return;
      }
      if (key === 'r') {
        event.preventDefault();
        setShowHistory(true);
        setHistoryFilter('');
        return;
      }
      if (key === 'u') {
        event.preventDefault();
        if (input.length === 0 && canInterrupt) {
          void sendRawSequence('\x15');
        } else {
          const next = input.slice(el.selectionEnd);
          setInput(next);
          window.requestAnimationFrame(() => el.setSelectionRange(0, 0));
        }
        return;
      }
      if (key === 'k') {
        event.preventDefault();
        const pos = el.selectionStart;
        setInput(input.slice(0, pos));
        return;
      }
      if (key === 'w') {
        event.preventDefault();
        const pos = el.selectionStart;
        const before = input.slice(0, pos).replace(/\s+$/, '');
        const cut = Math.max(0, before.lastIndexOf(' ') + 1);
        const next = `${input.slice(0, cut)}${input.slice(el.selectionEnd)}`;
        setInput(next);
        window.requestAnimationFrame(() => el.setSelectionRange(cut, cut));
        return;
      }
      if (key === 'a' && !input.includes('\n')) {
        event.preventDefault();
        el.setSelectionRange(0, 0);
        return;
      }
      if (key === 'e' && !input.includes('\n')) {
        event.preventDefault();
        el.setSelectionRange(input.length, input.length);
        return;
      }
    }
    if (event.key === 'ArrowUp' && !event.altKey && !event.ctrlKey && !event.metaKey && !input.includes('\n')) {
      event.preventDefault();
      navigateHistory(-1);
      return;
    }
    if (event.key === 'ArrowDown' && !event.altKey && !event.ctrlKey && !event.metaKey && !input.includes('\n')) {
      event.preventDefault();
      navigateHistory(1);
    }
  };

  const handleRootKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f') {
      if (selectedProcess) {
        event.preventDefault();
        setSearchOpen(true);
      }
      return;
    }
    if (event.key === 'Escape') {
      if (searchOpen) {
        event.stopPropagation();
        setSearchOpen(false);
        focusPrompt();
        return;
      }
      if (showHistory || inputError) {
        event.stopPropagation();
        setShowHistory(false);
        setInputError(null);
        focusPrompt();
      }
      return;
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'l' && !rawMode) {
      event.preventDefault();
      clearView();
    }
  };

  const applyHistoryCommand = (command: string): void => {
    historyIndexRef.current = -1;
    draftRef.current = '';
    setInput(command);
    setInputError(null);
    setShowHistory(false);
    window.requestAnimationFrame(() => {
      focusPrompt();
      const el = inputRef.current;
      if (el) el.setSelectionRange(command.length, command.length);
    });
  };

  const commitRename = (processId: string): void => {
    const trimmedName = renameDraft.trim();
    if (trimmedName) {
      setSessionNames((prev) => ({ ...prev, [processId]: trimmedName.slice(0, 32) }));
    }
    setRenamingId(null);
    setRenameDraft('');
  };

  const stepSearch = (delta: 1 | -1): void => {
    const api = xtermApiRef.current;
    if (!api || !searchQueryTrimmed) return;
    if (delta === 1) api.findNext(searchQueryTrimmed);
    else api.findPrevious(searchQueryTrimmed);
  };

  const startTerminal = (): void => {
    if (starting || !canExecute) return;
    onStartTerminal();
  };

  const outputEmpty = visibleBuffer.length === 0;

  return (
    <div className={styles.root} onKeyDown={handleRootKeyDown}>
      <div className={styles.toolbar}>
        <button
          type="button"
          className={styles.newTerminalButton}
          onClick={startTerminal}
          disabled={starting || Boolean(isolation && !isolation.canExecute)}
          title={isolation && !isolation.canExecute ? (isolation.refusalReason ?? isolation.detail) : 'Start a new terminal session in this workspace'}
        >
          <Plus size={13} aria-hidden="true" />
          {starting ? 'Starting…' : 'New terminal'}
        </button>
        {terminals.length > 0 && (
          <div ref={tabsRef} className={styles.sessions} role="group" aria-label="Terminal sessions">
            {terminals.map((proc, index) => {
              const activeTab = proc.processId === selectedId;
              const label = sessionNames[proc.processId] ?? `Shell ${index + 1}`;
              if (renamingId === proc.processId) {
                return (
                  <input
                    key={proc.processId}
                    type="text"
                    className={styles.renameInput}
                    value={renameDraft}
                    autoFocus
                    aria-label="Rename terminal session"
                    onChange={(event) => setRenameDraft(event.target.value)}
                    onBlur={() => commitRename(proc.processId)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        commitRename(proc.processId);
                      }
                      else if (event.key === 'Escape') {
                        event.stopPropagation();
                        setRenamingId(null);
                      }
                    }}
                  />
                );
              }
              return (
                <button
                  key={proc.processId}
                  type="button"
                  className={styles.sessionTab}
                  aria-pressed={activeTab}
                  aria-label={`${label}, ${statusLabel(proc)}`}
                  title={`${proc.command || 'bash'} · ${statusLabel(proc)} · Double-click to rename`}
                  onClick={() => onSelectProcess(proc.processId)}
                  onDoubleClick={() => {
                    setRenamingId(proc.processId);
                    setRenameDraft(label);
                  }}
                >
                  <span className={styles.statusDot} data-status={proc.status} aria-hidden="true" />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {!selectedProcess ? (
        isolation && !isolation.canExecute ? (
          <div className={styles.statePanel} data-tone="warning" role="status">
            <span className={styles.stateIcon} aria-hidden="true"><AlertTriangle size={20} /></span>
            <div className={styles.stateBody}>
              <strong>Terminal unavailable on this host</strong>
              <p>{isolation.refusalReason ?? isolation.detail}</p>
              <p className={styles.stateNote}>
                Isolated workspaces need an enforced sandbox. On Vercel deployments this app uses Vercel Sandbox automatically; self-hosted Linux hosts need bubblewrap installed.
              </p>
            </div>
            <button type="button" className={styles.ghostButton} onClick={onOpenPolicy}>
              Open workspace policy
            </button>
          </div>
        ) : (
          <div className={styles.emptyState}>
            <span className={styles.emptyMark} aria-hidden="true"><Terminal size={22} /></span>
            <h3>Open a shell in this workspace</h3>
            <p>
              {isolation?.adapter === 'vercel-sandbox'
                ? 'Terminals run a line-mode bash shell inside the Vercel Sandbox microVM. Command state persists between lines; full-screen TUI apps need a host TTY.'
                : `Run commands against this workspace with a persistent shell session. Switch between composer and raw keystroke mode for interactive prompts${isolation?.ptyAvailable === false ? ' when a PTY is available' : ''}.`}
            </p>
            <button
              type="button"
              className={styles.primaryButton}
              onClick={startTerminal}
              disabled={starting || Boolean(isolation && !isolation.canExecute)}
            >
              <Terminal size={13} aria-hidden="true" />
              {starting ? 'Starting terminal…' : 'Start terminal'}
            </button>
          </div>
        )
      ) : (
        <div ref={frameRef} className={styles.frame}>
          <div className={styles.frameHeader}>
            <span className={styles.runtimeMeta} data-remote={isRemote}>
              <Terminal size={12} aria-hidden="true" />
              {isRemote ? 'Vercel Sandbox' : isolation?.adapter === 'bubblewrap' ? 'bubblewrap PTY' : 'PTY shell'}
            </span>
            <span className={styles.headerDivider} aria-hidden="true" />
            <span className={styles.processState} data-status={selectedProcess.status}>
              <span className={styles.statusDot} data-status={selectedProcess.status} aria-hidden="true" />
              {statusLabel(selectedProcess)}
            </span>
            <span className={styles.headerDivider} aria-hidden="true" />
            <code className={styles.cwd} title={`Working directory: ${selectedProcess.cwd || 'workspace root'}`}>
              {selectedProcess.cwd || 'workspace root'}
            </code>
            <span className={styles.headerSpacer} />
            <div className={styles.headerActions}>
              {ptyCapable && running && (
                <button
                  type="button"
                  className={styles.modeToggle}
                  aria-pressed={rawMode}
                  onClick={() => setRawMode((current) => !current)}
                  title={rawMode ? 'Switch to line composer mode' : 'Switch to direct interactive keystroke mode (arrows, Tab, vim/less)'}
                >
                  <Keyboard size={12} aria-hidden="true" />
                  {rawMode ? 'Raw TTY' : 'Composer'}
                </button>
              )}
              <button
                type="button"
                className={styles.iconButton}
                data-active={searchOpen}
                onClick={() => setSearchOpen((open) => !open)}
                aria-label="Find in terminal output"
                title="Find in output (Ctrl+F)"
              >
                <Search size={13} aria-hidden="true" />
              </button>
              <div className={styles.fontControls} role="group" aria-label="Terminal font size">
                <button
                  type="button"
                  className={styles.iconButton}
                  onClick={() => setFontSize((size) => Math.max(MIN_FONT_SIZE, size - 1))}
                  disabled={fontSize <= MIN_FONT_SIZE}
                  aria-label="Decrease font size"
                  title="Decrease font size"
                >
                  <Minus size={12} aria-hidden="true" />
                </button>
                <span className={styles.fontValue}>{fontSize}</span>
                <button
                  type="button"
                  className={styles.iconButton}
                  onClick={() => setFontSize((size) => Math.min(MAX_FONT_SIZE, size + 1))}
                  disabled={fontSize >= MAX_FONT_SIZE}
                  aria-label="Increase font size"
                  title="Increase font size"
                >
                  <Plus size={12} aria-hidden="true" />
                </button>
              </div>
              <button
                type="button"
                className={styles.iconButton}
                onClick={() => void handleCopy()}
                disabled={outputEmpty}
                aria-label={copied ? 'Output copied to clipboard' : 'Copy output'}
                title={copyFailed ? 'Copy failed' : copied ? 'Copied' : 'Copy output as plain text'}
              >
                {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
              </button>
              <button
                type="button"
                className={styles.iconButton}
                onClick={handleDownloadLog}
                disabled={outputEmpty}
                aria-label="Download terminal log"
                title="Download output (.log)"
              >
                <Download size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={styles.iconButton}
                onClick={clearView}
                disabled={outputEmpty}
                aria-label="Clear terminal view"
                title="Clear view (Ctrl+L)"
              >
                <Trash2 size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={styles.iconButton}
                data-active={showHistory}
                onClick={() => {
                  setShowHistory((open) => !open);
                  if (showHistory) focusPrompt();
                }}
                disabled={historyCommands.length === 0}
                aria-label="Command history"
                aria-haspopup="dialog"
                aria-expanded={showHistory}
                aria-controls={showHistory ? 'terminal-history-panel' : undefined}
                title={historyCommands.length === 0 ? 'No command history yet' : 'Command history (Ctrl+R)'}
              >
                <History size={13} aria-hidden="true" />
              </button>
              {running ? (
                <button
                  type="button"
                  className={styles.dangerButton}
                  onClick={() => onStopProcess(selectedProcess.processId)}
                  title={isRemote ? 'Stop this shell session' : 'Stop this terminal session'}
                >
                  <Square size={11} aria-hidden="true" />
                  Stop
                </button>
              ) : (
                <button
                  type="button"
                  className={styles.ghostButton}
                  onClick={startTerminal}
                  disabled={starting || !canExecute}
                  title="Start a new terminal session"
                >
                  <RotateCcw size={12} aria-hidden="true" />
                  New
                </button>
              )}
            </div>
          </div>

          {searchOpen && (
            <div className={styles.searchBar} role="search" aria-label="Search terminal output">
              <Search size={12} className={styles.searchIcon} aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="text"
                className={styles.searchInput}
                value={searchQuery}
                placeholder="Find in scrollback…"
                onChange={(event) => {
                  setSearchQuery(event.target.value);
                  setActiveMatchIndex(0);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                    event.preventDefault();
                    stepSearch(event.shiftKey ? -1 : 1);
                  } else if (event.key === 'Escape') {
                    event.stopPropagation();
                    setSearchOpen(false);
                    focusPrompt();
                  }
                }}
              />
              <span className={styles.searchCount}>
                {searchQuery.trim()
                  ? matchCount === 0
                    ? '0 / 0'
                    : `${activeMatchIndex + 1} / ${matchCount}`
                  : '—'}
              </span>
              <button
                type="button"
                className={styles.iconButton}
                onClick={() => stepSearch(-1)}
                disabled={matchCount === 0}
                aria-label="Previous match"
              >
                <ChevronUp size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={styles.iconButton}
                onClick={() => stepSearch(1)}
                disabled={matchCount === 0}
                aria-label="Next match"
              >
                <ChevronDown size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={styles.iconButton}
                onClick={() => {
                  setSearchOpen(false);
                  focusPrompt();
                }}
                aria-label="Close find bar"
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          )}

          {selectedProcess.note && (
            <p className={styles.warningStrip}>
              <AlertTriangle size={13} aria-hidden="true" />
              <span>{selectedProcess.note}</span>
            </p>
          )}

          <div className={styles.outputArea}>
            <div
              ref={scrollRef}
              className={`${styles.outputScroll} ${styles.xtermScroll}`}
              role="region"
              aria-label="Terminal output scrollback"
            >
              <XtermTerminalView
                active={active}
                processId={selectedId}
                logText={visibleBuffer}
                fontSize={fontSize}
                interactive={rawMode && ptyCapable && Boolean(running)}
                followOutput={followOutput}
                apiRef={xtermApiRef}
                onInput={(data) => { void sendRawSequence(data); }}
                onResize={handleXtermResize}
                onSearchResults={(resultIndex, count) => {
                  setMatchCount(count);
                  setActiveMatchIndex(count > 0 && resultIndex >= 0 ? Math.min(resultIndex, count - 1) : 0);
                }}
                onShortcut={(shortcut) => {
                  if (shortcut === 'find') setSearchOpen(true);
                }}
                onScrollState={(atBottom) => {
                  followRef.current = atBottom;
                  setFollowOutput(atBottom);
                  if (atBottom) setHasUnseen(false);
                }}
              />
              {outputEmpty && (
                <div className={`${styles.outputEmpty} ${styles.outputEmptyOverlay}`}>
                  {running ? (
                    clearedLength > 0 ? (
                      <p>Output cleared. Run a command to see new output.</p>
                    ) : (
                      <>
                        <p>Shell ready. Run a command below or start with one of these:</p>
                        <div className={styles.quickCommands}>
                          {QUICK_COMMANDS.map((command) => (
                            <button
                              key={command}
                              type="button"
                              className={styles.quickCommand}
                              onClick={() => {
                                if (rawMode) {
                                  void sendRawSequence(`${command}\r`);
                                  return;
                                }
                                setInput(command);
                                setInputError(null);
                                window.requestAnimationFrame(() => {
                                  focusPrompt();
                                  const el = inputRef.current;
                                  if (el) el.setSelectionRange(command.length, command.length);
                                });
                              }}
                            >
                              {command}
                            </button>
                          ))}
                        </div>
                      </>
                    )
                  ) : (
                    <p>(no terminal output)</p>
                  )}
                </div>
              )}
            </div>
            {!followOutput && (
              <button type="button" className={styles.jumpButton} onClick={jumpToLatest}>
                <ArrowDown size={12} aria-hidden="true" />
                {hasUnseen ? 'New output' : 'Jump to latest'}
              </button>
            )}
          </div>

          <div ref={composerAreaRef} className={styles.composerArea}>
            {showHistory && (
              <div id="terminal-history-panel" className={styles.historyPanel} role="dialog" aria-label="Command history">
                <div className={styles.historyHeader}>
                  <span>Command history</span>
                  <span className={styles.historyCount}>{filteredHistory.length}/{MAX_HISTORY}</span>
                  {historyCommands.length > 0 && (
                    <button
                      type="button"
                      className={styles.historyClear}
                      onClick={() => {
                        setHistoryCommands(clearStoredHistory(historyKey));
                        setHistoryFilter('');
                      }}
                    >
                      Clear
                    </button>
                  )}
                </div>
                <div className={styles.historySearchRow}>
                  <Search size={12} aria-hidden="true" />
                  <input
                    ref={historySearchRef}
                    type="text"
                    className={styles.historySearchInput}
                    value={historyFilter}
                    placeholder="Filter saved commands…"
                    onChange={(event) => setHistoryFilter(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') {
                        event.stopPropagation();
                        setShowHistory(false);
                        focusPrompt();
                      } else if (event.key === 'Enter' && filteredHistory.length > 0) {
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        event.preventDefault();
                        applyHistoryCommand(filteredHistory[0].command);
                      }
                    }}
                  />
                </div>
                {filteredHistory.length === 0 ? (
                  <p className={styles.historyEmpty}>
                    {historyCommands.length === 0
                      ? 'Commands you run in this workspace are saved here.'
                      : 'No saved commands match your filter.'}
                  </p>
                ) : (
                  <ul className={styles.historyList}>
                    {filteredHistory.map(({ command, index }) => (
                      <li key={`${index}-${command}`}>
                        <button
                          type="button"
                          className={styles.historyItem}
                          onClick={() => applyHistoryCommand(command)}
                          title={command}
                        >
                          <code>{command.replace(/\n/g, ' ⏎ ')}</code>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {rawMode && ptyCapable && running ? (
              <div className={styles.rawCapture}>
                <span className={styles.rawIndicator}>Direct TTY active — click the terminal and type keys, arrows, or paste.</span>
                <div className={styles.signalButtons}>
                  <button type="button" className={styles.signalBtn} onClick={() => void sendRawSequence('\x03')}>^C</button>
                  <button type="button" className={styles.signalBtn} onClick={() => void sendRawSequence('\x04')}>^D</button>
                  <button type="button" className={styles.signalBtn} onClick={() => void sendRawSequence('\x1a')}>^Z</button>
                  <button type="button" className={styles.signalBtn} onClick={() => void sendRawSequence('\t')}>Tab</button>
                  <button type="button" className={styles.signalBtn} onClick={() => void sendRawSequence('\x1b')}>Esc</button>
                </div>
              </div>
            ) : (
              <form className={styles.composer} onSubmit={handleSubmit}>
                <span className={styles.promptMark} aria-hidden="true">$</span>
                <textarea
                  ref={inputRef}
                  className={styles.input}
                  value={input}
                  rows={1}
                  onChange={(event) => {
                    setInput(event.target.value);
                    setInputError(null);
                    historyIndexRef.current = -1;
                  }}
                  onKeyDown={handleInputKeyDown}
                  placeholder={running ? 'Run a command…' : 'Session ended'}
                  title={running ? 'Enter runs the command; Shift+Enter adds a new line; Ctrl+R searches history' : undefined}
                  disabled={!running}
                  aria-label="Terminal command input"
                  aria-describedby="terminal-shortcuts"
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  autoComplete="off"
                />
                {canInterrupt && (
                  <button
                    type="button"
                    className={styles.signalBtn}
                    onClick={() => void sendRawSequence('\x03')}
                    title="Send SIGINT (Ctrl+C)"
                    aria-label="Send interrupt signal"
                  >
                    ^C
                  </button>
                )}
                <button
                  type="submit"
                  className={styles.runButton}
                  disabled={!running || sending}
                  aria-label={sending ? 'Sending command' : 'Run command'}
                >
                  <CornerDownLeft size={12} aria-hidden="true" />
                  {sending ? '…' : 'Run'}
                </button>
              </form>
            )}
            {inputError && (
              <p className={styles.inputError} role="alert">{inputError}</p>
            )}
          </div>

          <div className={styles.frameFooter}>
            <span className={styles.footerMeta}>
              {isRemote ? 'line mode' : rawMode ? 'raw tty' : 'pty'} · pid {selectedProcess.pid ?? '—'}
              {selectedProcess.exitCode !== null && selectedProcess.exitCode !== undefined ? ` · exit ${selectedProcess.exitCode}` : ''}
              {logMeta?.outputRetained === false ? ' · log limited' : ''}
              {copied ? ' · copied' : copyFailed ? ' · copy failed' : ''}
            </span>
            <span id="terminal-shortcuts" className={styles.shortcuts}>
              {rawMode
                ? 'Keys sent live · Ctrl+F find · Ctrl+L clear · Esc close panels'
                : `Enter run · Shift+Enter newline · ↑↓ history · Ctrl+R search · Ctrl+F find · Tab complete${canInterrupt ? ' · Ctrl+C/D/Z signals' : ''}`}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
