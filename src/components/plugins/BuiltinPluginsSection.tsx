/**
 * Built-in plugin packages inside the existing Plugins section.
 *
 * Every immediate directory under `src/builtins/plugins/` is a first-class
 * package. Its folder name is the displayed name. Skills, scripts, references,
 * assets, tools and integrations stay inside that package and are managed
 * through the parent package's lifecycle.
 */

import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Braces,
  CheckCircle2,
  ChevronRight,
  FileCode2,
  FileText,
  Image as ImageIcon,
  Package,
  Plug,
  Power,
  PowerOff,
  Puzzle,
  ShieldCheck,
  Terminal,
  Workflow,
  Wrench,
} from 'lucide-react';
import { BUILTIN_CATALOG_SNAPSHOT } from '../../builtins/assets';
import { BUILTIN_CATALOG_DIAGNOSTICS, BUILTIN_PACKAGES } from '../../builtins/catalog-bridge';
import {
  describeBuiltinSkillAvailability,
  isBuiltinPackageEffectivelyEnabled,
  isBuiltinSkillChildOverlayEnabled,
} from '../../builtins/enablement';
import type {
  BuiltinDiagnostic,
  BuiltinPluginPackage,
  BuiltinPluginSkillContribution,
  BuiltinSkillDescriptor,
} from '../../builtins/types';
import { useBuiltinPluginState } from '../../hooks/use-builtin-plugins';
import {
  setBuiltinPackageEnabled,
  setBuiltinSkillEnabled,
} from '../../lib/builtin-plugin-state';
import styles from './BuiltinPluginsSection.module.css';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function diagnosticsForPackage(pkg: BuiltinPluginPackage): BuiltinDiagnostic[] {
  return BUILTIN_CATALOG_DIAGNOSTICS.filter(
    (entry) =>
      entry.packageId === pkg.id
      || entry.subject === pkg.id
      || (entry.path !== undefined && (entry.path === pkg.root || entry.path.startsWith(`${pkg.root}/`))),
  );
}

function packageChipCounts(pkg: BuiltinPluginPackage): string[] {
  const c = pkg.owned;
  const chips: string[] = [];
  if (c.skills.length) chips.push(`${c.skills.length} skill${c.skills.length === 1 ? '' : 's'}`);
  if (c.tools.length) chips.push(`${c.tools.length} tool${c.tools.length === 1 ? '' : 's'}`);
  if (c.commands.length) chips.push(`${c.commands.length} command${c.commands.length === 1 ? '' : 's'}`);
  if (c.workflows.length) chips.push(`${c.workflows.length} workflow${c.workflows.length === 1 ? '' : 's'}`);
  if (c.scripts.length) chips.push(`${c.scripts.length} script${c.scripts.length === 1 ? '' : 's'}`);
  if (c.references.length) chips.push(`${c.references.length} reference${c.references.length === 1 ? '' : 's'}`);
  if (c.assets.length) chips.push(`${c.assets.length} asset${c.assets.length === 1 ? '' : 's'}`);
  if (c.integrations.length) chips.push(`${c.integrations.length} integration${c.integrations.length === 1 ? '' : 's'}`);
  return chips;
}

function statusLabel(pkg: BuiltinPluginPackage, enabled: boolean): { label: string; tone: 'ok' | 'off' | 'warn' } {
  if (!enabled) return { label: 'Disabled', tone: 'off' };
  if (pkg.validationStatus === 'degraded') return { label: 'Enabled · warnings', tone: 'warn' };
  if (pkg.validationStatus === 'invalid') return { label: 'Validation errors', tone: 'warn' };
  return { label: 'Enabled', tone: 'ok' };
}

interface ResourceRow {
  id: string;
  relativePath: string;
  bytes: number;
  source: 'package' | 'skill';
  skillName?: string;
  executable?: boolean;
}

