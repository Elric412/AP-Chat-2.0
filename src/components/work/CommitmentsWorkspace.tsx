import { useCallback, useEffect, useMemo, useState } from 'react';
import { AnimatePresence, LayoutGroup, motion, useReducedMotion } from 'framer-motion';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Check,
  Inbox,
  ListChecks,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { cn } from '@/lib/utils';
import { SegmentedTabs, type SegmentedTabItem } from '../workspace/SegmentedTabs';
import type { Commitment, Decision, Evidence } from '../../superagent/types';
import { apiClient } from '../../lib/api-client';
import { useAppStore } from '../../store';
import { backdropTransition, drawerRightMotion, getAnimSpeedProfile, prefersReducedMotion } from '../../lib/motion';
import modalStyles from '../workspace/WorkspaceModal.module.css';
import styles from './CommitmentsWorkspace.module.css';

interface Scoreboard {
  commitmentsCreated: number;
  commitmentsClosed: number;
  closureRate: number;
  p50TimeToCloseMs: number;
  p95TimeToCloseMs: number;
  humanMinutes: number;
  interruptPrecision: number;
  planRejectionRate: number;
  incidents: number;
  guardRecall: number | null;
  cacheHitRate: number;
  costPerClosedUsd: number;
  orphanViolations: number;
}

interface StateResponse {
  commitments: Commitment[];
  inbox: Decision[];
  notifications: Array<{ id: number; tier: number; reason: string; sentAt: number; reaction: string | null }>;
  events: Array<{ id: number; source: string; trust: string; kind: string; ts: number }>;
  scoreboard: Scoreboard;
  usage: { inputTokens: number; cachedInputTokens: number; costUsd: number; calls: number };
}

interface DetailResponse {
  commitment: Commitment;
  log: Array<{ id: number; ts: number; kind: string; payload: Record<string, unknown> }>;
  evidence: Evidence[];
  effects: Array<{ id: number; tool: string; class: string; status: string; createdAt: number }>;
  decisions: Decision[];
}

type ViewTab = 'commitments' | 'inbox' | 'scoreboard';

const EMPTY_STATE: StateResponse = {
  commitments: [],
  inbox: [],
  notifications: [],
  events: [],
  scoreboard: {
    commitmentsCreated: 0,
    commitmentsClosed: 0,
    closureRate: 0,
    p50TimeToCloseMs: 0,
    p95TimeToCloseMs: 0,
    humanMinutes: 0,
    interruptPrecision: 0,
    planRejectionRate: 0,
    incidents: 0,
    guardRecall: null,
    cacheHitRate: 0,
    costPerClosedUsd: 0,
    orphanViolations: 0,
  },
  usage: { inputTokens: 0, cachedInputTokens: 0, costUsd: 0, calls: 0 },
};

function authHeaders(): Record<string, string> {
  return { 'Content-Type': 'application/json', ...apiClient.getAuthHeaders() };
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { ...authHeaders(), ...(init?.headers ?? {}) },
  });
  const text = await response.text();
  let data: unknown = {};
  if (text) {
    try {
      data = JSON.parse(text) as unknown;
    } catch {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      throw new Error(`Unexpected non-JSON response (${response.status})`);
    }
  }
  if (!response.ok) {
    const errObj = data as { error?: string | { message?: string } };
    const message =
      typeof errObj.error === 'string'
        ? errObj.error
        : errObj.error?.message ?? `HTTP ${response.status}`;
    throw new Error(message);
  }
  return data as T;
}

