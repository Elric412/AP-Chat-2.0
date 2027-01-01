import { useEffect, useRef, useState } from 'react';
import { useAppStore } from '../store';

const IDLE_THRESHOLD_MS = 2 * 60 * 1000;

export function useAwaySummary(): { summary: string | null; dismiss: () => void } {
  const [summary, setSummary] = useState<string | null>(null);
  const lastActiveRef = useRef<number>(Date.now());
  const hiddenAtRef = useRef<number | null>(null);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAtRef.current = Date.now();
        return;
      }
      // returning to visible
      const hiddenAt = hiddenAtRef.current;
      hiddenAtRef.current = null;
      if (hiddenAt === null) return;
      if (Date.now() - hiddenAt < IDLE_THRESHOLD_MS) return;
      // build a short recap from the active branch
      const branch = useAppStore.getState().getActiveBranchMessages();
      const lastAssistant = [...branch].reverse().find((m) => m.role === 'assistant');
      const text = lastAssistant
        ? (lastAssistant.content || [])
            .filter((p) => p && p.type === 'text')
            .map((p) => (p as { type: 'text'; text: string }).text)
            .join(' ')
            .slice(0, 180)
        : '';
      const recap = text
        ? `Welcome back. Last reply: ${text}${text.length >= 180 ? '…' : ''}`
        : 'Welcome back. No recent reply to recap.';
      setSummary(recap);
    };
    const onActivity = () => {
      lastActiveRef.current = Date.now();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('mousemove', onActivity, { passive: true });
    window.addEventListener('keydown', onActivity, { passive: true });
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('mousemove', onActivity);
      window.removeEventListener('keydown', onActivity);
    };
  }, []);

  const dismiss = () => setSummary(null);
  return { summary, dismiss };
}