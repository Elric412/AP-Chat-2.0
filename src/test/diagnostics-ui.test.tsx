// @vitest-environment jsdom
import { Suspense } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { IncidentRecord, RunSummary } from '../diagnostics/types';
import { lazyWithRetry } from '../lib/lazy-with-retry';
import { clearErrorLog, recordError, resetErrorLogForTests } from '../lib/error-log';

const mockOverview = {
  serverAvailable: true,
  sources: ['browser', 'server'] as const,
  metrics: {
    countsByLevel: { trace: 0, debug: 4, info: 6, warn: 2, error: 3, fatal: 0 },
    countsByCategory: { validation: 2, network: 1 },
    openIncidents: 1,
    stalledRuns: 1,
    providerReliability: [
      { provider: 'openai', model: 'gpt-5.2', requests: 10, failures: 1, successRate: 0.9, avgDurationMs: 420 },
    ],
    toolFailureRate: 0.25,
    toolStats: [{ toolName: 'run_shell', attempts: 4, failures: 1, failureRate: 0.25, avgDurationMs: 85 }],
    recoveryAttempts: 2,
    recoverySuccesses: 1,
    recoverySuccessRate: 0.5,
    trendBuckets: [
      { bucketStart: 1_000, errors: 1, total: 5 },
      { bucketStart: 2_000, errors: 2, total: 8 },
    ],
  },
};

const mockIncident: IncidentRecord = {
  fingerprint: 'fp_ui_1',
  category: 'validation',
  level: 'error',
  severityScore: 76,
  title: 'tool-pipeline.tool.validated: Missing required command',
  component: 'tool-pipeline',
  operation: 'tool.validated',
  firstSeenAt: 1_000,
  lastSeenAt: 2_000,
  occurrenceCount: 3,
  affectedRuns: ['run_linked_kernel'],
  affectedTraces: ['trace_ui_1'],
  affectedComponents: ['tool-pipeline'],
  status: 'open',
  sampleMessage: 'Missing required argument "command" with Bearer sk-live-secret123456',
  sampleStack: 'Error: Missing required argument\n    at validateTool (tool.ts:42:9)',
  linkedRecoveryAttempts: [{ at: 1_900, strategy: 'slot_fill', outcome: 'recovered', reason: 'filled missing slot' }],
  rootCauseTiers: [
    {
      tier: 'confirmed',
      summary: 'Deterministic schema validator rejected run_shell call.',
      evidenceIds: ['rec_err_1'],
      category: 'validation',
      confidence: 1,
    },
    {
      tier: 'hypothesis',
      summary: 'Model omitted required field under tight context.',
      evidenceIds: ['rec_err_1'],
      category: 'validation',
      confidence: 0.5,
    },
  ],
  source: 'browser',
  verifiedRecovery: true,
};

const mockRuns: RunSummary[] = [
  {
    runId: 'run_linked_kernel',
    traceId: 'trace_ui_1',
    kernelRunId: 'kernel_xyz_99',
    source: 'server',
    provider: 'openai',
    model: 'gpt-5.2',
    startedAt: 1_000,
    lastEventAt: 2_500,
    recordCount: 4,
    errorCount: 1,
    stalled: false,
    status: 'error',
  },
  {
    runId: 'run_no_kernel',
    traceId: 'trace_ui_2',
    kernelRunId: null,
    source: 'browser',
    provider: 'anthropic',
    model: 'claude-3-7',
    startedAt: 500,
    lastEventAt: 900,
    recordCount: 2,
    errorCount: 0,
    stalled: false,
    status: 'ok',
  },
];

const mocks = vi.hoisted(() => ({
  getUnifiedOverview: vi.fn(),
  queryUnifiedRecords: vi.fn(),
  listUnifiedRuns: vi.fn(),
  getUnifiedRunDetail: vi.fn(),
  queryUnifiedIncidents: vi.fn(),
  getUnifiedIncidentDetail: vi.fn(),
  updateUnifiedIncident: vi.fn(),
  getUnifiedTraceDetail: vi.fn(),
  assistUnifiedIncident: vi.fn(),
  exportUnifiedDiagnostics: vi.fn(),
  clearUnifiedDiagnostics: vi.fn(),
  subscribeLiveDiagnostics: vi.fn(),
}));

vi.mock('../diagnostics/client', () => mocks);

import { SettingsPage } from '../pages/SettingsPage';
import { DiagnosticsTab } from '../pages/settings/DiagnosticsTab';

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

let writeTextMock: ReturnType<typeof vi.fn>;