function compactId(id: string): string {
  return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

function formatDuration(ms: number): string {
  if (!ms) return '—';
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  return `${Math.round(ms / 60_000)}m`;
}

function statusTone(state: Commitment['state']): string {
  if (state === 'delivered' || state === 'closed') return 'ok';
  if (state === 'failed' || state === 'cancelled') return 'bad';
  if (state === 'awaiting_human') return 'attention';
  if (state === 'active' || state === 'verifying') return 'live';
  return 'idle';
}

export function CommitmentsWorkspace({ createTrigger = 0 }: { createTrigger?: number }): JSX.Element {
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();
  const profile = useMemo(() => getAnimSpeedProfile(animSpeed), [animSpeed]);
  const isInstant = Boolean(reduced) || animSpeed === 'instant' || prefersReducedMotion();
  const enterSec = isInstant ? 0.001 : Math.max(0.14, Number((profile.enterMs / 1000).toFixed(3)));
  const exitSec = isInstant ? 0.001 : Math.max(0.085, Number((profile.exitMs / 1000).toFixed(3)));

  const [state, setState] = useState<StateResponse>(EMPTY_STATE);
  const [tab, setTab] = useState<ViewTab>(() => {
    if (typeof window === 'undefined') return 'commitments';
    const v = new URLSearchParams(window.location.search).get('view');
    return v === 'inbox' || v === 'scoreboard' ? v : 'commitments';
  });
  const [composeOpen, setComposeOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [detail, setDetail] = useState<DetailResponse | null>(null);
  const [title, setTitle] = useState('');
  const [intent, setIntent] = useState('');
  const [mode, setMode] = useState<'evidence' | 'human'>('evidence');

  useEffect(() => {
    if (createTrigger <= 0) return;
    setComposeOpen(true);
  }, [createTrigger]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    let dirty = false;
    let shouldOpen = false;
    const v = params.get('view');
    if (v === 'inbox' || v === 'scoreboard' || v === 'commitments') {
      setTab(v);
      params.delete('view');
      dirty = true;
    }
    if (params.get('new') === '1') {
      shouldOpen = true;
      params.delete('new');
      dirty = true;
    }
    if (dirty) {
      const nextQuery = params.toString();
      window.history.replaceState(null, '', `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}${window.location.hash}`);
    }
    if (!shouldOpen) return;
    setComposeOpen(true);
  }, []);

  const load = useCallback(async () => {
    try {
      const next = await request<StateResponse>('/api/superagent/state');
      setState(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      void load();
    }, 5_000);
    return () => clearInterval(timer);
  }, [load]);

  const submit = useCallback(async () => {
    if (!title.trim() || !intent.trim()) {
      setCreateError('Both a title and an intent are required.');
      return;
    }
    setBusy('create');
    setCreateError(null);
    try {
      const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'note';
      const path = `notes/${slug}.md`;
      const body = {
        title: title.trim(),
        intent: intent.trim(),
        predicate:
          mode === 'evidence'
            ? { type: 'evidence', spec: { check: 'effect_staged', tool: 'write_file', payload: { path } } }
            : { type: 'human', spec: {} },
        envelope: {
          maxEffectClass: 'sandbox',
          budgetUsd: 1,
          budgetTokens: 50_000,
          resources: ['notes'],
          tools: ['write_file', 'read_file', 'check_exists'],
        },
        state: 'active',
        plan: [
          {
            tool: 'write_file',
            resource: 'notes',
            payload: { path, content: intent.trim(), resource: 'notes' },
            note: `draft ${path}`,
          },
          { tool: 'done', note: 'draft complete' },
        ],
      };
      const created = await request<{ commitment: Commitment }>('/api/superagent/commitments', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      setTitle('');
      setIntent('');
      setComposeOpen(false);
      await load();
      setTab('commitments');
      setBusy('advance:' + created.commitment.id);
      await request(`/api/superagent/commitments/${created.commitment.id}/advance`, { method: 'POST' });
      await load();
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }, [title, intent, mode, load]);

  const act = useCallback(
    async (commitmentId: string, action: 'activate' | 'advance') => {
      setBusy(`${action}:${commitmentId}`);
      setError(null);
      try {
        await request(`/api/superagent/commitments/${commitmentId}/${action}`, { method: 'POST' });
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(null);
      }
    },
    [load],
  );

  const decide = useCallback(
    async (decisionId: string, optionId: string) => {
      setBusy(`decision:${decisionId}`);
      setError(null);
      try {
        await request(`/api/superagent/decisions/${decisionId}`, {
          method: 'POST',
          body: JSON.stringify({ optionId }),
        });
        setDetail(null);
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(null);
      }
    },
    [load],
  );

  const inspect = useCallback(async (commitmentId: string) => {
    try {
      setDetail(await request<DetailResponse>(`/api/superagent/commitments/${commitmentId}`));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const filteredCommitments = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return state.commitments;
    return state.commitments.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.intent.toLowerCase().includes(q) ||
        item.state.toLowerCase().includes(q),
    );
  }, [state.commitments, searchQuery]);

  const filteredInbox = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return state.inbox;
    return state.inbox.filter(
      (item) =>
        item.card.title.toLowerCase().includes(q) ||
        item.kind.toLowerCase().includes(q),
    );
  }, [state.inbox, searchQuery]);

  const tabs: ReadonlyArray<SegmentedTabItem<ViewTab>> = [
    { id: 'commitments', label: 'Commitments', icon: ListChecks, count: state.commitments.length || undefined },
    { id: 'inbox', label: 'Inbox', icon: Inbox, count: state.inbox.length || undefined },
    { id: 'scoreboard', label: 'Scoreboard', icon: Activity },
  ];

  return (
    <div className={styles.root}>
      <div className={styles.toolbar}>
        <div className={styles.toolbarLeft}>
          <SegmentedTabs
            tabs={tabs}
            value={tab}
            onChange={setTab}
            layoutId="commitments-sub-tabs"
            size="compact"
            ariaLabel="Commitments sections"
          />
          {tab !== 'scoreboard' && (
            <label className={styles.searchWrap}>
              <Search size={13} className={styles.searchIcon} aria-hidden="true" />
              <input
                type="text"
                className={styles.searchInput}
                placeholder={tab === 'inbox' ? 'Filter inbox…' : 'Filter commitments…'}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                aria-label="Filter commitments"
              />
            </label>
          )}
        </div>

        <div className={styles.toolbarActions}>
          <button type="button" className={styles.iconBtn} onClick={() => void load()} aria-label="Refresh commitments">
            <RefreshCw size={14} className={loading ? styles.spinning : undefined} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={styles.primary}
            onClick={() => {
              setCreateError(null);
              setComposeOpen(true);
            }}
          >
            <Plus size={14} aria-hidden="true" />
            New commitment
          </button>
        </div>
      </div>

      {error && (
        <div className={styles.error} role="alert">
          <ShieldCheck size={15} />
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} aria-label="Dismiss">
            <X size={13} />
          </button>
        </div>
      )}

      <Dialog
        open={composeOpen}
        onOpenChange={(open) => {
          if (busy !== 'create') {
            setComposeOpen(open);
            if (!open) setCreateError(null);
          }
        }}
      >
        <DialogContent className={modalStyles.dialog}>
          <DialogHeader className={cn('flex-row space-y-0', modalStyles.header)}>
            <span className={modalStyles.headerIcon} aria-hidden="true">
              <ListChecks size={16} />
            </span>
            <div className={modalStyles.headerText}>
              <DialogTitle className={modalStyles.title}>New commitment</DialogTitle>
              <DialogDescription className={modalStyles.description}>
                Define a checkable deliverable backed by ledger effects and supporting evidence.
              </DialogDescription>
            </div>
          </DialogHeader>
          <form
            className={modalStyles.form}
            aria-busy={busy === 'create' || busy?.startsWith('advance:')}
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <DialogBody className={modalStyles.body}>
              <div className={modalStyles.fieldGroup}>
                <label className={modalStyles.fieldLabel} htmlFor="commitment-title">
                  Title
                </label>
                <input
                  id="commitment-title"
                  className={modalStyles.input}
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder="What should be done?"
                  maxLength={200}
                  disabled={busy !== null}
                />
              </div>

              <div className={modalStyles.fieldGroup}>
                <label className={modalStyles.fieldLabel} htmlFor="commitment-intent">
                  Intent &amp; definition of done
                </label>
                <textarea
                  id="commitment-intent"
                  className={modalStyles.textarea}
                  rows={3}
                  value={intent}
                  onChange={(event) => setIntent(event.target.value)}
                  placeholder="Describe the deliverable and what done looks like."
                  maxLength={5000}
                  disabled={busy !== null}
                />
              </div>

              <div className={modalStyles.fieldGroup}>
                <span className={modalStyles.fieldLabel}>Completion check</span>
                <LayoutGroup id="commitment-mode-segment">
                  <div className={modalStyles.segmented} role="radiogroup" aria-label="Completion check">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={mode === 'evidence'}
                      data-active={mode === 'evidence'}
                      className={modalStyles.segmentBtn}
                      disabled={busy !== null}
                      onClick={() => setMode('evidence')}
                    >
                      {mode === 'evidence' && (
                        <motion.span
                          layoutId="commitment-mode-pill"
                          className={modalStyles.segmentIndicator}
                          aria-hidden="true"
                          transition={isInstant ? { duration: 0.001 } : profile.spring}
                        />
                      )}
                      <span className={modalStyles.segmentInner}>File written (evidence)</span>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={mode === 'human'}
                      data-active={mode === 'human'}
                      className={modalStyles.segmentBtn}
                      disabled={busy !== null}
                      onClick={() => setMode('human')}
                    >
                      {mode === 'human' && (
                        <motion.span
                          layoutId="commitment-mode-pill"
                          className={modalStyles.segmentIndicator}
                          aria-hidden="true"
                          transition={isInstant ? { duration: 0.001 } : profile.spring}
                        />
                      )}
                      <span className={modalStyles.segmentInner}>Human sign-off</span>
                    </button>
                  </div>
                </LayoutGroup>
                <AnimatePresence mode="wait" initial={false}>
                  <motion.p
                    key={mode}
                    className={modalStyles.hint}
                    initial={isInstant ? false : { opacity: 0, y: 3 }}
                    animate={{
                      opacity: 1,
                      y: 0,
                      transition: { duration: isInstant ? 0.001 : enterSec * 0.75, ease: profile.easeOut },
                    }}
                    exit={
                      isInstant
                        ? { opacity: 0, transition: { duration: 0.001 } }
                        : { opacity: 0, y: -2, transition: { duration: exitSec * 0.65, ease: profile.easeOut } }
                    }
                  >
                    {mode === 'evidence'
                      ? 'Completes automatically once the staged file write effect is verified.'
                      : 'Queues an explicit decision card in your Inbox for manual acceptance.'}
                  </motion.p>
                </AnimatePresence>
              </div>
            </DialogBody>

            <DialogFooter className={cn('sm:flex-col sm:items-stretch', modalStyles.footer)}>
              <AnimatePresence initial={false}>
                {createError && (
                  <motion.div
                    className={modalStyles.errorWrap}
                    initial={isInstant ? false : { opacity: 0, y: -4 }}
                    animate={{
                      opacity: 1,
                      y: 0,
                      transition: isInstant
                        ? { duration: 0.001 }
                        : { duration: enterSec * 0.85, ease: profile.easeOut },
                    }}
                    exit={
                      isInstant
                        ? { opacity: 0, transition: { duration: 0.001 } }
                        : {
                            opacity: 0,
                            y: -3,
                            transition: { duration: exitSec * 0.8, ease: profile.easeOut },
                          }
                    }
                  >
                    <p className={modalStyles.errorBox} role="alert">
                      <AlertTriangle size={14} aria-hidden="true" />
                      <span>{createError}</span>
                    </p>
                  </motion.div>
                )}
              </AnimatePresence>
              <div className={modalStyles.footerActions}>
                <button
                  type="button"
                  className={modalStyles.cancelBtn}
                  onClick={() => setComposeOpen(false)}
                  disabled={busy !== null}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className={modalStyles.submitBtn}
                  disabled={busy !== null || !title.trim() || !intent.trim()}
                >
                  {busy === 'create' || busy?.startsWith('advance:') ? (
                    <Loader2 size={14} className={modalStyles.spin} />
                  ) : (
                    <ArrowRight size={14} />
                  )}
                  Create &amp; advance
                </button>
              </div>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {tab === 'commitments' && (
        <div className={styles.list}>
          {filteredCommitments.length === 0 ? (
            <div className={styles.emptyStage}>
              <ListChecks size={24} aria-hidden="true" />
              <h2>{state.commitments.length === 0 ? 'No commitments yet' : 'No matching commitments'}</h2>
              <p>
                Create a commitment with a checkable definition of done. Every transition writes a ledger entry, effect record, and supporting evidence.
              </p>
              <button
                type="button"
                className={styles.primary}
                onClick={() => {
                  setCreateError(null);
                  setComposeOpen(true);
                }}
              >
                <Plus size={14} aria-hidden="true" /> New commitment
              </button>
            </div>
          ) : (
            <AnimatePresence initial={false}>
              {filteredCommitments.map((commitment) => (
                <motion.div
                  key={commitment.id}
                  initial={isInstant ? false : { opacity: 0, y: 5 }}
                  animate={{
                    opacity: 1,
                    y: 0,
                    transition: isInstant
                      ? { duration: 0.001 }
                      : { duration: enterSec, ease: profile.easeOut },
                  }}
                  exit={
                    isInstant
                      ? { opacity: 0, transition: { duration: 0.001 } }
                      : {
                          opacity: 0,
                          y: -3,
                          transition: { duration: exitSec, ease: profile.easeOut },
                        }
                  }
                >
                  <article className={styles.card} data-tone={statusTone(commitment.state)}>
                    <div className={styles.cardMain}>
                      <div className={styles.cardTop}>
                        <span className={styles.state} data-tone={statusTone(commitment.state)}>
                          {commitment.state.replace('_', ' ')}
                        </span>
                        <span className={styles.id}>{compactId(commitment.id)}</span>
                        <span className={styles.predicate}>{commitment.predicate.type}</span>
                      </div>
                      <h2>{commitment.title}</h2>
                      <p>{commitment.intent}</p>
                      <div className={styles.meta}>
                        <span>{commitment.envelope.maxEffectClass}</span>
                        <span>{commitment.envelope.resources.join(', ') || 'no resources'}</span>
                        <span>{(commitment.plan ?? []).length} planned steps</span>
                      </div>
                    </div>
                    <div className={styles.cardActions}>
                      <button type="button" className={styles.ghost} onClick={() => void inspect(commitment.id)}>
                        Inspect
                      </button>
                      {commitment.state === 'proposed' && (
                        <button
                          type="button"
                          className={styles.secondary}
                          disabled={busy !== null}
                          onClick={() => void act(commitment.id, 'activate')}
                        >
                          {busy === `activate:${commitment.id}` ? <Loader2 size={13} className={styles.spinning} /> : <Check size={13} />}
                          Activate
                        </button>
                      )}
                      {commitment.state === 'active' && (
                        <button
                          type="button"
                          className={styles.secondary}
                          disabled={busy !== null}
                          onClick={() => void act(commitment.id, 'advance')}
                        >
                          {busy === `advance:${commitment.id}` ? <Loader2 size={13} className={styles.spinning} /> : <Play size={13} />}
                          Advance
                        </button>
                      )}
                    </div>
                  </article>
                </motion.div>
              ))}
            </AnimatePresence>
          )}
        </div>
      )}

      {tab === 'inbox' && (
        <div className={styles.list}>
          {filteredInbox.length === 0 ? (
            <div className={styles.emptyStage}>
              <Inbox size={24} aria-hidden="true" />
              <h2>Inbox zero</h2>
              <p>Plans, irreversible side effects, and human acceptances queue here for explicit sign-off.</p>
            </div>
          ) : (
            <AnimatePresence initial={false}>
              {filteredInbox.map((decision) => (
                <motion.div
                  key={decision.id}
                  initial={isInstant ? false : { opacity: 0, y: 5 }}
                  animate={{
                    opacity: 1,
                    y: 0,
                    transition: isInstant
                      ? { duration: 0.001 }
                      : { duration: enterSec, ease: profile.easeOut },
                  }}
                  exit={
                    isInstant
                      ? { opacity: 0, transition: { duration: 0.001 } }
                      : {
                          opacity: 0,
                          y: -3,
                          transition: { duration: exitSec, ease: profile.easeOut },
                        }
                  }
                >
                  <article className={styles.card} data-tone="attention">
                    <div className={styles.cardMain}>
                      <div className={styles.cardTop}>
                        <span className={styles.state} data-tone="attention">{decision.kind}</span>
                        <span className={styles.id}>{compactId(decision.id)}</span>
                      </div>
                      <h2>{decision.card.title}</h2>
                      <p>{decision.card.options.find((option) => option.id === decision.card.recommended)?.consequence}</p>
                      {decision.card.diff && <pre className={styles.diff}>{decision.card.diff.slice(0, 900)}</pre>}
                      <div className={styles.meta}>
                        <span>undo: {decision.card.undo}</span>
                        <span>default: {decision.card.defaultIfNoReply ?? 'wait'}</span>
                      </div>
                    </div>
                    <div className={styles.cardActions}>
                      {decision.card.options.map((option) => (
                        <button
                          key={option.id}
                          type="button"
                          className={option.id === decision.card.recommended ? styles.primary : styles.ghost}
                          disabled={busy !== null}
                          title={option.consequence}
                          onClick={() => void decide(decision.id, option.id)}
                        >
                          {busy === `decision:${decision.id}` ? <Loader2 size={13} className={styles.spinning} /> : option.id === decision.card.recommended ? <Check size={13} /> : <X size={13} />}
                          {option.label}
                        </button>
                      ))}
                    </div>
                  </article>
                </motion.div>
              ))}
            </AnimatePresence>
          )}
        </div>
      )}

      {tab === 'scoreboard' && (
        <div className={styles.scoreboard}>
          <div className={styles.metric}>
            <span>Closure rate</span>
            <strong>{(state.scoreboard.closureRate * 100).toFixed(0)}%</strong>
            <small>{state.scoreboard.commitmentsClosed}/{state.scoreboard.commitmentsCreated} delivered</small>
          </div>
          <div className={styles.metric}>
            <span>Time to close</span>
            <strong>{formatDuration(state.scoreboard.p95TimeToCloseMs)}</strong>
            <small>p95 · p50 {formatDuration(state.scoreboard.p50TimeToCloseMs)}</small>
          </div>
          <div className={styles.metric}>
            <span>Human minutes</span>
            <strong>{state.scoreboard.humanMinutes.toFixed(1)}</strong>
            <small>{state.inbox.length} decisions waiting</small>
          </div>
          <div className={styles.metric}>
            <span>Interrupt precision</span>
            <strong>{(state.scoreboard.interruptPrecision * 100).toFixed(0)}%</strong>
            <small>{state.notifications.filter((n) => n.tier >= 3).length} pushed</small>
          </div>
          <div className={styles.metric}>
            <span>Guard recall</span>
            <strong>{state.scoreboard.guardRecall === null ? 'suite' : `${(state.scoreboard.guardRecall * 100).toFixed(0)}%`}</strong>
            <small>planted attacks blocked</small>
          </div>
          <div className={styles.metric}>
            <span>Cache hit rate</span>
            <strong>{(state.scoreboard.cacheHitRate * 100).toFixed(0)}%</strong>
            <small>{state.usage.calls} model calls logged</small>
          </div>
          <div className={styles.metric}>
            <span>Cost / closed</span>
            <strong>${state.scoreboard.costPerClosedUsd.toFixed(4)}</strong>
            <small>${state.usage.costUsd.toFixed(4)} total</small>
          </div>
          <div className={styles.metric} data-alert={state.scoreboard.orphanViolations > 0}>
            <span>Orphan violations</span>
            <strong>{state.scoreboard.orphanViolations}</strong>
            <small>must be zero</small>
          </div>
        </div>
      )}

      <AnimatePresence>
        {detail && (
          <>
            <motion.div
              className={styles.drawerBackdrop}
              onClick={() => setDetail(null)}
              initial={backdropTransition.initial}
              animate={backdropTransition.animate}
              exit={backdropTransition.exit}
              aria-hidden="true"
            />
            <motion.aside
              className={styles.drawer}
              aria-label="Commitment details"
              initial={drawerRightMotion.initial}
              animate={drawerRightMotion.animate}
              exit={drawerRightMotion.exit}
            >
              <header>
                <div>
                  <span className={styles.eyebrow}>Ledger trace</span>
                  <h2>{detail.commitment.title}</h2>
                </div>
                <button type="button" className={styles.iconBtn} onClick={() => setDetail(null)} aria-label="Close details">
                  <X size={16} />
                </button>
              </header>
              <div className={styles.drawerScroll}>
                <section>
                  <h3>Log</h3>
                  {detail.log.slice(-30).map((entry) => (
                    <div key={entry.id} className={styles.logRow}>
                      <span>{entry.kind}</span>
                      <code>{JSON.stringify(entry.payload).slice(0, 220)}</code>
                    </div>
                  ))}
                </section>
                <section>
                  <h3>Effects</h3>
                  {detail.effects.length === 0 && <p className={styles.muted}>No effects yet.</p>}
                  {detail.effects.map((effect) => (
                    <div key={effect.id} className={styles.logRow}>
                      <span>{effect.tool}</span>
                      <code>{effect.class} · {effect.status}</code>
                    </div>
                  ))}
                </section>
                <section>
                  <h3>Evidence</h3>
                  {detail.evidence.length === 0 && <p className={styles.muted}>No evidence yet.</p>}
                  {detail.evidence.map((row) => (
                    <div key={row.id} className={styles.logRow}>
                      <span>{row.kind}</span>
                      <code>{row.uri}</code>
                    </div>
                  ))}
                </section>
              </div>
            </motion.aside>
          </>
        )}
      </AnimatePresence>
    </div>
  );
}
