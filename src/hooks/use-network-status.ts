/**
 * Network Status Hook
 *
 * Detects online/offline state, connection quality,
 * and provides auto-reconnect with exponential backoff.
 * Announces status changes via store toasts.
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { useAppStore } from '../store';

export type ConnectionQuality = 'excellent' | 'good' | 'poor' | 'offline';
export type NetworkLifecycleState = 'online' | 'offline' | 'reconnecting';

export const VALID_NETWORK_TRANSITIONS: Record<
  NetworkLifecycleState,
  readonly NetworkLifecycleState[]
> = {
  online: ['offline'],
  offline: ['reconnecting', 'online'],
  reconnecting: ['online', 'offline'],
};

export function canTransitionNetwork(
  from: NetworkLifecycleState,
  to: NetworkLifecycleState,
): boolean {
  if (from === to) return true;
  return VALID_NETWORK_TRANSITIONS[from]?.includes(to) ?? false;
}

export function deriveNetworkLifecycleState(
  online: boolean,
  reconnecting: boolean,
): NetworkLifecycleState {
  if (online) return 'online';
  return reconnecting ? 'reconnecting' : 'offline';
}

interface NetworkStatus {
  online: boolean;
  lifecycleState: NetworkLifecycleState;
  quality: ConnectionQuality;
  /** ms since last disconnect, or null if connected */
  offlineSince: number | null;
  /** Round-trip time estimate in ms */
  latencyMs: number | null;
  /** Whether we're actively trying to reconnect */
  reconnecting: boolean;
}

export function useNetworkStatus(): NetworkStatus {
  const [online, setOnline] = useState(navigator.onLine);
  const [quality, setQuality] = useState<ConnectionQuality>(navigator.onLine ? 'good' : 'offline');
  const [offlineSince, setOfflineSince] = useState<number | null>(navigator.onLine ? null : Date.now());
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const onlineRef = useRef(online);
  onlineRef.current = online;
  const lifecycleRef = useRef<NetworkLifecycleState>(deriveNetworkLifecycleState(online, reconnecting));
  lifecycleRef.current = deriveNetworkLifecycleState(online, reconnecting);
  const reconnectAttempt = useRef(0);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout>>();
  const addToast = useAppStore((s) => s.addToast);

  const checkLatency = useCallback(async (): Promise<number | null> => {
    try {
      const start = performance.now();
      await fetch('/favicon.ico', { method: 'HEAD', cache: 'no-store' });
      return Math.round(performance.now() - start);
    } catch {
      return null;
    }
  }, []);

  const updateQuality = useCallback((isOnline: boolean, rtt: number | null) => {
    if (!isOnline) { setQuality('offline'); return; }
    if (rtt === null) { setQuality('good'); return; }
    if (rtt < 100) setQuality('excellent');
    else if (rtt < 500) setQuality('good');
    else setQuality('poor');
  }, []);

  const handleOnline = useCallback(() => {
    if (!canTransitionNetwork(lifecycleRef.current, 'online')) return;
    lifecycleRef.current = 'online';
    onlineRef.current = true;
    setOnline(true);
    setOfflineSince(null);
    setReconnecting(false);
    reconnectAttempt.current = 0;
    if (reconnectTimer.current) clearTimeout(reconnectTimer.current);

    addToast({ type: 'success', title: 'Connection restored', dismissible: true, duration: 3000 });

    void checkLatency().then((rtt) => {
      setLatencyMs(rtt);
      updateQuality(true, rtt);
    });
  }, [addToast, checkLatency, updateQuality]);

  const handleOffline = useCallback(() => {
    if (!canTransitionNetwork(lifecycleRef.current, 'offline')) return;
    lifecycleRef.current = 'offline';
    onlineRef.current = false;
    setOnline(false);
    setOfflineSince(Date.now());
    setQuality('offline');
    setLatencyMs(null);

    addToast({ type: 'warning', title: 'You\'re offline — changes are saved locally', dismissible: true, duration: 5000 });

    if (canTransitionNetwork('offline', 'reconnecting')) {
      lifecycleRef.current = 'reconnecting';
      setReconnecting(true);
    }
    const tryReconnect = () => {
      const delay = Math.min(1000 * Math.pow(2, reconnectAttempt.current), 30_000);
      reconnectTimer.current = setTimeout(async () => {
        const rtt = await checkLatency();
        if (rtt !== null) {
          handleOnline();
        } else {
          reconnectAttempt.current++;
          tryReconnect();
        }
      }, delay);
    };
    tryReconnect();
  }, [addToast, checkLatency, handleOnline]);

  useEffect(() => {
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    const interval = setInterval(async () => {
      if (!navigator.onLine) return;
      const rtt = await checkLatency();
      setLatencyMs(rtt);
      updateQuality(true, rtt);
      if (rtt === null && onlineRef.current) {
        handleOffline();
      }
    }, 60_000);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      clearInterval(interval);
      if (reconnectTimer.current) clearTimeout(reconnectTimer.current);
    };
  }, [handleOnline, handleOffline, checkLatency, updateQuality]);

  return {
    online,
    lifecycleState: deriveNetworkLifecycleState(online, reconnecting),
    quality,
    offlineSince,
    latencyMs,
    reconnecting,
  };
}