beforeAll(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = MockResizeObserver;
});

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  resetErrorLogForTests();

  writeTextMock = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: writeTextMock },
    configurable: true,
    writable: true,
  });

  mocks.getUnifiedOverview.mockResolvedValue(mockOverview);
  mocks.queryUnifiedRecords.mockResolvedValue({
    items: [
      {
        id: 'rec_err_1',
        seq: 1,
        timestamp: 2_000,
        level: 'error',
        category: 'validation',
        event: 'tool.stage.validated',
        message: 'Validation failed on command field',
        traceId: 'trace_ui_1',
        spanId: 'span_tool',
        runId: 'run_linked_kernel',
        source: 'server',
        component: 'tool-pipeline',
        operation: 'tool.validated',
        toolName: 'run_shell',
        toolStage: 'validated',
        fingerprint: 'fp_ui_1',
        metadata: { detail: 'safe metadata' },
      },
    ],
    nextCursor: null,
    serverAvailable: true,
  });
  mocks.listUnifiedRuns.mockResolvedValue({ items: mockRuns, nextCursor: null, serverAvailable: true });
  mocks.getUnifiedRunDetail.mockImplementation(async (runId: string) => {
    const summary = mockRuns.find((r) => r.runId === runId) ?? null;
    return {
      runId,
      summary,
      records: [
        {
          id: 'rec_run_1',
          seq: 1,
          timestamp: 1_200,
          level: 'info',
          category: 'runtime',
          event: 'run.started',
          message: `Run ${runId} started`,
          traceId: summary?.traceId ?? 'trace_ui_1',
          runId,
          source: summary?.source ?? 'browser',
          component: 'agent-runner',
          operation: 'run.start',
        },
      ],
      spans: [],
    };
  });
  mocks.queryUnifiedIncidents.mockResolvedValue({
    items: [mockIncident],
    nextCursor: null,
    serverAvailable: true,
  });
  mocks.getUnifiedIncidentDetail.mockResolvedValue({
    incident: mockIncident,
    records: [],
    spans: [],
  });
  mocks.updateUnifiedIncident.mockResolvedValue({ ...mockIncident, status: 'acknowledged' });
  mocks.getUnifiedTraceDetail.mockResolvedValue({
    traceId: 'trace_ui_1',
    records: [
      {
        id: 'rec_trace_err',
        seq: 2,
        timestamp: 1_300,
        level: 'error',
        category: 'tool',
        event: 'tool.failed',
        message: 'run_shell exited with code 1',
        traceId: 'trace_ui_1',
        spanId: 'span_tool',
        runId: 'run_linked_kernel',
        source: 'server',
        component: 'tool-runner',
        operation: 'tool.execute',
        error: { name: 'ToolError', message: 'exit code 1', stack: 'ToolError: exit code 1\n  at run()' },
      },
    ],
    spans: [
      {
        spanId: 'span_root',
        parentSpanId: null,
        traceId: 'trace_ui_1',
        runId: 'run_linked_kernel',
        source: 'server',
        kind: 'run',
        name: 'agent.run',
        startTime: 1_000,
        endTime: 2_500,
        durationMs: 1_500,
        status: 'error',
      },
      {
        spanId: 'span_tool',
        parentSpanId: 'span_root',
        traceId: 'trace_ui_1',
        runId: 'run_linked_kernel',
        source: 'server',
        kind: 'tool',
        name: 'tool.run_shell',
        startTime: 1_200,
        endTime: 1_400,
        durationMs: 200,
        status: 'error',
      },
    ],
  });
  mocks.assistUnifiedIncident.mockResolvedValue({
    fingerprint: 'fp_ui_1',
    confirmedObservations: ['Deterministic schema validator rejected run_shell call.'],
    stronglySupportedCauses: ['Pattern recurred 3 times.'],
    plausibleHypotheses: ['Model omitted required field.'],
    suggestedActions: ['Check run_shell parameter schema.'],
    usedModel: false,
  });
  mocks.exportUnifiedDiagnostics.mockResolvedValue({ schemaVersion: 1, records: [] });
  mocks.clearUnifiedDiagnostics.mockResolvedValue({
    localCleared: true,
    errorLogCleared: true,
    serverCleared: true,
    serverAvailable: true,
  });
  mocks.subscribeLiveDiagnostics.mockImplementation(() => () => {});
});

afterEach(() => {
  localStorage.clear();
  resetErrorLogForTests();
});