function skillFileRows(
  pkg: BuiltinPluginPackage,
  match: (skill: BuiltinPluginSkillContribution, path: string) => boolean,
): ResourceRow[] {
  const rows: ResourceRow[] = [];
  for (const skill of pkg.owned.skills) {
    for (const file of skill.files) {
      if (!match(skill, file.path)) continue;
      rows.push({
        id: `${skill.id}:${file.path}`,
        relativePath: `${skill.packageRelativePath}/${file.path}`,
        bytes: file.bytes,
        source: 'skill',
        skillName: skill.name,
        executable: Boolean(file.isExecutable),
      });
    }
  }
  return rows.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

function packageRows(pkg: BuiltinPluginPackage, files: readonly { packageRelativePath: string; bytes: number; isExecutable: boolean }[]): ResourceRow[] {
  return files.map((file) => ({
    id: `${pkg.id}:${file.packageRelativePath}`,
    relativePath: file.packageRelativePath,
    bytes: file.bytes,
    source: 'package' as const,
    executable: file.isExecutable,
  }));
}

function mergeRows(rows: ResourceRow[]): ResourceRow[] {
  const seen = new Set<string>();
  const result: ResourceRow[] = [];
  for (const row of rows) {
    if (seen.has(row.relativePath)) continue;
    seen.add(row.relativePath);
    result.push(row);
  }
  return result.sort((a, b) => Number(a.source === 'skill') - Number(b.source === 'skill') || a.relativePath.localeCompare(b.relativePath));
}

function ResourceList({ rows, empty }: { rows: ResourceRow[]; empty: string }): JSX.Element {
  if (rows.length === 0) return <p className={styles.muted}>{empty}</p>;
  return (
    <ul className={styles.resourceList}>
      {rows.map((row) => (
        <li key={row.id} className={styles.resourceRow}>
          <code className={styles.resourcePath}>{row.relativePath}</code>
          <span className={styles.resourceMeta}>
            {row.source === 'skill' && row.skillName ? <span className={styles.tag}>{row.skillName}</span> : null}
            {row.executable ? <span className={styles.tag}>executable</span> : null}
            <span className={styles.tabular}>{formatBytes(row.bytes)}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

function SkillDetailRow({
  pkg,
  skill,
  packageEnabled,
  childEnabled,
  effectiveEnabled,
  reason,
}: {
  pkg: BuiltinPluginPackage;
  skill: BuiltinPluginSkillContribution;
  packageEnabled: boolean;
  childEnabled: boolean;
  effectiveEnabled: boolean;
  reason?: string;
}): JSX.Element {
  const scriptCount = skill.scripts.length || skill.files.filter((file) => file.kind === 'script' || file.isExecutable).length;
  const referenceCount = skill.files.filter((file) => file.kind === 'reference' || file.kind === 'document').length;
  const assetCount = skill.files.filter((file) => file.kind === 'image' || file.kind === 'asset' || file.kind === 'template').length;
  return (
    <li className={styles.skillRow} data-disabled={!effectiveEnabled}>
      <div className={styles.skillMain}>
        <div className={styles.skillHead}>
          <strong className={styles.skillName}>{skill.name}</strong>
          <code className={styles.skillPath}>{skill.packageRelativePath}</code>
        </div>
        <p className={styles.skillDesc}>{skill.description}</p>
        <div className={styles.skillMeta}>
          {scriptCount > 0 && <span className={styles.tag}>{scriptCount} script{scriptCount === 1 ? '' : 's'}</span>}
          {referenceCount > 0 && <span className={styles.tag}>{referenceCount} reference{referenceCount === 1 ? '' : 's'}</span>}
          {assetCount > 0 && <span className={styles.tag}>{assetCount} asset{assetCount === 1 ? '' : 's'}</span>}
          {skill.state === 'degraded' && <span className={styles.tagWarn}>Compatibility warning</span>}
          {!effectiveEnabled && reason && <span className={styles.tagMuted}>{reason}</span>}
        </div>
      </div>
      <div className={styles.skillActions}>
        <span className={styles.effectiveLabel} data-on={effectiveEnabled}>
          {effectiveEnabled ? 'Available' : 'Inactive'}
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={childEnabled}
          aria-label={childEnabled ? `Disable ${skill.name}` : `Enable ${skill.name}`}
          className={styles.switch}
          data-on={childEnabled}
          onClick={() => setBuiltinSkillEnabled(pkg.id, skill.id, !childEnabled)}
        >
          <span className={styles.switchThumb} aria-hidden="true" />
        </button>
      </div>
    </li>
  );
}

function Section({
  id,
  title,
  icon,
  count,
  children,
}: {
  id: string;
  title: string;
  icon: React.ReactNode;
  count?: number;
  children: React.ReactNode;
}): JSX.Element {
  return (
    <section className={styles.detailSection} aria-labelledby={`${id}-heading`}>
      <div className={styles.detailSectionHead}>
        <h4 id={`${id}-heading`}>
          {icon}
          {title}
        </h4>
        {count !== undefined && <span className={styles.countBadge}>{count}</span>}
      </div>
      {children}
    </section>
  );
}

function BuiltinPackageDetail({
  pkg,
  onBack,
  state,
}: {
  pkg: BuiltinPluginPackage;
  onBack: () => void;
  state: ReturnType<typeof useBuiltinPluginState>;
}): JSX.Element {
  const packageEnabled = isBuiltinPackageEffectivelyEnabled(pkg, state);
  const status = statusLabel(pkg, packageEnabled);
  const diagnostics = useMemo(() => diagnosticsForPackage(pkg), [pkg]);
  const snapshotSkills = useMemo(() => {
    const byId = new Map<string, BuiltinSkillDescriptor>();
    for (const descriptor of BUILTIN_CATALOG_SNAPSHOT.skills) byId.set(descriptor.id, descriptor);
    return byId;
  }, []);

  const scripts = useMemo(
    () => mergeRows([
      ...packageRows(pkg, pkg.owned.scripts),
      ...skillFileRows(pkg, (skill, path) => {
        const file = skill.files.find((entry) => entry.path === path);
        return Boolean(file && (file.kind === 'script' || file.isExecutable || /^scripts\//i.test(path)));
      }),
    ]),
    [pkg],
  );
  const references = useMemo(
    () => mergeRows([
      ...packageRows(pkg, pkg.owned.references),
      ...skillFileRows(pkg, (_skill, path) =>
        /^(references|docs|rules|policies)\//i.test(path) || /\.(md|mdx|markdown|txt|rst)$/i.test(path),
      ),
    ]),
    [pkg],
  );
  const assets = useMemo(
    () => mergeRows([
      ...packageRows(pkg, pkg.owned.assets),
      ...skillFileRows(pkg, (_skill, path) =>
        /^(assets|templates|examples)\//i.test(path) || /\.(png|jpe?g|gif|webp|svg|ico|pdf|zip)$/i.test(path),
      ),
    ]),
    [pkg],
  );
  const commandsAndWorkflows = useMemo(
    () => [
      ...pkg.owned.commands.map((entry) => ({ ...entry, role: 'Command' as const })),
      ...pkg.owned.workflows.map((entry) => ({ ...entry, role: 'Workflow' as const })),
    ],
    [pkg],
  );

  return (
    <div className={styles.panel} data-testid="builtin-package-detail">
      <div className={styles.detailTop}>
        <button type="button" className={styles.backBtn} onClick={onBack}>
          <ArrowLeft size={15} aria-hidden="true" />
          All built-in plugins
        </button>
        <div className={styles.detailActions}>
          <button
            type="button"
            className={styles.powerBtn}
            data-enabled={packageEnabled}
            onClick={() => setBuiltinPackageEnabled(pkg.id, !packageEnabled)}
            aria-pressed={packageEnabled}
          >
            {packageEnabled ? <Power size={14} aria-hidden="true" /> : <PowerOff size={14} aria-hidden="true" />}
            {packageEnabled ? 'Disable package' : 'Enable package'}
          </button>
        </div>
      </div>

      <header className={styles.detailHeader}>
        <span className={styles.packageMark} aria-hidden="true">
          <Package size={20} />
        </span>
        <div className={styles.detailTitle}>
          <h3>{pkg.displayName}</h3>
          <div className={styles.detailMeta}>
            <code>{pkg.packageRelativeRoot}</code>
            <span>{pkg.version}</span>
            {pkg.author && <span>{pkg.author.name}</span>}
            {pkg.license && <span>{pkg.license}</span>}
          </div>
        </div>
        <span className={styles.stateChip} data-tone={status.tone}>
          {status.tone === 'ok' ? <CheckCircle2 size={13} aria-hidden="true" /> : status.tone === 'warn' ? <AlertTriangle size={13} aria-hidden="true" /> : <PowerOff size={13} aria-hidden="true" />}
          {status.label}
        </span>
      </header>

      {pkg.description && <p className={styles.detailDescription}>{pkg.description}</p>}

      <div className={styles.detailGrid}>
        <Section id="overview" title="Overview" icon={<ShieldCheck size={14} aria-hidden="true" />}>
          <dl className={styles.statGrid}>
            <div><dt>Owned skills</dt><dd className={styles.tabular}>{pkg.skillCount}</dd></div>
            <div><dt>Package resources</dt><dd className={styles.tabular}>{pkg.owned.resources.length}</dd></div>
            <div><dt>Validation</dt><dd>{pkg.validationStatus}</dd></div>
            <div><dt>Root</dt><dd className={styles.rootPath}>{pkg.root}</dd></div>
          </dl>
          <p className={styles.packageNote}>
            Everything in this package belongs to <strong>{pkg.displayName}</strong>. Disabling the package withdraws every skill, tool, command, workflow and integration it owns; child toggles take effect while the package is enabled.
          </p>
        </Section>

        <Section id="skills" title="Skills" icon={<Puzzle size={14} aria-hidden="true" />} count={pkg.owned.skills.length}>
          {pkg.owned.skills.length === 0 ? (
            <p className={styles.muted}>This package owns no installed skills.</p>
          ) : (
            <ul className={styles.skillList}>
              {pkg.owned.skills.map((skill) => {
                const descriptor = snapshotSkills.get(skill.id);
                const availability = describeBuiltinSkillAvailability(
                  descriptor ?? {
                    id: skill.id,
                    enabled: skill.enabled,
                    state: skill.state,
                    ownership: 'plugin',
                    ownerPluginId: pkg.id,
                  },
                  BUILTIN_CATALOG_SNAPSHOT,
                  state,
                );
                return (
                  <SkillDetailRow
                    key={skill.id}
                    pkg={pkg}
                    skill={skill}
                    packageEnabled={packageEnabled}
                    childEnabled={skill.enabled && isBuiltinSkillChildOverlayEnabled(skill.id, state)}
                    effectiveEnabled={availability.effectiveEnabled}
                    reason={availability.reason}
                  />
                );
              })}
            </ul>
          )}
        </Section>

        {pkg.owned.tools.length > 0 && (
          <Section id="tools" title="Tools" icon={<Wrench size={14} aria-hidden="true" />} count={pkg.owned.tools.length}>
            <ResourceList rows={packageRows(pkg, pkg.owned.tools)} empty="No package-owned tools." />
          </Section>
        )}

        {commandsAndWorkflows.length > 0 && (
          <Section id="workflows" title="Commands and workflows" icon={<Workflow size={14} aria-hidden="true" />} count={commandsAndWorkflows.length}>
            <ul className={styles.resourceList}>
              {commandsAndWorkflows.map((entry) => (
                <li key={entry.id} className={styles.resourceRow}>
                  <code className={styles.resourcePath}>{entry.packageRelativePath}</code>
                  <span className={styles.resourceMeta}>
                    <span className={styles.tag}>{entry.role}</span>
                    <span className={styles.tabular}>{formatBytes(entry.bytes)}</span>
                  </span>
                </li>
              ))}
            </ul>
          </Section>
        )}

        <Section id="scripts" title="Scripts" icon={<Terminal size={14} aria-hidden="true" />} count={scripts.length}>
          <ResourceList rows={scripts} empty="No scripts in this package." />
        </Section>

        <Section id="references" title="References and documentation" icon={<FileText size={14} aria-hidden="true" />} count={references.length}>
          <ResourceList rows={references} empty="No references or documentation in this package." />
        </Section>

        <Section id="assets" title="Assets and resources" icon={<ImageIcon size={14} aria-hidden="true" />} count={assets.length}>
          <ResourceList rows={assets} empty="No assets in this package." />
        </Section>

        {pkg.owned.integrations.length > 0 && (
          <Section id="integrations" title="Integrations" icon={<Plug size={14} aria-hidden="true" />} count={pkg.owned.integrations.length}>
            <ul className={styles.resourceList}>
              {pkg.owned.integrations.map((integration) => (
                <li key={integration.id} className={styles.resourceRow}>
                  <code className={styles.resourcePath}>{integration.packageRelativePath}</code>
                  <span className={styles.resourceMeta}>
                    <span className={styles.tag}>{integration.kind === 'workspace-plugin' ? 'WorkspacePlugin' : 'APX manifest'}</span>
                    <span className={styles.tagMuted}>{integration.exists ? 'Present' : 'Missing'}</span>
                  </span>
                </li>
              ))}
            </ul>
          </Section>
        )}

        {pkg.owned.requirements.length > 0 && (
          <Section id="dependencies" title="Dependencies and requirements" icon={<Braces size={14} aria-hidden="true" />} count={pkg.owned.requirements.length}>
            <ul className={styles.reqList}>
              {pkg.owned.requirements.map((requirement) => (
                <li key={requirement}><code>{requirement}</code></li>
              ))}
            </ul>
            <p className={styles.muted}>Requirements are informational. AP-Chat never installs dependencies or grants permissions from package metadata.</p>
          </Section>
        )}

        <Section id="diagnostics" title="Diagnostics" icon={<AlertTriangle size={14} aria-hidden="true" />} count={diagnostics.length}>
          {diagnostics.length === 0 ? (
            <p className={styles.muted}>No validation warnings or errors for this package.</p>
          ) : (
            <ul className={styles.diagnosticList}>
              {diagnostics.map((diagnostic, index) => (
                <li key={`${diagnostic.code}:${diagnostic.subject}:${index}`} data-severity={diagnostic.severity}>
                  <span className={styles.tag} data-severity={diagnostic.severity}>{diagnostic.severity}</span>
                  <span>{diagnostic.message}</span>
                </li>
              ))}
            </ul>
          )}
        </Section>
      </div>
    </div>
  );
}

export function BuiltinPluginsSection(): JSX.Element | null {
  const state = useBuiltinPluginState();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const packages = BUILTIN_PACKAGES;
  const selected = selectedId ? packages.find((pkg) => pkg.id === selectedId) ?? null : null;

  if (packages.length === 0) return null;

  if (selected) {
    return (
      <BuiltinPackageDetail
        pkg={selected}
        state={state}
        onBack={() => setSelectedId(null)}
      />
    );
  }

  return (
    <section className={styles.panel} aria-label="Built-in plugin packages" data-testid="builtin-packages-section">
      <div className={styles.sectionHead}>
        <div>
          <h2>
            <Package size={17} aria-hidden="true" />
            Built-in plugins
          </h2>
          <p>
            Complete first-party packages discovered from <code>src/builtins/plugins/</code>. A package owns its skills and resources; open one to manage it.
          </p>
        </div>
        <span className={styles.countBadge}>{packages.length}</span>
      </div>

      <div className={styles.grid}>
        {packages.map((pkg) => {
          const enabled = isBuiltinPackageEffectivelyEnabled(pkg, state);
          const status = statusLabel(pkg, enabled);
          const chips = packageChipCounts(pkg);
          const warnings = pkg.diagnostics.errors + pkg.diagnostics.warnings;
          return (
            <article key={pkg.id} className={styles.card} data-disabled={!enabled}>
              <button
                type="button"
                className={styles.cardButton}
                onClick={() => setSelectedId(pkg.id)}
                aria-label={`Open ${pkg.displayName}`}
              >
                <span className={styles.cardTop}>
                  <span className={styles.packageMark} aria-hidden="true">
                    <FileCode2 size={18} />
                  </span>
                  <span className={styles.cardTitle}>
                    <strong>{pkg.displayName}</strong>
                    <code>{pkg.id}</code>
                  </span>
                  <ChevronRight size={16} className={styles.chevron} aria-hidden="true" />
                </span>
                <span className={styles.cardDesc}>
                  {pkg.description || 'First-party built-in plugin package.'}
                </span>
                <span className={styles.chips}>
                  <span className={styles.stateChip} data-tone={status.tone}>
                    {status.label}
                  </span>
                  {warnings > 0 && (
                    <span className={styles.tagWarn}>{warnings} diagnostic{warnings === 1 ? '' : 's'}</span>
                  )}
                  {chips.slice(0, 4).map((chip) => (
                    <span key={chip} className={styles.tag}>{chip}</span>
                  ))}
                  {chips.length > 4 && <span className={styles.tagMuted}>+{chips.length - 4} more</span>}
                </span>
                <span className={styles.cardMeta}>
                  {pkg.version && <span>v{pkg.version}</span>}
                  {pkg.author && <span>{pkg.author.name}</span>}
                  {pkg.license && <span>{pkg.license}</span>}
                </span>
              </button>
            </article>
          );
        })}
      </div>
    </section>
  );
}
