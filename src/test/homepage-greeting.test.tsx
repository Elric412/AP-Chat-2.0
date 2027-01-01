import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { hydrateRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import type { User } from '@supabase/supabase-js';
import {
  HOURLY_GREETINGS,
  getLocalHour,
  renderGreeting,
  selectGreetingTemplate,
} from '../lib/greetings';
import { useHourlyGreeting } from '../hooks/use-hourly-greeting';
import { EmptyState } from '../components/chat/EmptyState';
import { useAppStore } from '../store';
import { AUTOMATIC_TIME_ZONE } from '../lib/time-zone';

const auth = vi.hoisted(() => ({ user: null as User | null }));

vi.mock('../hooks/use-auth', () => ({
  useAuth: () => ({
    user: auth.user,
    session: null,
    loading: false,
    signIn: async () => ({ error: null }),
    signUp: async () => ({ error: null }),
    signOut: async () => {},
  }),
}));

function fakeUser(displayName: string | null): User {
  return {
    id: 'user-1',
    app_metadata: {},
    aud: 'authenticated',
    created_at: new Date(0).toISOString(),
    user_metadata: displayName === null ? {} : { display_name: displayName },
  } as User;
}

/** The rendered lines for an hour, with the name clause resolved. */
const poolFor = (hour: number) => HOURLY_GREETINGS[hour].map((line) => renderGreeting(line));

describe('useHourlyGreeting', () => {
  beforeEach(() => {
    auth.user = null;
    useAppStore.setState({ timeZone: AUTOMATIC_TIME_ZONE });
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 5, 10, 30, 0, 0));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('picks the message for the local hour after mount', () => {
    const { result } = renderHook(() => useHourlyGreeting());
    expect(result.current.hour).toBe(10);
    expect(poolFor(10)).toContain(
      selectGreetingTemplate(new Date(2026, 0, 5, 10, 30), ''),
    );
    expect(result.current.headline).toBe(
      selectGreetingTemplate(new Date(2026, 0, 5, 10, 30), ''),
    );
  });

  it('keeps the same text across ordinary re-renders', async () => {
    const { result, rerender } = renderHook(() => useHourlyGreeting());
    const first = result.current.headline;
    for (let i = 0; i < 5; i += 1) {
      rerender();
      expect(result.current.headline).toBe(first);
    }
    // A same-hour clock tick must not change it either.
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(result.current.headline).toBe(first);
  });

  it('updates at the hour boundary without polling', async () => {
    const { result } = renderHook(() => useHourlyGreeting());
    const before = result.current.headline;

    await act(async () => {
      vi.advanceTimersByTime(30 * 60_000 + 100);
    });

    expect(result.current.hour).toBe(11);
    expect(result.current.headline).not.toBe(before);
    expect(poolFor(11)).toContain(
      selectGreetingTemplate(new Date(2026, 0, 5, 11, 0), ''),
    );
  });

  it('crosses midnight while the page is open', async () => {
    vi.setSystemTime(new Date(2026, 0, 5, 23, 59, 0, 0));
    const { result } = renderHook(() => useHourlyGreeting());
    expect(result.current.hour).toBe(23);

    await act(async () => {
      vi.advanceTimersByTime(61_000);
    });

    expect(result.current.hour).toBe(0);
    expect(poolFor(0)).toContain(
      selectGreetingTemplate(new Date(2026, 0, 6, 0, 0), ''),
    );
  });

  it('re-syncs when the tab becomes active again', async () => {
    const { result } = renderHook(() => useHourlyGreeting());
    expect(result.current.hour).toBe(10);

    // Timers are throttled in a hidden tab: jump the clock, then resume.
    vi.setSystemTime(new Date(2026, 0, 5, 15, 20, 0, 0));
    const visibility = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockReturnValue('visible');

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(visibility).toHaveBeenCalled();
    expect(result.current.hour).toBe(15);
    expect(poolFor(15)).toContain(result.current.headline ?? '');
  });

  it('ignores a hidden tab event', async () => {
    const { result } = renderHook(() => useHourlyGreeting());
    const before = result.current.headline;

    vi.setSystemTime(new Date(2026, 0, 5, 18, 0, 0, 0));
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(result.current.hour).toBe(10);
    expect(result.current.headline).toBe(before);
  });

  it('uses the stored time zone instead of the device zone', () => {
    // 13:37 UTC is 19:37 in Dhaka and 08:37 on a device set to New York.
    vi.setSystemTime(new Date('2026-12-09T13:37:00.000Z'));
    useAppStore.setState({ timeZone: 'Asia/Dhaka' });

    const { result } = renderHook(() => useHourlyGreeting());

    expect(result.current.hour).toBe(19);
    expect(result.current.headline).toBe(
      renderGreeting(selectGreetingTemplate(new Date('2026-12-09T13:37:00.000Z'), '', 'Asia/Dhaka')),
    );
    expect(poolFor(19)).toContain(result.current.headline ?? '');
  });

  it('re-reads the clock when the time zone changes', () => {
    vi.setSystemTime(new Date('2026-12-09T13:37:00.000Z'));
    useAppStore.setState({ timeZone: 'America/New_York' });
    const { result, rerender } = renderHook(() => useHourlyGreeting());
    expect(result.current.hour).toBe(8);

    act(() => {
      useAppStore.setState({ timeZone: 'Asia/Dhaka' });
    });
    rerender();

    expect(result.current.hour).toBe(19);
    expect(poolFor(19)).toContain(result.current.headline ?? '');
  });

  it('uses the profile display name and never an email', () => {
    auth.user = fakeUser('Elric');
    vi.setSystemTime(new Date(2026, 0, 5, 18, 15, 0, 0));
    const named = renderHook(() => useHourlyGreeting());
    expect(named.result.current.headline).toContain('Elric');
    expect(named.result.current.headline).not.toContain('{name}');

    auth.user = fakeUser('elric@example.com');
    vi.setSystemTime(new Date(2026, 0, 6, 18, 15, 0, 0));
    const emailed = renderHook(() => useHourlyGreeting());
    expect(emailed.result.current.headline).not.toBeNull();
    expect(emailed.result.current.headline).not.toContain('@');
    expect(emailed.result.current.headline).not.toContain('{name}');
  });
});

describe('EmptyState headline', () => {
  beforeEach(() => {
    auth.user = null;
    useAppStore.setState({ timeZone: AUTOMATIC_TIME_ZONE });
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 2, 9, 21, 40, 0, 0));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('renders the hourly headline in the existing h1 slot', () => {
    const { container, getByRole } = render(
      <MemoryRouter>
        <EmptyState />
      </MemoryRouter>,
    );

    const heading = getByRole('heading', { level: 1 });
    expect(getLocalHour(new Date())).toBe(21);
    expect(poolFor(21)).toContain(heading.textContent ?? '');
    expect(heading.textContent).not.toBe('What can I help with?');
    // One headline element: the section above it no longer repeats a greeting.
    expect(container.querySelectorAll('h1')).toHaveLength(1);
  });

  it('server render and hydration agree before the clock is read', async () => {
    const markup = renderToString(
      <MemoryRouter>
        <EmptyState />
      </MemoryRouter>,
    );
    expect(markup).toContain('What can I help with?');
    for (const pool of HOURLY_GREETINGS) {
      for (const template of pool) {
        expect(markup).not.toContain(template.replace('{name}', ''));
      }
    }

    const container = document.createElement('div');
    container.innerHTML = markup;
    document.body.appendChild(container);

    const errors: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args) => {
      errors.push(args.map(String).join(' '));
    });

    let root: ReturnType<typeof hydrateRoot> | undefined;
    await act(async () => {
      root = hydrateRoot(
        container,
        <MemoryRouter>
          <EmptyState />
        </MemoryRouter>,
      );
    });

    expect(errors.filter((line) => /hydrat|did not match/i.test(line))).toEqual([]);
    expect(container.querySelector('h1')?.textContent).toBeTruthy();

    spy.mockRestore();
    await act(async () => root?.unmount());
    container.remove();
  });

});
