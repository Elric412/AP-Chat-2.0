import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { MessageNode, ToolCall } from '../types/messages';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';

const mocks = vi.hoisted(() => ({
  localChatBehavior: 'normal' as 'normal' | 'agent_approval' | 'agent_verify_fail' | 'abort',
  localCalls: 0,
  runHandlers: null as {
    onEvent: (e: { type: string; payload: Record<string, unknown> }) => void;
    onError: (err: unknown) => void;
    onComplete: () => void;
  } | null,
  useServerRun: false,
}));

vi.mock('../adapters/provider-fetch', () => ({
  isServerApiAvailable: async () => mocks.useServerRun,
  getServerCapabilities: async () => ({
    api: mocks.useServerRun,
    geminiProxy: false,
    geminiConfigured: false,
    durableRuns: mocks.useServerRun,
  }),
}));

vi.mock('../vault/vault-manager', () => ({
  getDecryptedKey: async () => 'test-key',
}));

vi.mock('../db/messages-repo', () => ({
  putMessage: async () => undefined,
  putMessages: async () => undefined,
  getMessage: async () => null,
  getMessagesByConversation: async () => [],
}));

vi.mock('../hooks/local-chat-runner', () => ({
  runLocalChat: async (req: {
    onEvent: (event: Record<string, unknown>) => void;
    requestApproval?: (args: { call: ToolCall; reason: string; timeoutMs: number }) => Promise<boolean>;
    signal?: AbortSignal;
  }) => {
    mocks.localCalls += 1;
    if (mocks.localChatBehavior === 'agent_approval') {
      const call: ToolCall = {
        id: 'tc-approval-1',
        toolName: 'run_shell',
        arguments: { command: 'ls' },
        status: 'pending_approval',
      };
      req.onEvent({ type: 'tool_call', call });
      req.onEvent({ type: 'tool_approval_required', call, reason: 'Run shell command' });
      req.onEvent({ type: 'text_delta', text: 'Working...' });
      return { text: 'Agent completed task.', finishReason: 'stop' };
    }
    if (mocks.localChatBehavior === 'agent_verify_fail') {
      req.onEvent({ type: 'text_delta', text: 'Attempted task' });
      return {
        text: 'Attempted task',
        finishReason: 'stop',
        verification: { required: true, passed: false, issues: ['Check failed'] },
      };
    }
    if (mocks.localChatBehavior === 'abort') {
      throw new DOMException('Aborted', 'AbortError');
    }
    req.onEvent({ type: 'text_delta', text: 'First chunk ' });
    req.onEvent({ type: 'text_delta', text: 'second chunk ' });
    req.onEvent({ type: 'text_delta', text: 'final chunk.' });
    return { text: 'First chunk second chunk final chunk.', finishReason: 'stop' };
  },
}));

vi.mock('../hooks/local-research-runner', () => ({
  runLocalResearch: async () => undefined,
}));

vi.mock('../lib/api-client', async () => {
  const actual = await vi.importActual<typeof import('../lib/api-client')>('../lib/api-client');
  return {
    ...actual,
    apiClient: {
      createRun: async () => ({ runId: 'run-sound-test-1' }),
      subscribeRun: (
        _runId: string,
        handlers: NonNullable<typeof mocks.runHandlers>,
      ) => {
        mocks.runHandlers = handlers;
        return () => {
          mocks.runHandlers = null;
        };
      },
      saveMessages: async () => undefined,
      cancelRun: async () => true,
      resolveApproval: async () => true,
    },
  };
});

import { SOUND_IDS, soundManager } from '../lib/sound';
import { SettingsPage, normalizeTab } from '../pages/SettingsPage';
import { Button } from '../components/ui/button';
import { SendButton } from '../components/whirl/send-button';
import { ModeSelector } from '../components/execution/ModeSelector';
import { ToolCallCard } from '../components/chat/ToolCallCard';
import { useAppStore } from '../store';
import { useStream } from '../hooks/use-stream';

