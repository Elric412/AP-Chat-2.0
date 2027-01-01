import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React, { useState } from 'react';

import { Composer } from '../components/whirl/composer';
import { ModelSelect } from '../components/whirl/model-select';
import type { ThinkingLevel } from '../lib/models';
import { Toaster } from '../components/whirl/toaster';
import { showToast, dismissToast, clearToasts } from '../lib/toasts';

// Mock ResizeObserver for JSDOM
class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
global.ResizeObserver = MockResizeObserver;

describe('Whirl Composer Integration', () => {
  beforeEach(() => {
    localStorage.clear();
    clearToasts();
  });

  it('typing characters updates value, enables SendButton, and allows submission', async () => {
    const onSubmit = vi.fn();

    function TestHarness() {
      const [val, setVal] = useState('');
      const [model, setModel] = useState('Auto');
      return (
        <Composer
          value={val}
          onValueChange={setVal}
          model={model}
          onModelChange={setModel}
          onSubmit={onSubmit}
        />
      );
    }

    render(<TestHarness />);

    const textarea = screen.getByPlaceholderText('Ask anything…');
    expect(textarea).toBeInTheDocument();

    // At rest, button is disabled or in empty state
    const sendButton = screen.getByRole('button', { name: /send message/i });
    expect(sendButton).toBeDisabled();

    // Type text into the composer
    fireEvent.change(textarea, { target: { value: 'Hello Whirl AI' } });
    expect(textarea).toHaveValue('Hello Whirl AI');

    // Send button should now be enabled
    expect(sendButton).not.toBeDisabled();

    // Click send
    fireEvent.click(sendButton);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][0]).toBe('Hello Whirl AI');
  });

  it('hides the legacy tier shortcuts from the model menu', async () => {
    function ModelHarness() {
      const [model, setModel] = useState('Auto');
      const [searchOn, setSearchOn] = useState(false);
      const [thinking, setThinking] = useState<ThinkingLevel>('low');

      return (
        <ModelSelect
          value={model}
          onValueChange={(key) => setModel(key)}
          searchOn={searchOn}
          onSearchOnChange={setSearchOn}
          thinking={thinking}
          onThinkingChange={setThinking}
        />
      );
    }

    render(<ModelHarness />);

    const trigger = screen.getByRole('button', { name: /choose model/i });
    expect(trigger).toHaveTextContent('Model');

    fireEvent.click(trigger);
    expect(await screen.findByRole('button', { name: /search models/i })).toBeInTheDocument();

    for (const label of ['Auto', 'Fast', 'Heavy', 'Image']) {
      expect(
        screen.queryByRole('button', { name: new RegExp(`^${label}$`, 'i') })
      ).not.toBeInTheDocument();
    }
    expect(screen.getByText('Reasoning')).toBeInTheDocument();
  });

  it('Toaster renders and dismisses notifications', async () => {
    render(<Toaster />);

    // Initially empty
    expect(screen.queryByText('Message sent successfully')).not.toBeInTheDocument();

    // Show toast programmatically
    const toastId = showToast('Message sent successfully');

    expect(await screen.findByText('Message sent successfully')).toBeInTheDocument();

    // Dismiss toast
    dismissToast(toastId);

    await waitFor(() => {
      expect(screen.queryByText('Message sent successfully')).not.toBeInTheDocument();
    });
  });

  it('separates the full-width input row from the bottom control row without absolute overlap', () => {
    function LayoutHarness() {
      const [val, setVal] = useState('');
      const [model, setModel] = useState('Auto');
      return (
        <Composer
          value={val}
          onValueChange={setVal}
          model={model}
          onModelChange={setModel}
          onSubmit={vi.fn()}
        />
      );
    }

    render(<LayoutHarness />);
    const textarea = screen.getByPlaceholderText('Ask anything…') as HTMLTextAreaElement;
    const attachBtn = screen.getByRole('button', { name: /attach files or voice input/i });
    const plusWrapper = attachBtn.parentElement as HTMLElement;
    const controlsRow = plusWrapper.parentElement as HTMLElement;
    const composerStack = controlsRow.parentElement as HTMLElement;

    expect(composerStack.className).toContain('flex-col');
    expect(controlsRow.className).toContain('justify-between');
    expect(plusWrapper.className).not.toContain('absolute');
    expect(textarea.className).toContain('whitespace-pre-wrap');
    expect(textarea.className).toContain('overflow-y-auto');

    // Verify multiline input keeps wrapping cleanly and restores inline styles after measurement.
    fireEvent.change(textarea, {
      target: { value: 'Create a world class, beautiful website\nfor a premium coffee brand.' },
    });

    expect(textarea.className).toContain('whitespace-pre-wrap');
    expect(textarea.style.whiteSpace).toBe('');
    expect(textarea.style.height).toBe('');
    expect(controlsRow.contains(attachBtn)).toBe(true);
    expect(controlsRow.contains(screen.getByRole('button', { name: /send message/i }))).toBe(true);
  });
});
