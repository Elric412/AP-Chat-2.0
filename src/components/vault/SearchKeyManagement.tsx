import { useState } from 'react';
import { KeyRound, Trash2 } from 'lucide-react';
import { useAppStore } from '../../store';
import { SEARCH_PROVIDER_META } from '../../constants/search-providers';
import { SEARCH_PROVIDER_IDS, type SearchProviderId } from '../../types/credentials';
import { validateApiKeyInput } from '../../lib/api-key-validation';
import { readLegacyWikiFallback, writeLegacyWikiFallback } from '../../lib/search-settings';
import styles from './KeyManagement.module.css';

/**
 * Web-search credentials.
 *
 * Separate from model keys on purpose: a search provider is not a chat model,
 * and routing must never treat one as the other. Both still live in the same
 * encrypted vault.
 */
export function SearchKeyManagement(): JSX.Element {
  const searchKeyRecords = useAppStore((s) => s.searchKeyRecords);
  const addSearchKey = useAppStore((s) => s.addSearchKey);
  const removeSearchKey = useAppStore((s) => s.removeSearchKey);

  const [selected, setSelected] = useState<SearchProviderId>('tavily');
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [wikiFallback, setWikiFallback] = useState(readLegacyWikiFallback());

  const meta = SEARCH_PROVIDER_META[selected];

  const save = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    const validation = validateApiKeyInput(value, selected);
    if (!validation.valid) {
      setError(validation.error ?? 'Invalid API key');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await addSearchKey(selected, validation.sanitizedKey);
      setValue('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the key');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={styles.container}>
      <p className={styles.sectionDescription}>
        Unified federated web search works out of the box across every model using live web, Hacker News,
        arXiv, and GitHub engines. Adding a Tavily, Brave, or Serper API key unlocks deeper commercial web
        indexing and higher rate limits.
      </p>

      <div className={styles.providerList}>
        {SEARCH_PROVIDER_IDS.map((id) => {
          const provider = SEARCH_PROVIDER_META[id];
          const configured = searchKeyRecords.some((record) => record.providerId === id);
          return (
            <div key={id} className={styles.providerRow}>
              <div className={styles.providerLeft}>
                <div className={styles.providerInfo}>
                  <div className={styles.providerTitleRow}>
                    <span className={styles.providerName}>{provider.displayName}</span>
                    <span className={styles.statusBadge}>{configured ? 'Configured' : 'Not configured'}</span>
                  </div>
                  <span className={styles.providerIdBadge}>{provider.note}</span>
                </div>
              </div>
              <div className={styles.providerRight}>
                {configured ? (
                  <button
                    type="button"
                    className={styles.actionButton}
                    aria-label={`Remove ${provider.displayName} key`}
                    onClick={() => { void removeSearchKey(id); }}
                  >
                    <Trash2 size={14} />
                  </button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>

      <form className={styles.addKeyForm} onSubmit={(event) => { void save(event); }}>
        <label className={styles.fieldLabel} htmlFor="search-provider">Provider</label>
        <select
          id="search-provider"
          className={styles.providerSelect}
          value={selected}
          onChange={(event) => setSelected(event.target.value as SearchProviderId)}
        >
          {SEARCH_PROVIDER_IDS.map((id) => (
            <option key={id} value={id}>{SEARCH_PROVIDER_META[id].displayName}</option>
          ))}
        </select>

        <label className={styles.fieldLabel} htmlFor="search-key">API key</label>
        <div className={styles.inputGroup}>
          <div className={styles.keyInputWrapper}>
            <KeyRound size={14} className={styles.keyPrefixIcon} />
            <input
              id="search-key"
              className={styles.keyInput}
              type="password"
              value={value}
              onChange={(event) => setValue(event.target.value)}
              placeholder={`Paste ${meta.displayName} key…`}
              autoComplete="off"
              spellCheck={false}
            />
          </div>
        </div>
        <p className={styles.formHint}>
          {meta.transport === 'direct'
            ? 'Works directly from this browser.'
            : 'Needs the web relay or the run server: this provider does not allow browser calls.'}
          {' '}Get a key at {meta.signupUrl}
        </p>

        {error ? <p className={styles.errorBanner}>{error}</p> : null}

        <div className={styles.formActions}>
          <button className={styles.saveButton} type="submit" disabled={saving || !value.trim()}>
            {saving ? 'Saving…' : 'Save key'}
          </button>
        </div>
      </form>

      <label className={styles.fieldLabel} htmlFor="wiki-fallback">
        <input
          id="wiki-fallback"
          type="checkbox"
          checked={wikiFallback}
          onChange={(event) => {
            const next = event.target.checked;
            setWikiFallback(next);
            writeLegacyWikiFallback(next);
          }}
        />{' '}
        Allow Wikipedia as a fallback (encyclopedia results only)
      </label>
    </div>
  );
}
