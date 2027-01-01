import { useMemo, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  AlertTriangle,
  CheckCircle2,
  Hammer,
  Play,
  Plus,
  Search,
  ShieldAlert,
  ShieldCheck,
  Wrench,
} from 'lucide-react';
import { useAppStore } from '../../store';
import { getAnimSpeedProfile } from '../../lib/motion';
import type { GapAnalysis } from '../../intelligence-os/capability';
import type { CapabilityRecord, EffectKind } from '../../intelligence-os/types';
import { capabilityStateTone, formatBudgetCompact, formatEffectLabel, formatEnumLabel } from './types';
import type { IntelligenceWorkspaceState } from './useIntelligenceWorkspace';
import {
  GridDisclosure,
  RevealSection,
  StatusIndicatorDot,
  TapButton,
  toneClass,
} from './MotionPrimitives';
import styles from './IntelligenceCommand.module.css';

interface CapabilitiesWorkspaceProps {
  readonly ws: IntelligenceWorkspaceState;
}

const DEFAULT_SANDBOX_SOURCE = `export function run(input) {\n  return { ok: true, sample: Boolean(input?.sample) };\n}`;

export function CapabilitiesWorkspace({ ws }: CapabilitiesWorkspaceProps): JSX.Element {
  const [needDesc, setNeedDesc] = useState('');
  const [needKeywords, setNeedKeywords] = useState('');
  const [needEffect, setNeedEffect] = useState<EffectKind>('read_only');
  const [gapResult, setGapResult] = useState<GapAnalysis | null>(null);

  const [forgeName, setForgeName] = useState('');
  const [forgePurpose, setForgePurpose] = useState('');
  const [forgeInputs, setForgeInputs] = useState('path:string');
  const [forgeOutputs, setForgeOutputs] = useState('report:json');
  const [forgeEffect, setForgeEffect] = useState<EffectKind>('read_only');
  const [forgeGapReason, setForgeGapReason] = useState('');

  const [artifactSources, setArtifactSources] = useState<Readonly<Record<string, string>>>({});
  const [inventorySearch, setInventorySearch] = useState('');
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();
  const profile = useMemo(() => getAnimSpeedProfile(animSpeed), [animSpeed]);
  const isInstant = Boolean(reduced) || animSpeed === 'instant';
  const enterSec = Math.max(0.11, (profile.enterMs / 1000) * 0.78);
  const exitSec = Math.max(0.065, (profile.exitMs / 1000) * 0.62);

  const handleAnalyzeGap = (): void => {
    if (!needDesc.trim() && !needKeywords.trim()) return;
    const keywords = needKeywords
      .split(/[,\s]+/)
      .map((k) => k.trim())
      .filter(Boolean);
    const analysis = ws.assessGap({
      description: needDesc.trim() || keywords.join(' '),
      keywords,
      requiredEffect: needEffect,
      requiredPermissions: ['read'],
    });
    setGapResult(analysis);
  };

  const handleDraftForgeFromGap = (): void => {
    if (!gapResult) return;
    setForgePurpose(needDesc.trim());
    setForgeGapReason(gapResult.reason);
    setForgeEffect(needEffect);
    if (!forgeName.trim()) {
      const words = needDesc
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9\s]+/g, '')
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 3);
      setForgeName(words.join('_') || 'custom_tool');
    }
  };

  const handleProposeCapability = (): void => {
    if (!forgeName.trim() || !forgePurpose.trim()) {
      ws.notify('Enter both a tool name and what it does.', 'warning');
      return;
    }
    const created = ws.proposeCapability({
      name: forgeName,
      purpose: forgePurpose,
      effect: forgeEffect,
      inputs: forgeInputs
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      outputs: forgeOutputs
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      gapReason: forgeGapReason.trim() || 'Requested missing tool',
    });
    if (created) {
      setForgeName('');
      setForgePurpose('');
      setForgeGapReason('');
    }
  };

  const handleValidate = (record: CapabilityRecord): void => {
    const source = artifactSources[record.spec.id] ?? DEFAULT_SANDBOX_SOURCE;
    const artifact = {
      source,
      declaredInputs: record.spec.inputs,
      declaredOutputs: record.spec.outputs,
    };
    if (ws.runtimeTarget === 'server') {
      void ws.validateCapabilityOnServer(record.spec.id, artifact);
    } else {
      void ws.validateCapabilityLocally(record, artifact);
    }
  };

  const filteredInventory = useMemo(() => {
    const q = inventorySearch.trim().toLowerCase();
    const match = (list: readonly string[]) =>
      q ? list.filter((item) => item.toLowerCase().includes(q)) : list;

    return {
      tools: match(ws.hostInventory.tools),
      skills: match(ws.hostInventory.skills),
      apx: match(ws.hostInventory.apxCapabilities),
      symbols: match(ws.hostInventory.projectSymbols),
    };
  }, [ws.hostInventory, inventorySearch]);

  const sandboxIsolated =
    ws.runtimeTarget === 'server' && Boolean(ws.serverOverview?.sandbox.isolated);

  return (
    <div className={styles.stagePanel}>
      <RevealSection index={0}>
        <div
          className={`${styles.callout} ${sandboxIsolated ? styles.calloutInfo : ''}`}
          role="note"
        >
          {sandboxIsolated ? (
            <ShieldCheck size={16} className={styles.toneSuccess} aria-hidden="true" />
          ) : (
            <ShieldAlert size={16} className={styles.toneWarning} aria-hidden="true" />
          )}
          <div className="flex flex-col gap-0.5 text-xs">
            <span className="font-semibold text-[var(--color-text-1)]">
              {ws.runtimeTarget === 'server'
                ? sandboxIsolated
                  ? 'Isolated server sandbox active'
                  : 'Server sandbox has no OS lock'
                : 'Code sandbox is unavailable in browser mode'}
            </span>
            <span className="text-[var(--color-text-2)]">
              {ws.runtimeTarget === 'server'
                ? ws.serverOverview?.sandbox.detail ??
                  'Custom tool checks run on the AP-Chat server.'
                : 'You can search existing tools and draft new tool specs here, but running custom tool code is blocked in the browser for safety.'}
            </span>
          </div>
        </div>
      </RevealSection>

      <div className={styles.splitHalf}>
        <RevealSection index={1}>
          <section className={styles.surface} aria-labelledby="gap-analyzer-heading">
            <div className={styles.sectionHeader}>
              <div>
                <h2 id="gap-analyzer-heading" className={styles.sectionTitle}>
                  Check existing tools
                </h2>
                <p className={styles.sectionDesc}>
                  Searches built-in tools, active plugins, and enabled skills to see if AP-Chat
                  already handles what you need before creating something new.
                </p>
              </div>
            </div>

            <div className="mt-4 flex flex-col gap-3">
              <label className={styles.fieldLabel}>
                What do you need the assistant to do?
                <textarea
                  className={styles.textarea}
                  style={{ minHeight: '68px' }}
                  value={needDesc}
                  onChange={(e) => setNeedDesc(e.target.value)}
                  placeholder="Example: Compare two OpenAPI specs and list breaking changes"
                />
              </label>

              <div className="grid gap-3 sm:grid-cols-2">
                <label className={styles.fieldLabel}>
                  Keywords (comma or space separated)
                  <input
                    className={styles.field}
                    value={needKeywords}
                    onChange={(e) => setNeedKeywords(e.target.value)}
                    placeholder="openapi, schema, diff"
                  />
                </label>

                <label className={styles.fieldLabel}>
                  Changes allowed
                  <select
                    className={styles.select}
                    value={needEffect}
                    onChange={(e) => setNeedEffect(e.target.value as EffectKind)}
                  >
                    <option value="read_only">Read-only (no edits)</option>
                    <option value="idempotent_write">Safe edits (repeatable)</option>
                    <option value="deduplicated_write">Tracked edits (deduplicated)</option>
                    <option value="compensatable">Reversible edits (rollbackable)</option>
                  </select>
                </label>
              </div>

              <div className="flex justify-end">
                <TapButton
                  type="button"
                  size="small"
                  variant="primary"
                  disabled={!needDesc.trim() && !needKeywords.trim()}
                  onClick={handleAnalyzeGap}
                >
                  <Search size={12} aria-hidden="true" />
                  <span>Search existing tools</span>
                </TapButton>
              </div>

              <AnimatePresence initial={false}>
                {gapResult && (
                  <motion.div
                    key={`${gapResult.gap}-${gapResult.reason}`}
                    className={styles.insetPanel}
                    initial={isInstant ? false : { opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={
                      isInstant
                        ? undefined
                        : { opacity: 0, y: -2, transition: { duration: exitSec, ease: profile.easeOut } }
                    }
                    transition={{ duration: enterSec, ease: profile.easeOut }}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--color-text-1)]">
                        {gapResult.gap ? (
                          <AlertTriangle size={14} className={styles.toneWarning} aria-hidden="true" />
                        ) : (
                          <CheckCircle2 size={14} className={styles.toneSuccess} aria-hidden="true" />
                        )}
                        <span>
                          {gapResult.gap
                            ? 'No matching tool found'
                            : gapResult.compositionPossible
                              ? 'Can combine existing tools'
                              : 'Already covered by existing tools'}
                        </span>
                      </span>
                      {gapResult.gap && (
                        <TapButton type="button" size="small" onClick={handleDraftForgeFromGap}>
                          <span>Pre-fill new tool form</span>
                        </TapButton>
                      )}
                    </div>

                    <p className="mt-1 text-xs text-[var(--color-text-2)]">{gapResult.reason}</p>

                    {gapResult.candidates.length > 0 && (
                      <ul className="mt-2 flex flex-col gap-1">
                        {gapResult.candidates.map((cand) => (
                          <li key={`${cand.source}:${cand.name}`} className={styles.kvRow}>
                            <span className={styles.mono}>
                              {cand.source}:{cand.name}
                            </span>
                            <span className={styles.mono}>
                              match {Math.round(cand.score * 100)}%
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          </section>
        </RevealSection>

        <RevealSection index={1}>
          <section className={styles.surface} aria-labelledby="forge-spec-heading">
            <div className={styles.sectionHeader}>
              <div>
                <h2 id="forge-spec-heading" className={styles.sectionTitle}>
                  Propose a new tool
                </h2>
                <p className={styles.sectionDesc}>
                  New tools start as drafts and cannot be reused across missions until they pass
                  sandbox tests.
                </p>
              </div>
            </div>

            <div className="mt-4 flex flex-col gap-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <label className={styles.fieldLabel}>
                  Tool name
                  <input
                    className={styles.field}
                    value={forgeName}
                    onChange={(e) => setForgeName(e.target.value)}
                    placeholder="openapi_diff_checker"
                  />
                </label>

                <label className={styles.fieldLabel}>
                  Changes allowed
                  <select
                    className={styles.select}
                    value={forgeEffect}
                    onChange={(e) => setForgeEffect(e.target.value as EffectKind)}
                  >
                    <option value="read_only">Read-only (no edits)</option>
                    <option value="idempotent_write">Safe edits (repeatable)</option>
                    <option value="deduplicated_write">Tracked edits (deduplicated)</option>
                  </select>
                </label>
              </div>

              <label className={styles.fieldLabel}>
                What it does
                <input
                  className={styles.field}
                  value={forgePurpose}
                  onChange={(e) => setForgePurpose(e.target.value)}
                  placeholder="Compare two OpenAPI JSON files and list breaking changes"
                />
              </label>

              <div className="grid gap-3 sm:grid-cols-2">
                <label className={styles.fieldLabel}>
                  Inputs
                  <input
                    className={styles.field}
                    value={forgeInputs}
                    onChange={(e) => setForgeInputs(e.target.value)}
                  />
                </label>

                <label className={styles.fieldLabel}>
                  Outputs
                  <input
                    className={styles.field}
                    value={forgeOutputs}
                    onChange={(e) => setForgeOutputs(e.target.value)}
                  />
                </label>
              </div>

              <label className={styles.fieldLabel}>
                Why existing tools aren&rsquo;t enough
                <input
                  className={styles.field}
                  value={forgeGapReason}
                  onChange={(e) => setForgeGapReason(e.target.value)}
                  placeholder="No current tool compares OpenAPI contracts"
                />
              </label>

              <div className="flex justify-end">
                <TapButton
                  type="button"
                  size="small"
                  variant="primary"
                  disabled={!forgeName.trim() || !forgePurpose.trim() || ws.runtimeTarget === 'server'}
                  onClick={handleProposeCapability}
                >
                  <Plus size={12} aria-hidden="true" />
                  <span>Draft tool</span>
                </TapButton>
              </div>
            </div>
          </section>
        </RevealSection>
      </div>

      <RevealSection index={2}>
        <section className={styles.surface} aria-labelledby="forge-queue-heading">
          <div className={styles.sectionHeader}>
            <div>
              <h2 id="forge-queue-heading" className={styles.sectionTitle}>
                Custom tool pipeline ({ws.capabilities.length})
              </h2>
              <p className={styles.sectionDesc}>
                Stages: proposed → generating → testing → validated → task-local or reusable.
              </p>
            </div>
          </div>

          {ws.capabilities.length === 0 ? (
            <div className={`${styles.emptyState} mt-4`}>
              <p className={styles.emptyTitle}>No custom tools drafted yet</p>
              <p className={styles.emptyBody}>
                Search existing tools first, then draft a narrowly scoped tool above if something
                is missing.
              </p>
            </div>
          ) : (
            <ul className="mt-4 flex flex-col">
              {ws.capabilities.map((rec) => {
                const tone = capabilityStateTone(rec.state);
                const sourceValue = artifactSources[rec.spec.id] ?? DEFAULT_SANDBOX_SOURCE;

                return (
                  <li key={rec.spec.id} className={styles.dividerRow}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="flex items-center gap-2 text-sm font-semibold text-[var(--color-text-1)]">
                        <StatusIndicatorDot tone={tone} />
                        <span>{rec.spec.name}</span>
                        <span className={`${styles.mono} text-[var(--color-text-3)]`}>
                          v{rec.spec.version}
                        </span>
                      </span>
                      <span className={`${styles.mono} ${toneClass(tone)}`}>
                        {formatEnumLabel(rec.state)}
                      </span>
                    </div>

                    <p className="text-xs text-[var(--color-text-2)]">{rec.spec.purpose}</p>

                    <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--color-text-3)]">
                      <span className={styles.mono}>{formatEffectLabel(rec.spec.effect)}</span>
                      <span className={styles.mono}>origin:{rec.spec.origin}</span>
                      <span className={styles.mono}>
                        tests:{rec.spec.tests.length} (hidden:{' '}
                        {rec.spec.tests.filter((t) => t.heldOut).length})
                      </span>
                      <span className={styles.mono}>
                        runs:{rec.reliability.invocations} · passed:{rec.reliability.successes}
                      </span>
                      <span className={styles.mono}>
                        limit:{formatBudgetCompact('tokens', rec.spec.limits.tokens)}
                      </span>
                    </div>

                    <GridDisclosure open={Boolean(rec.validation)}>
                      {rec.validation && (
                        <div className={`${styles.insetPanel} mt-1 text-xs`}>
                          <span className="font-medium text-[var(--color-text-1)]">
                            Checks: schema={String(rec.validation.schemaOk)} · static=
                            {String(rec.validation.staticOk)} · smoke {rec.validation.testsPassed}/
                            {rec.validation.testsRun} · hidden {rec.validation.heldOutPassed}/
                            {rec.validation.heldOutRun}
                          </span>
                          <p className="text-[var(--color-text-3)] mt-0.5">
                            Sandbox: {rec.validation.isolation.detail}
                          </p>
                        </div>
                      )}
                    </GridDisclosure>

                    <GridDisclosure open={rec.state === 'testing'}>
                      <div className="pt-2 flex flex-col gap-2">
                        <label className={styles.fieldLabel}>
                          Tool source code
                          <textarea
                            className={`${styles.textarea} ${styles.mono}`}
                            style={{ minHeight: '72px' }}
                            value={sourceValue}
                            onChange={(e) =>
                              setArtifactSources((prev) => ({
                                ...prev,
                                [rec.spec.id]: e.target.value,
                              }))
                            }
                          />
                        </label>
                      </div>
                    </GridDisclosure>

                    <div className="flex flex-wrap gap-2 pt-1">
                      {ws.runtimeTarget === 'local' && rec.state === 'proposed' && (
                        <TapButton
                          type="button"
                          size="small"
                          onClick={() =>
                            ws.transitionCapability(
                              rec.spec.id,
                              'generating',
                              'Started building tool',
                            )
                          }
                        >
                          <Hammer size={12} aria-hidden="true" />
                          <span>Build tool</span>
                        </TapButton>
                      )}
                      {ws.runtimeTarget === 'local' && rec.state === 'generating' && (
                        <TapButton
                          type="button"
                          size="small"
                          onClick={() =>
                            ws.transitionCapability(
                              rec.spec.id,
                              'testing',
                              'Ready for safety tests',
                            )
                          }
                        >
                          <Play size={12} aria-hidden="true" />
                          <span>Move to testing</span>
                        </TapButton>
                      )}
                      {rec.state === 'testing' && (
                        <TapButton
                          type="button"
                          size="small"
                          variant="primary"
                          disabled={ws.busy}
                          onClick={() => handleValidate(rec)}
                        >
                          <ShieldCheck size={12} aria-hidden="true" />
                          <span>
                            {ws.runtimeTarget === 'server'
                              ? 'Run server safety check'
                              : 'Run safety check'}
                          </span>
                        </TapButton>
                      )}
                      {ws.runtimeTarget === 'local' && rec.state === 'validated' && (
                        <>
                          <TapButton
                            type="button"
                            size="small"
                            onClick={() =>
                              ws.transitionCapability(
                                rec.spec.id,
                                'task_local',
                                'Scoped to current mission',
                              )
                            }
                          >
                            <span>Use in this mission</span>
                          </TapButton>
                          <TapButton
                            type="button"
                            size="small"
                            variant="primary"
                            onClick={() =>
                              ws.transitionCapability(
                                rec.spec.id,
                                'reusable',
                                'Saved as reusable tool',
                              )
                            }
                          >
                            <span>Save for all missions</span>
                          </TapButton>
                        </>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </RevealSection>

      <RevealSection index={3}>
        <section className={styles.band} aria-labelledby="host-inventory-heading">
          <div className={styles.sectionHeader}>
            <div>
              <h2 id="host-inventory-heading" className={styles.sectionTitle}>
                Available tools & skills
              </h2>
              <p className={styles.sectionDesc}>
                Everything currently ready for AP-Chat to use, pulled straight from your active tools,
                plugins, and skills.
              </p>
            </div>
            <div className={`${styles.searchWrap} w-full sm:w-64`}>
              <Search size={14} className={styles.searchIcon} aria-hidden="true" />
              <input
                type="search"
                aria-label="Filter tools and skills"
                className={`${styles.field} ${styles.searchInput}`}
                placeholder="Filter tools & skills…"
                value={inventorySearch}
                onChange={(e) => setInventorySearch(e.target.value)}
              />
            </div>
          </div>

          <div className={styles.splitHalf}>
            <div className={styles.surfaceMuted}>
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-xs font-semibold text-[var(--color-text-1)]">
                  <Wrench size={13} aria-hidden="true" />
                  <span>Tools ({filteredInventory.tools.length})</span>
                </span>
              </div>
              <div className="mt-3 flex flex-wrap gap-1.5">
                {filteredInventory.tools.slice(0, 40).map((tool) => (
                  <code key={tool} className={`${styles.insetPanel} py-1 px-2 ${styles.mono}`}>
                    {tool}
                  </code>
                ))}
              </div>
            </div>

            <div className={styles.surfaceMuted}>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--color-text-1)]">
                  Skills ({filteredInventory.skills.length}) · Active plugins (
                  {filteredInventory.apx.length})
                </span>
              </div>
              {filteredInventory.skills.length === 0 && filteredInventory.apx.length === 0 ? (
                <p className="mt-3 text-xs text-[var(--color-text-3)]">
                  No skills or active plugins match your filter.
                </p>
              ) : (
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {filteredInventory.skills.map((skill) => (
                    <code
                      key={`skill:${skill}`}
                      className={`${styles.insetPanel} py-1 px-2 ${styles.mono}`}
                    >
                      skill:{skill}
                    </code>
                  ))}
                  {filteredInventory.apx.map((plugin) => (
                    <code
                      key={`apx:${plugin}`}
                      className={`${styles.insetPanel} py-1 px-2 ${styles.mono}`}
                    >
                      plugin:{plugin}
                    </code>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>
      </RevealSection>
    </div>
  );
}
