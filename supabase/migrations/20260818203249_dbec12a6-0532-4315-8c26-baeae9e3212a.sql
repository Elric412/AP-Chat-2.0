-- One key per user/provider (needed for encrypted upserts)
CREATE UNIQUE INDEX IF NOT EXISTS api_keys_user_provider_uidx
  ON public.api_keys (user_id, provider_id);

-- Owner-scoped read access, but never to the secret column itself
DROP POLICY IF EXISTS "Users can view own key metadata" ON public.api_keys;
CREATE POLICY "Users can view own key metadata"
  ON public.api_keys FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

REVOKE SELECT ON public.api_keys FROM anon, authenticated;
GRANT SELECT (id, user_id, provider_id, key_hint, is_active, created_at, updated_at)
  ON public.api_keys TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.api_keys TO authenticated;
GRANT ALL ON public.api_keys TO service_role;

-- SECURITY DEFINER / trigger helpers must not be directly callable by clients
REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.update_updated_at_column() FROM PUBLIC, anon, authenticated;