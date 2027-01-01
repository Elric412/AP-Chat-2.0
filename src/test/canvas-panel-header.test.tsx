// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CanvasPanel } from '../components/canvas/CanvasPanel';
import { useAppStore } from '../store';
import { registerArtifact } from '../lib/artifact-delivery';
import * as delivery from '../lib/artifact-delivery';

const SAMPLE_HTML = '<!DOCTYPE html><html><head><title>Faultline</title></head><body><main>App</main></body></html>';

beforeEach(() => {
  useAppStore.setState((state) => {
    state.artifacts = new Map();
    state.activeArtifactId = null;
    state.activeConversationId = 'c-canvas';
    state.canvasOpen = false;
    state.executions = new Map();
  });

  const id = registerArtifact({
    conversationId: 'c-canvas',
    messageNodeId: 'm-canvas',
    path: 'faultline-dashboard.html',
    content: SAMPLE_HTML,
    size: 82944,
  });

  useAppStore.setState((state) => {
    state.activeArtifactId = id;
    state.canvasOpen = true;
  });
});

describe('CanvasPanel header', () => {
  it('shows clean metadata and keeps secondary utilities in the overflow menu on compact widths', async () => {
    const { container } = render(<CanvasPanel />);

    expect(screen.getByText('faultline-dashboard.html')).toBeInTheDocument();
    expect(screen.getByText('HTML · 81 KB')).toBeInTheDocument();

    const previewBtn = screen.getByRole('button', { name: 'Preview rendered UI' });
    const codeBtn = screen.getByRole('button', { name: 'Show source code' });
    expect(previewBtn).toHaveAttribute('aria-pressed', 'true');
    expect(codeBtn).toHaveAttribute('aria-pressed', 'false');

    expect(screen.queryByRole('button', { name: 'Desktop viewport' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reload preview' })).not.toBeInTheDocument();

    const moreBtn = screen.getByRole('button', { name: 'More preview actions' });
    fireEvent.pointerDown(moreBtn, { button: 0, ctrlKey: false });

    expect(await screen.findByText('Reload preview')).toBeInTheDocument();
    expect(screen.getByText('Download file')).toBeInTheDocument();
    expect(screen.getByText('Full screen')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('menuitemradio', { name: /Tablet/i }));
    await waitFor(() => {
      expect(container.querySelector('[data-viewport="tablet"]')).toBeInTheDocument();
    });
  });

  it('switches cleanly between Preview and Code modes and copies content', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    render(<CanvasPanel />);

    expect(screen.getByTitle('Artifact preview')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show source code' }));
    expect(screen.queryByTitle('Artifact preview')).not.toBeInTheDocument();
    expect(screen.getByText(SAMPLE_HTML)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(SAMPLE_HTML);
      expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument();
    });
  });

  it('expands full viewport and file actions in fullscreen mode and closes cleanly', async () => {
    const downloadSpy = vi.spyOn(delivery, 'downloadArtifact').mockReturnValue(true);
    const { container } = render(<CanvasPanel />);

    const moreBtn = screen.getByRole('button', { name: 'More preview actions' });
    fireEvent.pointerDown(moreBtn, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByText('Full screen'));

    expect(await screen.findByRole('button', { name: 'Desktop viewport' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Tablet viewport' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mobile viewport' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload preview' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Mobile viewport' }));
    expect(container.querySelector('[data-viewport="mobile"]')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(downloadSpy).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: 'Desktop viewport' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close canvas' }));
    expect(useAppStore.getState().canvasOpen).toBe(false);

    downloadSpy.mockRestore();
  });
});