describe('Diagnostics Center UI & Settings routing', () => {
  it('integrates Browser Error Log into Diagnostics without a duplicate Error log sidebar tab and routes /settings/error-log', async () => {
    render(
      <MemoryRouter initialEntries={['/settings/diagnostics']}>
        <Routes>
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/settings/:tab" element={<SettingsPage />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('Diagnostics & Observability')).toBeDefined();
      expect(screen.getByText('Browser + Server')).toBeDefined();
    });

    // No separate "Error log" tab in the settings sidebar.
    expect(document.getElementById('settings-tab-error-log')).toBeNull();
    expect(screen.getByRole('tab', { name: /^Diagnostics/i })).toBeDefined();

    // Clicking the Browser Error Log overview card opens the integrated Browser Error Log inside Errors.
    fireEvent.click(screen.getByRole('button', { name: /Browser Error Log/i }));
    await waitFor(() => {
      expect(screen.getByText(/Nothing has failed/i)).toBeDefined();
    });
  });

  it('routes legacy /settings/error-log straight to the integrated Browser Error Log view', async () => {
    recordError({ source: 'api', error: new Error('Rate limited sk-live-secret999999') });

    render(
      <MemoryRouter initialEntries={['/settings/error-log']}>
        <Routes>
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/settings/:tab" element={<SettingsPage />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('Diagnostics & Observability')).toBeDefined();
      expect(screen.getByText(/Rate limited sk-\*\*\*/)).toBeDefined();
    });

    // Copy single browser error entry
    fireEvent.click(screen.getByRole('button', { name: /Copy error: Rate limited/i }));
    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledTimes(1);
    });
    const copiedEntry = writeTextMock.mock.calls[0][0] as string;
    expect(copiedEntry).toContain('Rate limited');
    expect(copiedEntry).not.toContain('secret999999');
  });

  it('renders Overview, Logs, Runs, Errors (Browser Error Log + Incidents), and Traces waterfall with copy actions', async () => {
    recordError({ source: 'render', severity: 'fatal', error: new Error('Widget render crash') });
    render(<DiagnosticsTab />);

    // Overview + Top-level Copy Report
    await waitFor(() => {
      expect(screen.getByText('Provider & Model Reliability')).toBeDefined();
      expect(screen.getByText('gpt-5.2')).toBeDefined();
      expect(screen.getByText('run_shell')).toBeDefined();
    });
    fireEvent.click(screen.getByRole('button', { name: /Copy Report/i }));
    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalled();
    });
    expect(writeTextMock.mock.calls.at(-1)?.[0]).toContain('Widget render crash');

    // Logs sub-view + Copy entry & Copy visible
    fireEvent.click(screen.getByRole('button', { name: 'Logs' }));
    await waitFor(() => {
      expect(screen.getByText('Validation failed on command field')).toBeDefined();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await waitFor(() => {
      expect(writeTextMock.mock.calls.at(-1)?.[0]).toContain('Validation failed on command field');
    });
    fireEvent.click(screen.getByRole('button', { name: /Copy visible/i }));
    await waitFor(() => {
      expect(writeTextMock.mock.calls.at(-1)?.[0]).toContain('"records"');
    });
    fireEvent.click(screen.getByRole('button', { name: /Validation failed on command field/i }));
    expect(screen.getByText(/"safe metadata"/)).toBeDefined();

    // Runs sub-view + Copy run
    fireEvent.click(screen.getByRole('button', { name: 'Runs' }));
    await waitFor(() => {
      expect(screen.getByText(/Execution Kernel \(kernel_xyz_99\)/)).toBeDefined();
    });
    fireEvent.click(screen.getByRole('button', { name: /Copy run/i }));
    await waitFor(() => {
      expect(writeTextMock.mock.calls.at(-1)?.[0]).toContain('run_linked_kernel');
    });
    fireEvent.click(screen.getByRole('button', { name: /run_no_kernel/i }));
    await waitFor(() => {
      expect(screen.queryByText(/Execution Kernel/)).toBeNull();
    });

    // Errors sub-view: unified Browser Error Log + Grouped Incidents + Copy incident & stack trace
    const subNav = screen.getByRole('navigation', { name: 'Diagnostics sections' });
    fireEvent.click(within(subNav).getByRole('button', { name: /Errors/i }));
    await waitFor(() => {
      expect(screen.getByText('Widget render crash')).toBeDefined();
      expect(screen.getByText('Tiered Root-Cause Evidence')).toBeDefined();
      expect(screen.getByText('Deterministic schema validator rejected run_shell call.')).toBeDefined();
    });

    fireEvent.click(screen.getByRole('button', { name: /Copy error & trace/i }));
    await waitFor(() => {
      const copiedStack = writeTextMock.mock.calls.at(-1)?.[0] as string;
      expect(copiedStack).toContain('validateTool');
      expect(copiedStack).not.toContain('secret123456');
    });

    fireEvent.click(screen.getByRole('button', { name: /Copy incident/i }));
    await waitFor(() => {
      const copiedIncident = writeTextMock.mock.calls.at(-1)?.[0] as string;
      expect(copiedIncident).toContain('fp_ui_1');
      expect(copiedIncident).not.toContain('secret123456');
    });

    fireEvent.click(screen.getByRole('button', { name: /Investigate/i }));
    await waitFor(() => {
      expect(screen.getByText('Diagnostic Assist')).toBeDefined();
      expect(screen.getByText('Confirmed observations')).toBeDefined();
      expect(screen.getByText('Plausible hypotheses (unverified)')).toBeDefined();
    });

    // Traces waterfall sub-view + Copy trace + Copy span + correlated error records
    fireEvent.click(screen.getByRole('button', { name: 'Traces' }));
    const traceInput = screen.getByLabelText('Trace ID');
    fireEvent.change(traceInput, { target: { value: 'trace_ui_1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Inspect Trace' }));
    await waitFor(() => {
      expect(screen.getByText('agent.run')).toBeDefined();
      expect(screen.getByText('tool.run_shell')).toBeDefined();
      expect(screen.getByText('run_shell exited with code 1')).toBeDefined();
    });

    fireEvent.click(screen.getByRole('button', { name: /Copy trace$/i }));
    await waitFor(() => {
      const copiedTrace = writeTextMock.mock.calls.at(-1)?.[0] as string;
      expect(copiedTrace).toContain('trace_ui_1');
      expect(copiedTrace).toContain('tool.run_shell');
      expect(copiedTrace).toContain('run_shell exited with code 1');
    });

    fireEvent.click(screen.getByRole('button', { name: /Copy span tool\.run_shell/i }));
    await waitFor(() => {
      expect(writeTextMock.mock.calls.at(-1)?.[0]).toContain('span_tool');
    });
  }, 15_000);

  it('recovers transient dynamic import fetch failures via lazyWithRetry backoff without crashing', async () => {
    let attempts = 0;
    const LazyWidget = lazyWithRetry(async () => {
      attempts += 1;
      if (attempts < 2) {
        throw new TypeError('Failed to fetch dynamically imported module: /src/pages/ChatPage.tsx');
      }
      return {
        default: function RecoveredWidget() {
          return <div>Recovered Lazy Module</div>;
        },
      };
    });

    render(
      <Suspense fallback={<div>Loading...</div>}>
        <LazyWidget />
      </Suspense>,
    );

    await waitFor(() => {
      expect(screen.getByText('Recovered Lazy Module')).toBeDefined();
    });
    expect(attempts).toBe(2);
  });

  it('requires inline confirmation before clearing all traces, errors, runs, and logs and resets UI state', async () => {
    const emptyOverview = {
      serverAvailable: true,
      sources: [],
      metrics: {
        countsByLevel: { trace: 0, debug: 0, info: 0, warn: 0, error: 0, fatal: 0 },
        countsByCategory: {},
        openIncidents: 0,
        stalledRuns: 0,
        providerReliability: [],
        toolFailureRate: 0,
        toolStats: [],
        recoveryAttempts: 0,
        recoverySuccesses: 0,
        recoverySuccessRate: 1,
        trendBuckets: [],
      },
    };
    mocks.clearUnifiedDiagnostics.mockImplementation(async () => {
      clearErrorLog();
      mocks.getUnifiedOverview.mockResolvedValue(emptyOverview);
      return {
        localCleared: true,
        errorLogCleared: true,
        serverCleared: true,
        serverAvailable: true,
      };
    });

    recordError({ source: 'render', severity: 'error', error: new Error('Old browser error') });
    render(<DiagnosticsTab />);

    await waitFor(() => {
      expect(screen.getByText('gpt-5.2')).toBeDefined();
    });

    // Load a trace first so we also confirm trace state gets cleared.
    fireEvent.click(screen.getByRole('button', { name: 'Traces' }));
    fireEvent.change(screen.getByLabelText('Trace ID'), { target: { value: 'trace_ui_1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Inspect Trace' }));
    await waitFor(() => {
      expect(screen.getByText('agent.run')).toBeDefined();
    });

    // First click reveals inline confirmation; Cancel aborts without deleting.
    fireEvent.click(screen.getByRole('button', { name: 'Clear all diagnostics' }));
    expect(screen.getByRole('button', { name: 'Confirm Clear All' })).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mocks.clearUnifiedDiagnostics).not.toHaveBeenCalled();
    expect(screen.getByText('agent.run')).toBeDefined();

    // Confirming invokes clearUnifiedDiagnostics and wipes rendered trace, error log, and overview counts.
    fireEvent.click(screen.getByRole('button', { name: 'Clear all diagnostics' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Clear All' }));

    await waitFor(() => {
      expect(mocks.clearUnifiedDiagnostics).toHaveBeenCalledTimes(1);
      expect(screen.getByText('Cleared all browser and server traces, errors, runs, and logs.')).toBeDefined();
    });

    expect(screen.queryByText('agent.run')).toBeNull();

    const subNav = screen.getByRole('navigation', { name: 'Diagnostics sections' });
    fireEvent.click(within(subNav).getByRole('button', { name: /Errors/i }));
    await waitFor(() => {
      expect(screen.queryByText('Old browser error')).toBeNull();
    });
  });
});
