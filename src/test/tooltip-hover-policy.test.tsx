import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { DESKTOP_HOVER_QUERY } from '../hooks/use-media-query';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../components/ui/tooltip';

function mockDesktopHover(initial: boolean) {
  let matches = initial;
  const listeners = new Set<(e: MediaQueryListEvent) => void>();

  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: query === DESKTOP_HOVER_QUERY ? matches : false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: (_type: string, listener: (e: MediaQueryListEvent) => void) => {
        if (query === DESKTOP_HOVER_QUERY) listeners.add(listener);
      },
      removeEventListener: (_type: string, listener: (e: MediaQueryListEvent) => void) => {
        listeners.delete(listener);
      },
      dispatchEvent: () => false,
    })),
  });

  return {
    setMatches(next: boolean) {
      matches = next;
      const event = { matches: next, media: DESKTOP_HOVER_QUERY } as MediaQueryListEvent;
      for (const listener of listeners) listener(event);
    },
  };
}

function dispatchPointer(
  el: Element,
  type: 'pointerenter' | 'pointermove' | 'pointerleave' | 'pointerdown' | 'pointerup',
  init: { pointerType?: string; buttons?: number } = {},
) {
  // React attaches synthetic onPointerEnter/onPointerLeave to native pointerover/pointerout.
  const domType =
    type === 'pointerenter'
      ? 'pointerover'
      : type === 'pointerleave'
        ? 'pointerout'
        : type;
  const event = new MouseEvent(domType, {
    bubbles: true,
    cancelable: true,
    buttons: init.buttons ?? 0,
  });
  Object.defineProperty(event, 'pointerType', { value: init.pointerType ?? 'mouse' });
  fireEvent(el, event);
}

function renderSubject(label = 'Workspace controls') {
  return render(
    <TooltipProvider delayDuration={0}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button type="button">More</button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>,
  );
}

describe('Tooltip desktop-hover-only policy', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('never opens on mobile or touch devices on hover, focus, or click', () => {
    vi.useFakeTimers();
    mockDesktopHover(false);
    renderSubject();

    const trigger = screen.getByRole('button', { name: 'More' });
    dispatchPointer(trigger, 'pointerenter', { pointerType: 'mouse', buttons: 0 });
    dispatchPointer(trigger, 'pointermove', { pointerType: 'mouse', buttons: 0 });
    fireEvent.focus(trigger);
    dispatchPointer(trigger, 'pointerdown', { pointerType: 'touch', buttons: 1 });
    fireEvent.click(trigger);

    act(() => {
      vi.advanceTimersByTime(500);
    });

    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('ignores focus, touch/pen hover, and mouse-pressed hover on desktop', () => {
    vi.useFakeTimers();
    mockDesktopHover(true);
    renderSubject();

    const trigger = screen.getByRole('button', { name: 'More' });

    fireEvent.focus(trigger);
    act(() => vi.advanceTimersByTime(300));
    expect(screen.queryByRole('tooltip')).toBeNull();

    dispatchPointer(trigger, 'pointermove', { pointerType: 'touch', buttons: 0 });
    dispatchPointer(trigger, 'pointermove', { pointerType: 'pen', buttons: 0 });
    dispatchPointer(trigger, 'pointermove', { pointerType: 'mouse', buttons: 1 });
    act(() => vi.advanceTimersByTime(300));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('opens on unpressed mouse hover on desktop and suppresses after click until pointer leaves', () => {
    vi.useFakeTimers();
    mockDesktopHover(true);
    renderSubject();

    const trigger = screen.getByRole('button', { name: 'More' });

    dispatchPointer(trigger, 'pointerenter', { pointerType: 'mouse', buttons: 0 });
    dispatchPointer(trigger, 'pointermove', { pointerType: 'mouse', buttons: 0 });
    act(() => vi.advanceTimersByTime(50));
    expect(screen.getByRole('tooltip')).toHaveTextContent('Workspace controls');

    dispatchPointer(trigger, 'pointerdown', { pointerType: 'mouse', buttons: 1 });
    dispatchPointer(trigger, 'pointerup', { pointerType: 'mouse', buttons: 0 });
    fireEvent.click(trigger);
    expect(screen.queryByRole('tooltip')).toBeNull();

    // Small mouse movement and restored focus right after clicking must not reopen it.
    dispatchPointer(trigger, 'pointermove', { pointerType: 'mouse', buttons: 0 });
    fireEvent.focus(trigger);
    act(() => vi.advanceTimersByTime(300));
    expect(screen.queryByRole('tooltip')).toBeNull();

    // Leaving and hovering again allows the tooltip to open.
    dispatchPointer(trigger, 'pointerleave', { pointerType: 'mouse', buttons: 0 });
    dispatchPointer(trigger, 'pointerenter', { pointerType: 'mouse', buttons: 0 });
    dispatchPointer(trigger, 'pointermove', { pointerType: 'mouse', buttons: 0 });
    act(() => vi.advanceTimersByTime(50));
    expect(screen.getByRole('tooltip')).toHaveTextContent('Workspace controls');
  });

  it('closes immediately when viewport switches away from desktop hover', () => {
    vi.useFakeTimers();
    const media = mockDesktopHover(true);
    renderSubject();

    const trigger = screen.getByRole('button', { name: 'More' });
    dispatchPointer(trigger, 'pointerenter', { pointerType: 'mouse', buttons: 0 });
    dispatchPointer(trigger, 'pointermove', { pointerType: 'mouse', buttons: 0 });
    act(() => vi.advanceTimersByTime(50));
    expect(screen.getByRole('tooltip')).toHaveTextContent('Workspace controls');

    act(() => {
      media.setMatches(false);
    });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});
