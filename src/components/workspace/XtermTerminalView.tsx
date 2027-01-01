import { useEffect, useRef, type MutableRefObject } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import '@xterm/xterm/css/xterm.css';
import styles from './WorkspaceTerminal.module.css';

export interface XtermTerminalApi {
  focus(): void;
  fit(): void;
  scrollToBottom(): void;
  clear(): void;
  findNext(query: string): void;
  findPrevious(query: string): void;
  clearSearch(): void;
  getSelection(): string;
}

interface XtermTerminalViewProps {
  active: boolean;
  processId: string | null;
  logText: string;
  fontSize: number;
  interactive: boolean;
  followOutput: boolean;
  apiRef: MutableRefObject<XtermTerminalApi | null>;
  onInput: (data: string) => void;
  onResize: (cols: number, rows: number) => void;
  onSearchResults: (resultIndex: number, resultCount: number) => void;
  onShortcut: (shortcut: 'find') => void;
  onScrollState: (atBottom: boolean) => void;
}

const THEME = {
  background: '#0d1117',
  foreground: '#e6edf3',
  cursor: '#e6edf3',
  cursorAccent: '#0d1117',
  selectionBackground: 'rgba(88, 166, 255, 0.35)',
  black: '#484f58',
  red: '#ff7b72',
  green: '#3fb950',
  yellow: '#d29922',
  blue: '#58a6ff',
  magenta: '#bc8cff',
  cyan: '#39c5cf',
  white: '#b1bac4',
  brightBlack: '#6e7681',
  brightRed: '#ffa198',
  brightGreen: '#56d364',
  brightYellow: '#e3b341',
  brightBlue: '#79c0ff',
  brightMagenta: '#d2a8ff',
  brightCyan: '#56d4dd',
  brightWhite: '#ffffff',
} as const;

/**
 * Real terminal surface backed by xterm.js. It renders ANSI sequences, cursor
 * movement and scrollback, and sends native terminal input through the same
 * PTY channel as the workspace process manager.
 */
export function XtermTerminalView({
  active,
  processId,
  logText,
  fontSize,
  interactive,
  followOutput,
  apiRef,
  onInput,
  onResize,
  onSearchResults,
  onShortcut,
  onScrollState,
}: XtermTerminalViewProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const writtenRef = useRef('');
  const lastProcessRef = useRef<string | null>(null);
  const followRef = useRef(followOutput);
  const callbacksRef = useRef({ onInput, onResize, onSearchResults, onShortcut, onScrollState });

  callbacksRef.current = { onInput, onResize, onSearchResults, onShortcut, onScrollState };
  followRef.current = followOutput;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    const term = new Terminal({
      fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      fontSize,
      lineHeight: 1.25,
      cursorBlink: interactive,
      cursorStyle: 'block',
      disableStdin: !interactive,
      scrollback: 8000,
      convertEol: false,
      allowTransparency: true,
      theme: THEME,
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    searchRef.current = search;

    const dataDisposable = term.onData((data) => {
      if (!term.options.disableStdin) callbacksRef.current.onInput(data);
    });
    const resizeDisposable = term.onResize(({ cols, rows }) => {
      callbacksRef.current.onResize(cols, rows);
    });
    const scrollDisposable = term.onScroll((position) => {
      const buffer = term.buffer.active;
      callbacksRef.current.onScrollState(position >= buffer.baseY);
    });
    const searchDisposable = search.onDidChangeResults(({ resultIndex, resultCount }) => {
      callbacksRef.current.onSearchResults(resultIndex, resultCount);
    });
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true;
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (mod && !event.altKey && key === 'f') {
        callbacksRef.current.onShortcut('find');
        return false;
      }
      if (mod && event.shiftKey && key === 'c') {
        const selection = term.getSelection();
        if (selection && typeof navigator !== 'undefined' && navigator.clipboard) {
          void navigator.clipboard.writeText(selection).catch(() => undefined);
        }
        return false;
      }
      if (mod && !event.shiftKey && key === 'a') {
        term.selectAll();
        return false;
      }
      return true;
    });

    const fitNow = () => {
      try {
        fit.fit();
      } catch {
        // The host can be hidden (zero size) while another workspace tab is open.
      }
    };
    fitNow();
    const frame = window.requestAnimationFrame(fitNow);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        if (document.visibilityState !== 'hidden') fitNow();
      });
      observer.observe(host);
    }
    const onWindowResize = () => fitNow();
    window.addEventListener('resize', onWindowResize);

    apiRef.current = {
      focus: () => term.focus(),
      fit: fitNow,
      scrollToBottom: () => term.scrollToBottom(),
      clear: () => {
        term.reset();
        writtenRef.current = '';
      },
      findNext: (query) => {
        search.findNext(query, {
          incremental: false,
          decorations: {
            matchBackground: '#3b2f00',
            matchBorder: '#d29922',
            matchOverviewRuler: '#d29922',
            activeMatchBackground: '#d29922',
            activeMatchBorder: '#ffffff',
            activeMatchColorOverviewRuler: '#ffffff',
          },
        });
      },
      findPrevious: (query) => {
        search.findPrevious(query, {
          incremental: false,
          decorations: {
            matchBackground: '#3b2f00',
            matchBorder: '#d29922',
            matchOverviewRuler: '#d29922',
            activeMatchBackground: '#d29922',
            activeMatchBorder: '#ffffff',
            activeMatchColorOverviewRuler: '#ffffff',
          },
        });
      },
      clearSearch: () => search.clearDecorations(),
      getSelection: () => term.getSelection(),
    };

    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('resize', onWindowResize);
      observer?.disconnect();
      dataDisposable.dispose();
      resizeDisposable.dispose();
      scrollDisposable.dispose();
      searchDisposable.dispose();
      apiRef.current = null;
      termRef.current = null;
      fitRef.current = null;
      searchRef.current = null;
      writtenRef.current = '';
      term.dispose();
    };
    // The terminal instance lives for the component lifetime; option and input
    // changes are applied through the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontSize = fontSize;
    term.options.disableStdin = !interactive;
    term.options.cursorBlink = interactive;
    try {
      fitRef.current?.fit();
    } catch {
      // Hidden host; the next resize observer notification fits it.
    }
  }, [fontSize, interactive]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (lastProcessRef.current !== processId) {
      lastProcessRef.current = processId;
      writtenRef.current = '';
      term.reset();
    }
    const previous = writtenRef.current;
    if (logText.length === 0) {
      if (previous.length > 0) {
        term.reset();
        writtenRef.current = '';
      }
      return;
    }
    if (previous.length > 0 && logText.startsWith(previous)) {
      const delta = logText.slice(previous.length);
      if (delta.length > 0) term.write(delta);
    } else {
      term.reset();
      term.write(logText);
    }
    writtenRef.current = logText;
    if (followRef.current) term.scrollToBottom();
  }, [logText, processId]);

  useEffect(() => {
    if (followOutput) termRef.current?.scrollToBottom();
  }, [followOutput]);

  useEffect(() => {
    if (!active) return undefined;
    const frame = window.requestAnimationFrame(() => {
      try {
        fitRef.current?.fit();
      } catch {
        // Hidden host.
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [active]);

  return <div ref={hostRef} className={styles.xtermHost} data-xterm-terminal="true" />;
}