function createRootNode(convId = 'conv-sound'): MessageNode {
  return {
    id: 'root-sound',
    conversationId: convId,
    branchId: 'root-sound',
    parentId: null,
    role: 'system',
    content: [],
    childIds: [],
    activeChildIndex: 0,
    model: 'gemini-3.1-flash-lite',
    provider: 'google',
    parameters: DEFAULT_PARAMETERS,
    tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
    costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    timestamp: 1,
    latency: null,
    status: 'complete',
    toolCalls: [],
    toolResults: [],
    thinkingContent: null,
    attachmentIds: [],
    webSearchResults: [],
    artifactRefs: [],
    comparisonId: null,
    summaryRefs: [],
    metadata: { pinned: false, bookmarked: false },
    _clock: 0,
    _deleted: false,
  };
}

describe('sound settings, UI controls, and semantic lifecycle integration', () => {
  let playSpy: MockInstance<typeof soundManager.play>;
  let previewSpy: MockInstance<typeof soundManager.preview>;

  beforeEach(() => {
    localStorage.clear();
    soundManager.resetPreferences();
    soundManager.setEnabled(true);
    soundManager.setVolume(0.6);
    mocks.localChatBehavior = 'normal';
    mocks.localCalls = 0;
    mocks.useServerRun = false;
    mocks.runHandlers = null;
    playSpy = vi.spyOn(soundManager, 'play').mockImplementation(() => true);
    previewSpy = vi.spyOn(soundManager, 'preview').mockImplementation((sound) => {
      return soundManager.getPreferences().enabled && soundManager.getPreferences().volume > 0 && Boolean(sound);
    });
  });

  afterEach(() => {
    playSpy.mockRestore();
    previewSpy.mockRestore();
    vi.restoreAllMocks();
  });

  it('integrates Sound settings tab, normalization, mute, volume, and palette preview without auto-playing on load', () => {
    expect(normalizeTab('sound')).toBe('sound');
    expect(normalizeTab('audio')).toBe('sound');
    expect(normalizeTab('sfx')).toBe('sound');

    render(
      <MemoryRouter initialEntries={['/settings/sound']}>
        <Routes>
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/settings/:tab" element={<SettingsPage />} />
        </Routes>
      </MemoryRouter>,
    );

    // Zero audio on initial page mount.
    expect(playSpy).not.toHaveBeenCalled();
    expect(previewSpy).not.toHaveBeenCalled();

    // All 10 palette items are rendered with interactive preview buttons.
    for (const id of SOUND_IDS) {
      expect(screen.getByText(id)).toBeDefined();
    }

    fireEvent.click(screen.getByRole('button', { name: 'Preview Agent Task Completed' }));
    expect(previewSpy).toHaveBeenCalledWith('agent.completed');

    const volumeSlider = screen.getByRole('slider');
    fireEvent.keyDown(volumeSlider, { key: 'ArrowRight' });
    expect(soundManager.getPreferences().volume).toBeCloseTo(0.65, 3);

    // Muting globally disables preview buttons and shows status guidance.
    const switches = screen.getAllByRole('switch');
    fireEvent.click(switches[0]);
    expect(soundManager.getPreferences().enabled).toBe(false);
    expect(screen.getByRole('status').textContent).toContain('muted');
    expect((screen.getByRole('button', { name: 'Preview Tactile Tap' }) as HTMLButtonElement).disabled).toBe(true);

    // Re-enabling plays ui.select confirmation.
    fireEvent.click(switches[0]);
    expect(soundManager.getPreferences().enabled).toBe(true);
    expect(playSpy).toHaveBeenCalledWith('ui.select');
  });

  it('triggers subtle interaction and action cues from core UI components cleanly', async () => {
    const onSend = vi.fn();
    const onStop = vi.fn();
    const onModeChange = vi.fn();
    const onApprove = vi.fn();
    const onDeny = vi.fn();

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const pendingCall: ToolCall = {
      id: 'tc-card-1',
      toolName: 'run_shell',
      arguments: { command: 'pwd' },
      status: 'pending_approval',
    };

    render(
      <div>
        <Button>Regular</Button>
        <Button disabled>Disabled</Button>
        <SendButton state="send" canSend={true} onSend={onSend} />
        <SendButton state="stop" canSend={true} onSend={onSend} onStop={onStop} />
        <ModeSelector value="chat" onChange={onModeChange} />
        <ToolCallCard toolCall={pendingCall} onApprove={onApprove} onDeny={onDeny} />
      </div>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Regular' }));
    expect(playSpy).toHaveBeenCalledWith('ui.click');

    playSpy.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Disabled' }));
    expect(playSpy).not.toHaveBeenCalled();

    // SendButton suppresses ui.click in "send" state (handled by message.send), plays in "stop".
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(playSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Stop generating' }));
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(playSpy).toHaveBeenCalledWith('ui.click');

    // ModeSelector plays ui.click on open and ui.select on mode change.
    playSpy.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Interaction mode: Chat' }));
    expect(playSpy).toHaveBeenCalledWith('ui.click');
    fireEvent.click(screen.getByRole('radio', { name: /Agent mode\./i }));
    expect(playSpy).toHaveBeenCalledWith('ui.select');
    expect(onModeChange).toHaveBeenCalledWith('agent');

    // ToolCallCard approval plays ui.select; payload copy plays action.success.
    playSpy.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Approve run_shell' }));
    expect(playSpy).toHaveBeenCalledWith('ui.select');
    expect(onApprove).toHaveBeenCalledWith('tc-card-1');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy payload JSON' }));
      await Promise.resolve();
    });
    expect(playSpy).toHaveBeenCalledWith('action.success');
  });

  it('plays send once, zero per-token sounds, and response.complete once for chat turns', async () => {
    useAppStore.setState((state) => {
      state.messageMap = new Map([['root-sound', createRootNode()]]);
      state.selectedModelId = 'gemini-3.1-flash-lite';
      state.interactionMode = 'chat';
      state.sandboxEnabled = false;
    });

    let send!: ReturnType<typeof useStream>['sendWithStream'];
    function Harness() {
      send = useStream().sendWithStream;
      return null;
    }
    render(React.createElement(Harness));
    expect(playSpy).not.toHaveBeenCalled();

    await act(async () => {
      await send('conv-sound', 'Hello ap-chat', 'root-sound', 'root-sound', undefined, undefined, 'chat');
    });

    const sounds = playSpy.mock.calls.map((c) => c[0]);
    expect(sounds.filter((s) => s === 'message.send')).toHaveLength(1);
    expect(sounds.filter((s) => s === 'response.complete')).toHaveLength(1);
    expect(sounds).not.toContain('ui.click');
    expect(sounds).not.toContain('agent.completed');
  });

  it('plays action.error on invalid prompt and emits agent lifecycle cues without duplicate triggers', async () => {
    useAppStore.setState((state) => {
      state.messageMap = new Map([['root-sound', createRootNode()]]);
      state.selectedModelId = 'gemini-3.1-flash-lite';
      state.interactionMode = 'agent';
      state.sandboxEnabled = true;
    });

    let send!: ReturnType<typeof useStream>['sendWithStream'];
    function Harness() {
      send = useStream().sendWithStream;
      return null;
    }
    render(React.createElement(Harness));

    // Empty message triggers soft error cue and never dispatches message.send.
    await act(async () => {
      await send('conv-sound', '   ', 'root-sound', 'root-sound', undefined, undefined, 'agent');
    });
    expect(playSpy.mock.calls.map((c) => c[0])).toEqual(['action.error']);

    // Agent run with approval request and completion plays send, approval, and agent.completed once each.
    playSpy.mockClear();
    mocks.localChatBehavior = 'agent_approval';
    await act(async () => {
      await send('conv-sound', 'Inspect repo', 'root-sound', 'root-sound', undefined, undefined, 'agent');
    });
    expect(playSpy.mock.calls.map((c) => c[0])).toEqual([
      'message.send',
      'agent.approval',
      'agent.completed',
    ]);

    // Agent run failing verification emits agent.failed rather than agent.completed.
    playSpy.mockClear();
    mocks.localChatBehavior = 'agent_verify_fail';
    await act(async () => {
      await send('conv-sound', 'Verify build', 'root-sound', 'root-sound', undefined, undefined, 'agent');
    });
    expect(playSpy.mock.calls.map((c) => c[0])).toEqual([
      'message.send',
      'agent.failed',
    ]);
  });

  it('plays message.received when tab is hidden during durable SSE reply and keeps cancelled runs silent', async () => {
    mocks.useServerRun = true;
    useAppStore.setState((state) => {
      state.messageMap = new Map([['root-sound', createRootNode()]]);
      state.selectedModelId = 'gemini-3.1-flash-lite';
      state.interactionMode = 'chat';
      state.sandboxEnabled = false;
    });

    const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');

    let send!: ReturnType<typeof useStream>['sendWithStream'];
    function Harness() {
      send = useStream().sendWithStream;
      return null;
    }
    render(React.createElement(Harness));

    let runPromise!: Promise<void>;
    await act(async () => {
      runPromise = send('conv-sound', 'Background query', 'root-sound', 'root-sound', undefined, undefined, 'chat');
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.runHandlers).not.toBeNull();
    const handlers = mocks.runHandlers!;
    await act(async () => {
      handlers.onEvent({ type: 'text_delta', payload: { delta: 'Hello ' } });
      handlers.onEvent({ type: 'text_delta', payload: { delta: 'world' } });
      handlers.onEvent({ type: 'run_completed', payload: {} });
      // Subsequent onComplete after run_completed must NOT replay completion cue.
      handlers.onComplete();
      await runPromise;
    });

    const sounds = playSpy.mock.calls.map((c) => c[0]);
    expect(sounds).toEqual(['message.send', 'message.received', 'response.complete']);

    // Cancelled runs emit zero completion or error sound.
    playSpy.mockClear();
    let cancelPromise!: Promise<void>;
    await act(async () => {
      cancelPromise = send('conv-sound', 'Cancel me', 'root-sound', 'root-sound', undefined, undefined, 'chat');
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      mocks.runHandlers!.onEvent({ type: 'run_cancelled', payload: {} });
      await cancelPromise;
    });
    expect(playSpy.mock.calls.map((c) => c[0])).toEqual(['message.send']);

    visibilitySpy.mockRestore();
  });

  it('guarantees zero Web Audio scheduling across full lifecycle when sound is disabled', async () => {
    playSpy.mockRestore();
    previewSpy.mockRestore();

    const createCtxSpy = vi.fn();
    vi.stubGlobal('AudioContext', createCtxSpy);
    soundManager.setEnabled(false);

    useAppStore.setState((state) => {
      state.messageMap = new Map([['root-sound', createRootNode()]]);
      state.selectedModelId = 'gemini-3.1-flash-lite';
      state.interactionMode = 'chat';
      state.sandboxEnabled = false;
    });

    let send!: ReturnType<typeof useStream>['sendWithStream'];
    function Harness() {
      send = useStream().sendWithStream;
      return <Button>Tap</Button>;
    }
    render(React.createElement(Harness));

    fireEvent.click(screen.getByRole('button', { name: 'Tap' }));
    soundManager.preview('agent.completed');
    await act(async () => {
      await send('conv-sound', 'Muted prompt', 'root-sound', 'root-sound', undefined, undefined, 'chat');
    });

    expect(createCtxSpy).not.toHaveBeenCalled();
  });
});
