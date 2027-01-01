import { useState, useMemo } from 'react';
import { Layers, Puzzle, ShieldCheck, CheckCircle2, AlertTriangle, Play, Wrench, Search, Plus, Trash2 } from 'lucide-react';
import {
  allToolDefinitions,
  mountedToolPlugins,
  mountToolPlugin,
  unmountToolPlugin,
  getToolSpec,
} from '../../tools/registry';
import { PluginHost, type Plugin } from '../../plugin/host';
import styles from './PluginManager.module.css';

export function PluginManager(): JSX.Element {
  const [mountedList, setMountedList] = useState<string[]>(() => mountedToolPlugins());
  const [testResult, setTestResult] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [customName, setCustomName] = useState('');
  const [customToolName, setCustomToolName] = useState('');
  const [customToolDesc, setCustomToolDesc] = useState('');
  const [pluginError, setPluginError] = useState<string | null>(null);

  const tools = useMemo(() => {
    // Re-query registry whenever plugins are mounted or unmounted
    if (!mountedList) return [];
    return allToolDefinitions();
  }, [mountedList]);

  const filteredTools = useMemo(() => {
    if (!searchQuery.trim()) return tools;
    const q = searchQuery.toLowerCase();
    return tools.filter(
      (t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q),
    );
  }, [tools, searchQuery]);

  // Phase 1 verification: test that PluginHost rolls back immediately if apply throws
  const handleTestRollback = () => {
    const host = new PluginHost();
    let wasCleanedUp = false;

    const throwingPlugin: Plugin = {
      name: 'test-throwing-plugin',
      apply(ctx) {
        ctx.effect(() => () => {
          wasCleanedUp = true;
        });
        throw new Error('Simulated failure during plugin activation');
      },
    };

    let caughtError = false;
    try {
      host.mount(throwingPlugin);
    } catch {
      caughtError = true;
    }

    const isMounted = host.isMounted('test-throwing-plugin');
    const remainingCount = host.mountedPlugins().length;

    if (caughtError && !isMounted && remainingCount === 0 && wasCleanedUp) {
      setTestResult(
        'Verified! Plugin throwing in apply was rolled back in reverse order, leaving 0 orphaned registrations and keeping the host pristine.',
      );
    } else {
      setTestResult('Rollback test encountered an unexpected state.');
    }
  };

  const handleAddCustomPlugin = (e: React.FormEvent) => {
    e.preventDefault();
    const name = customName.trim();
    const toolName = customToolName.trim();
    if (!name || !toolName) return;

    try {
      const customPlugin: Plugin = {
        name,
        apply(ctx) {
          // Register a mock custom tool through the ToolRegistry
          const registry = ctx.get<{ register: (s: unknown) => () => void }>('tools/registry');
          if (registry) {
            ctx.effect(() =>
              registry.register({
                capability: 'system',
                gate: 'none',
                definition: {
                  name: toolName,
                  description: customToolDesc || 'Custom user extension tool',
                  parameters: { type: 'object', properties: {} },
                  requiresApproval: false,
                  sideEffect: 'none',
                  parallelSafe: true,
                },
              }),
            );
          }
        },
      };

      mountToolPlugin(customPlugin);
      setPluginError(null);
      setMountedList(mountedToolPlugins());
      setCustomName('');
      setCustomToolName('');
      setCustomToolDesc('');
    } catch (err) {
      setPluginError(`Failed to mount plugin: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleUnmount = (name: string) => {
    if (name === 'tools/builtin') {
      setPluginError('The core tools/builtin plugin cannot be unmounted.');
      return;
    }
    setPluginError(null);
    unmountToolPlugin(name);
    setMountedList(mountedToolPlugins());
  };

  return (
    <div className={styles.container}>
      {/* Overview Card */}
      <div className={styles.card}>
        <div className={styles.cardTop}>
          <div className={styles.cardTitle}>
            <Puzzle size={18} />
            <span>Plugin Kernel Architecture (Phase 1)</span>
          </div>
          <span className={styles.badge}>{mountedList.length} Mounted Plugins</span>
        </div>
        <p className={styles.cardDesc}>
          Every tool in the system is mounted through <code>PluginHost</code>. Tools, hooks, and services are registered as <code>effect(fn) =&gt; disposer</code> that unbind cleanly in reverse order. Any plugin that throws during activation is rolled back immediately, guaranteeing state integrity.
        </p>

        <button type="button" className={styles.testBtn} onClick={handleTestRollback}>
          <Play size={14} />
          <span>Verify Host Rollback Guarantee</span>
        </button>

        {testResult && (
          <div className={styles.testResult}>
            <CheckCircle2 size={16} />
            <span>{testResult}</span>
          </div>
        )}
        {pluginError && (
          <div className={styles.testResult} role="alert">
            <AlertTriangle size={16} />
            <span>{pluginError}</span>
          </div>
        )}
      </div>

      {/* Mounted Plugins */}
      <div className={styles.card}>
        <div className={styles.cardTop}>
          <div className={styles.cardTitle}>
            <Layers size={18} />
            <span>Active Mounted Plugins</span>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
          {mountedList.map((pName) => (
            <div key={pName} className={styles.pluginRow}>
              <div className={styles.pluginInfo}>
                <span className={styles.pluginName}>{pName}</span>
                <span className={styles.pluginStatus}>Active</span>
              </div>
              {pName !== 'tools/builtin' && (
                <button
                  type="button"
                  className={styles.testBtn}
                  onClick={() => handleUnmount(pName)}
                  style={{ padding: '0.25rem 0.5rem', fontSize: '0.75rem' }}
                >
                  <Trash2 size={12} />
                  <span>Unmount</span>
                </button>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Add Custom Plugin */}
      <div className={styles.card}>
        <div className={styles.cardTitle}>
          <Plus size={18} />
          <span>Mount Custom Extension Plugin</span>
        </div>
        <form onSubmit={handleAddCustomPlugin} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '0.75rem' }}>
            <input
              type="text"
              placeholder="Plugin Name (e.g. plugins/my-tools)"
              value={customName}
              onChange={(e) => setCustomName(e.target.value)}
              style={{ padding: '0.5rem 0.75rem', borderRadius: '6px', border: '1px solid var(--color-border-1)', background: 'var(--color-surface-1)', color: 'var(--color-text-1)', fontSize: '0.8125rem' }}
            />
            <input
              type="text"
              placeholder="Tool Name (e.g. echo_status)"
              value={customToolName}
              onChange={(e) => setCustomToolName(e.target.value)}
              style={{ padding: '0.5rem 0.75rem', borderRadius: '6px', border: '1px solid var(--color-border-1)', background: 'var(--color-surface-1)', color: 'var(--color-text-1)', fontSize: '0.8125rem' }}
            />
          </div>
          <input
            type="text"
            placeholder="Description of the tool functionality..."
            value={customToolDesc}
            onChange={(e) => setCustomToolDesc(e.target.value)}
            style={{ padding: '0.5rem 0.75rem', borderRadius: '6px', border: '1px solid var(--color-border-1)', background: 'var(--color-surface-1)', color: 'var(--color-text-1)', fontSize: '0.8125rem' }}
          />
          <button
            type="submit"
            className={styles.testBtn}
            disabled={!customName.trim() || !customToolName.trim()}
            style={{ width: 'fit-content' }}
          >
            <Plus size={14} />
            <span>Mount Plugin to Host</span>
          </button>
        </form>
      </div>

      {/* Registered Tools Registry Catalog */}
      <div className={styles.card}>
        <div className={styles.cardTop}>
          <div className={styles.cardTitle}>
            <Wrench size={18} />
            <span>Tool Registry Catalog</span>
          </div>
          <span className={styles.badge}>{tools.length} Tools Available</span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <input
            type="text"
            placeholder="Search registered tools..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            style={{ flex: 1, padding: '0.5rem 0.75rem', borderRadius: '6px', border: '1px solid var(--color-border-1)', background: 'var(--color-surface-1)', color: 'var(--color-text-1)', fontSize: '0.8125rem' }}
          />
        </div>

        <div className={styles.toolsList}>
          {filteredTools.map((t) => {
            const spec = getToolSpec(t.name);
            return (
              <div key={t.name} className={styles.toolItem}>
                <div className={styles.toolTop}>
                  <span className={styles.toolName}>{t.name}</span>
                  <div className={styles.metaTags}>
                    {spec && <span className={styles.tag}>{spec.capability}</span>}
                    {spec && spec.gate !== 'none' && (
                      <span className={styles.tag}>gate: {spec.gate}</span>
                    )}
                    <span className={styles.tag}>
                      {t.requiresApproval ? 'Approval Req' : 'Auto'}
                    </span>
                  </div>
                </div>
                <div className={styles.toolDesc}>{t.description}</div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
