import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ReasoningEffort } from '../components/ui/reasoning-effort';
import { ModelSelect } from '../components/whirl/model-select';
import { thinkingLevelToInference } from '../lib/composer-gates';
import type { ThinkingLevel } from '../lib/models';

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeAll(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = MockResizeObserver;
});

beforeEach(() => {
  localStorage.clear();
});

const OPTIONS = [
  { id: 'none', label: 'Off' },
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
];

describe('reasoning gate → request parameters', () => {
  it('projects the chosen effort onto the parameters adapters read', () => {
    expect(thinkingLevelToInference('none')).toEqual({
      thinkingEnabled: false,
      thinkingLevel: 'medium',
    });
    expect(thinkingLevelToInference('high')).toEqual({
      thinkingEnabled: true,
      thinkingLevel: 'high',
    });
    // The top stop has to survive to the adapter, not clamp back down.
    expect(thinkingLevelToInference('x-high')).toEqual({
      thinkingEnabled: true,
      thinkingLevel: 'x-high',
    });
  });
});

describe('ReasoningEffort', () => {
  it('exposes the supported scale through ARIA', () => {
    render(<ReasoningEffort options={OPTIONS} value="medium" onValueChange={() => {}} />);
    const slider = screen.getByRole('slider');

    expect(slider).toHaveAttribute('aria-valuemin', '0');
    expect(slider).toHaveAttribute('aria-valuemax', '3');
    expect(slider).toHaveAttribute('aria-valuenow', '2');
    expect(slider).toHaveAttribute('aria-valuetext', 'Medium');
  });

  it('steps through the levels with the keyboard', () => {
    const onValueChange = vi.fn();
    render(<ReasoningEffort options={OPTIONS} value="low" onValueChange={onValueChange} />);
    const slider = screen.getByRole('slider');

    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(onValueChange).toHaveBeenLastCalledWith('medium');

    fireEvent.keyDown(slider, { key: 'ArrowLeft' });
    fireEvent.keyDown(slider, { key: 'ArrowLeft' });
    expect(onValueChange).toHaveBeenLastCalledWith('none');

    fireEvent.keyDown(slider, { key: 'End' });
    expect(onValueChange).toHaveBeenLastCalledWith('high');
  });

  it('does not emit past the ends of the scale', () => {
    const onValueChange = vi.fn();
    render(<ReasoningEffort options={OPTIONS} value="high" onValueChange={onValueChange} />);

    fireEvent.keyDown(screen.getByRole('slider'), { key: 'ArrowRight' });
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it('stays inert when the model has no configurable effort', () => {
    const onValueChange = vi.fn();
    render(
      <ReasoningEffort
        options={OPTIONS}
        value="low"
        onValueChange={onValueChange}
        disabled
      />,
    );
    const slider = screen.getByRole('slider');

    expect(slider).toHaveAttribute('aria-disabled', 'true');
    expect(slider).toHaveAttribute('tabindex', '-1');
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it('reads out what the chosen level actually buys', () => {
    render(
      <ReasoningEffort
        options={[
          { id: 'none', label: 'Off', hint: 'Answers straight away' },
          { id: 'medium', label: 'Medium', hint: 'Balanced depth and speed' },
        ]}
        value="medium"
        onValueChange={() => {}}
      />,
    );

    // The readout stays on screen at rest; the shoulder only surfaces on drag.
    expect(screen.getByText('Balanced depth and speed')).toBeInTheDocument();
    expect(screen.getByRole('slider')).toHaveAttribute(
      'aria-valuetext',
      'Medium — Balanced depth and speed',
    );
  });

  it('commits the stop nearest a press as soon as it lands', () => {
    const onValueChange = vi.fn();
    render(<ReasoningEffort options={OPTIONS} value="low" onValueChange={onValueChange} />);
    const slider = screen.getByRole('slider');

    // jsdom lays nothing out, so give the track its real 224px geometry.
    vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 224,
      bottom: 32,
      width: 224,
      height: 32,
      toJSON: () => ({}),
    });

    fireEvent.pointerDown(slider, { clientX: 208, button: 0, pointerId: 1 });
    expect(onValueChange).toHaveBeenLastCalledWith('high');

    // A press without movement is a tap: it keeps the bump open instead of
    // arming a drag, so releasing must not undo the choice.
    fireEvent.pointerUp(slider, { clientX: 208, button: 0, pointerId: 1 });
    expect(onValueChange).toHaveBeenCalledTimes(1);
  });

  it('follows a value chosen outside the slider', async () => {
    const { container, rerender } = render(
      <ReasoningEffort options={OPTIONS} value="low" onValueChange={() => {}} />,
    );
    const thumb = container.querySelector('[data-re="thumb"]') as HTMLElement;

    // The engine writes the pose itself; React never renders it, so the thumb
    // only moves when the engine retargets.
    await waitFor(() => expect(thumb.style.translate).toBe('66.40px 0'));

    rerender(<ReasoningEffort options={OPTIONS} value="high" onValueChange={() => {}} />);
    await waitFor(() => expect(thumb.style.translate).toBe('194.40px 0'));
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', '3');
  });

  it('rebuilds the scale when the model offers different levels', async () => {
    const { container, rerender } = render(
      <ReasoningEffort options={OPTIONS} value="medium" onValueChange={() => {}} />,
    );
    expect(container.querySelectorAll('[data-re="tick"]')).toHaveLength(4);
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuemax', '3');

    // A model with two levels is a two-stop slider, not the old scale truncated.
    rerender(
      <ReasoningEffort
        options={[
          { id: 'none', label: 'Off' },
          { id: 'high', label: 'High' },
        ]}
        value="high"
        onValueChange={() => {}}
      />,
    );
    expect(container.querySelectorAll('[data-re="tick"]')).toHaveLength(2);
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuemax', '1');
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', '1');
    const thumb = container.querySelector('[data-re="thumb"]') as HTMLElement;
    await waitFor(() => expect(thumb.style.translate).toBe('194.40px 0'));
  });

  it('renders nothing when there is only one option', () => {
    const { container } = render(
      <ReasoningEffort options={[{ id: 'none', label: 'Off' }]} value="none" onValueChange={() => {}} />,
    );
    expect(container.firstChild).toBeNull();
  });
});

describe('ModelSelect reasoning row', () => {
  function Harness({ onThinkingChange }: { onThinkingChange: (level: ThinkingLevel) => void }) {
    return (
      <ModelSelect
        value="Fast"
        onValueChange={() => {}}
        searchOn={false}
        onSearchOnChange={() => {}}
        thinking="low"
        onThinkingChange={onThinkingChange}
      />
    );
  }

  it('drives the same reasoning gate the request is built from', async () => {
    const onThinkingChange = vi.fn();
    render(<Harness onThinkingChange={onThinkingChange} />);

    fireEvent.click(screen.getByRole('button', { name: /choose model/i }));
    const slider = await screen.findByRole('slider');

    // Fast supports none → x-high, so the scale starts on the model's own levels.
    expect(slider.getAttribute('aria-valuetext')).toMatch(/^Low — /);
    fireEvent.keyDown(slider, { key: 'ArrowRight' });

    expect(onThinkingChange).toHaveBeenCalledWith('medium');
  });

  it('preserves modern model selection without resetting to 2.5 series when adjusting reasoning', async () => {
    const onThinkingChange = vi.fn();
    const onValueChange = vi.fn();

    render(
      <ModelSelect
        value="gemini-3.8-flash"
        onValueChange={onValueChange}
        searchOn={false}
        onSearchOnChange={() => {}}
        thinking="low"
        onThinkingChange={onThinkingChange}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /choose model/i }));
    const slider = await screen.findByRole('slider');

    fireEvent.keyDown(slider, { key: 'ArrowRight' });

    expect(onThinkingChange).toHaveBeenCalledWith('medium');
    expect(onValueChange).not.toHaveBeenCalled();
  });
});
