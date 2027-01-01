/**
 * Auth stub.
 *
 * The sign-in / verification flow was intentionally removed — this app runs
 * fully local-first (IndexedDB + encrypted vault). This module keeps the
 * previous `useAuth()` surface so downstream hooks (`use-cloud-sync`,
 * `use-usage-analytics`, `use-auto-save`) keep type-checking, but every call
 * behaves as an anonymous, signed-out user. All those consumers already
 * early-return when `user` is null, so cloud sync simply becomes a no-op.
 */
import type { ReactNode } from 'react';
import type { User, Session } from '@supabase/supabase-js';

interface AuthContextValue {
  user: User | null;
  session: Session | null;
  loading: boolean;
  signIn: (email: string, password: string) => Promise<{ error: Error | null }>;
  signUp: (email: string, password: string) => Promise<{ error: Error | null }>;
  signOut: () => Promise<void>;
}

const NOOP_AUTH: AuthContextValue = {
  user: null,
  session: null,
  loading: false,
  signIn: async () => ({ error: null }),
  signUp: async () => ({ error: null }),
  signOut: async () => {},
};

export function AuthProvider({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

export function useAuth(): AuthContextValue {
  return NOOP_AUTH;
}
