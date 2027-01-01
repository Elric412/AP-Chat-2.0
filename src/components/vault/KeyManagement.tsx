import { useState, useRef, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Plus, Trash2, Key, ShieldCheck, RefreshCw, Eye, EyeOff, AlertCircle, Sparkles, ExternalLink } from 'lucide-react';
import { useAppStore } from '../../store';
import { useServerGeminiConfigured } from '../../hooks/use-available-providers';
import { PROVIDER_META } from '../../constants/provider-meta';
import { validateApiKeyInput } from '../../lib/api-key-validation';
import { PROVIDER_IDS, type ProviderId } from '../../types/models';
import { ProviderIcon } from '../models/ProviderIcon';
import { Spinner } from '../shared/Spinner';
import styles from './KeyManagement.module.css';

const PROVIDER_LIST = Object.entries(PROVIDER_META) as [ProviderId, typeof PROVIDER_META[ProviderId]][];
const AI_STUDIO_KEY_URL = 'https://aistudio.google.com/apikey';

export function KeyManagement({ showHeader = false }: { showHeader?: boolean }): JSX.Element {
  const [searchParams] = useSearchParams();
  const providerParam = searchParams.get('provider') as ProviderId | null;
  const initialProvider = (providerParam && providerParam in PROVIDER_META) ? providerParam : PROVIDER_IDS.openai;

  const keyRecords = useAppStore((s) => s.keyRecords);
  const addKey = useAppStore((s) => s.addKey);
  const removeKey = useAppStore((s) => s.removeKey);
  const verifyKey = useAppStore((s) => s.verifyKey);
  const verifyingKey = useAppStore((s) => s.verifyingKey);
  const addToast = useAppStore((s) => s.addToast);
  const serverGeminiConfigured = useServerGeminiConfigured();

  const [showAddForm, setShowAddForm] = useState(Boolean(providerParam && providerParam in PROVIDER_META));
  const [showKeyPassword, setShowKeyPassword] = useState(false);
  const [selectedProvider, setSelectedProvider] = useState<ProviderId>(initialProvider);
  const [keyValue, setKeyValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const keyInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (providerParam && providerParam in PROVIDER_META) {
      setSelectedProvider(providerParam);
      setShowAddForm(true);
      setTimeout(() => keyInputRef.current?.focus(), 80);
    }
  }, [providerParam]);

  const configuredProviders = new Set(keyRecords.map((r) => r.providerId));
  const hasPersonalGoogleKey = configuredProviders.has(PROVIDER_IDS.google);

  const openGoogleKeyForm = (): void => {
    setSelectedProvider(PROVIDER_IDS.google);
    setValidationError(null);
    setShowAddForm(true);
    setTimeout(() => keyInputRef.current?.focus(), 80);
  };

  const unconfiguredProviders = PROVIDER_LIST.filter(
    ([id]) => !configuredProviders.has(id)
  );

  const handleAddKey = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setValidationError(null);

    const validation = validateApiKeyInput(keyValue, selectedProvider);
    const meta = PROVIDER_META[selectedProvider];

    if (!validation.valid) {
      setValidationError(validation.error ?? 'Invalid API key');
      return;
    }

    setSaving(true);
    try {
      await addKey(selectedProvider, validation.sanitizedKey);
      setKeyValue('');
      setShowAddForm(false);
      setShowKeyPassword(false);

      addToast({
        type: 'info',
        title: `Verifying ${meta.displayName} key…`,
        description: 'Connecting to provider to validate your API key.',
        dismissible: true,
      });

      const result = await verifyKey(selectedProvider);

      if (result === 'healthy') {
        addToast({
          type: 'success',
          title: `${meta.displayName} connected successfully`,
          description: 'API key is valid and working.',
          dismissible: true,
        });
      } else {
        addToast({
          type: 'error',
          title: `${meta.displayName} key invalid`,
          description: 'Could not authenticate with this API key. Please check it and try again.',
          dismissible: true,
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to encrypt and store key';
      setValidationError(message);
    } finally {
      setSaving(false);
    }
  };

  const handleVerifyKey = async (providerId: ProviderId): Promise<void> => {
    const meta = PROVIDER_META[providerId];
    const result = await verifyKey(providerId);

    if (result === 'healthy') {
      addToast({
        type: 'success',
        title: `${meta.displayName} connected`,
        description: 'API key verified successfully.',
        dismissible: true,
      });
    } else {
      addToast({
        type: 'error',
        title: `${meta.displayName} verification failed`,
        description: 'API key is invalid or expired. Please replace it.',
        dismissible: true,
      });
    }
  };

  const handleRemoveKey = async (providerId: ProviderId): Promise<void> => {
    const meta = PROVIDER_META[providerId];
    if (!window.confirm(`Remove ${meta.displayName} API key? This cannot be undone.`)) return;
    await removeKey(providerId);
    addToast({
      type: 'info',
      title: `${meta.displayName} key removed`,
      dismissible: true,
    });
  };

  return (
    <div className={styles.container}>
      {showHeader && (
        <div className={styles.headerRow}>
          <div>
            <h2 className={styles.sectionTitle}>API Keys</h2>
            <p className={styles.sectionDescription}>
              Keys are auto-encrypted on this device with AES-256-GCM and never leave your browser.
            </p>
          </div>
        </div>
      )}

      <div className={styles.providerList}>
        {(serverGeminiConfigured || !hasPersonalGoogleKey) && (
          <div className={styles.freeTierCard}>
            <div className={styles.providerLeft}>
              <div className={styles.providerIconBadge}>
                <ProviderIcon providerId={PROVIDER_IDS.google} size={15} />
              </div>
              <div className={styles.providerInfo}>
                <div className={styles.providerTitleRow}>
                  <span className={styles.providerName}>Google AI Studio (Free Tier)</span>
                  <span
                    className={styles.statusBadge}
                    data-status={serverGeminiConfigured ? 'healthy' : 'cooldown'}
                  >
                    {serverGeminiConfigured ? (
                      <ShieldCheck size={12} className={styles.statusIcon} />
                    ) : (
                      <Sparkles size={11} className={styles.statusIcon} />
                    )}
                    {serverGeminiConfigured
                      ? hasPersonalGoogleKey
                        ? 'Backup active'
                        : 'Active by default'
                      : 'Free key'}
                  </span>
                </div>
                <span className={styles.emptySubtitle}>
                  {serverGeminiConfigured
                    ? 'Shared Gemini free-tier access is active on this server. Try Gemini models immediately or add your own key.'
                    : 'Get a free Gemini API key in Google AI Studio to try Gemini models at no cost.'}
                </span>
              </div>
            </div>

            <div className={styles.freeTierActions}>
              <a
                href={AI_STUDIO_KEY_URL}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.secondaryButton}
              >
                <span>Get free key</span>
                <ExternalLink size={12} aria-hidden="true" />
              </a>
              {!hasPersonalGoogleKey && !showAddForm && (
                <button
                  type="button"
                  className={styles.secondaryButton}
                  onClick={openGoogleKeyForm}
                >
                  {serverGeminiConfigured ? 'Use personal key' : 'Add Google key'}
                </button>
              )}
            </div>
          </div>
        )}

        {keyRecords.length === 0 && !showAddForm && !serverGeminiConfigured && (
          <div className={styles.emptyStateCard}>
            <div className={styles.emptyIconBox}>
              <Key size={18} />
            </div>
            <div className={styles.emptyContent}>
              <span className={styles.emptyTitle}>No API keys configured</span>
              <span className={styles.emptySubtitle}>
                Add your API keys to unlock frontier models from OpenAI, Anthropic, OpenRouter, and more.
              </span>
            </div>
          </div>
        )}

        {keyRecords.map((record) => {
          const meta = PROVIDER_META[record.providerId];
          const isVerifying = verifyingKey === record.providerId;
          return (
            <div key={record.providerId} className={styles.providerRow}>
              <div className={styles.providerLeft}>
                <div
                  className={styles.providerIconBadge}
                  style={{
                    backgroundColor: `var(${meta.colorVar})18`,
                    color: `var(${meta.colorVar})`,
                  }}
                >
                  <ProviderIcon providerId={record.providerId} size={15} />
                </div>
                <div className={styles.providerInfo}>
                  <div className={styles.providerTitleRow}>
                    <span className={styles.providerName}>{meta.displayName}</span>
                    <span className={styles.providerIdBadge}>{record.providerId}</span>
                  </div>
                  <span className={styles.keyHint}>{record.displayHint}</span>
                </div>
              </div>

              <div className={styles.providerRight}>
                <span className={styles.statusBadge} data-status={record.healthStatus}>
                  {record.healthStatus === 'healthy' ? (
                    <ShieldCheck size={12} className={styles.statusIcon} />
                  ) : record.healthStatus === 'unverified' ? (
                    <Sparkles size={11} className={styles.statusIcon} />
                  ) : (
                    <AlertCircle size={11} className={styles.statusIcon} />
                  )}
                  {record.healthStatus}
                </span>

                <div className={styles.actions}>
                  <button
                    className={styles.actionButton}
                    data-variant="verify"
                    onClick={() => handleVerifyKey(record.providerId)}
                    disabled={isVerifying}
                    aria-label={`Verify ${meta.displayName} key`}
                    title="Verify API key"
                    type="button"
                  >
                    {isVerifying ? <Spinner size={13} /> : <RefreshCw size={13} aria-hidden="true" />}
                  </button>
                  <button
                    className={styles.actionButton}
                    data-variant="danger"
                    onClick={() => handleRemoveKey(record.providerId)}
                    aria-label={`Remove ${meta.displayName} key`}
                    title="Remove API key"
                    type="button"
                  >
                    <Trash2 size={13} aria-hidden="true" />
                  </button>
                </div>
              </div>
            </div>
          );
        })}

        {showAddForm ? (
          <form className={styles.addKeyForm} onSubmit={handleAddKey}>
            <div className={styles.formTopBar}>
              <span className={styles.formTitle}>Add API Key</span>
              <span className={styles.formHint}>Encrypted locally via Web Crypto API</span>
            </div>

            <div className={styles.inputGroup}>
              <label className={styles.fieldLabel} htmlFor="provider-select">Provider</label>
              <div className={styles.selectWrapper}>
                <div className={styles.selectIconBadge}>
                  <ProviderIcon providerId={selectedProvider} size={15} />
                </div>
                <select
                  id="provider-select"
                  className={styles.providerSelect}
                  value={selectedProvider}
                  onChange={(e) => {
                    setSelectedProvider(e.target.value as ProviderId);
                    setValidationError(null);
                  }}
                >
                  {unconfiguredProviders.map(([id, meta]) => (
                    <option key={id} value={id}>{meta.displayName}</option>
                  ))}
                  {PROVIDER_LIST.filter(([id]) => configuredProviders.has(id)).map(([id, meta]) => (
                    <option key={id} value={id}>{meta.displayName} (replace existing key)</option>
                  ))}
                </select>
              </div>
            </div>

            <div className={styles.inputGroup}>
              <label className={styles.fieldLabel} htmlFor="api-key-input">API Key</label>
              <div className={styles.keyInputWrapper}>
                <Key size={14} className={styles.keyPrefixIcon} />
                <input
                  id="api-key-input"
                  ref={keyInputRef}
                  type={showKeyPassword ? 'text' : 'password'}
                  className={styles.keyInput}
                  data-error={!!validationError}
                  value={keyValue}
                  onChange={(e) => { setKeyValue(e.target.value); setValidationError(null); }}
                  placeholder={`Paste ${PROVIDER_META[selectedProvider].displayName} API key…`}
                  autoComplete="off"
                  disabled={saving}
                  aria-label="API key"
                />
                <button
                  type="button"
                  className={styles.toggleVisibilityBtn}
                  onClick={() => setShowKeyPassword((v) => !v)}
                  title={showKeyPassword ? 'Hide key' : 'Show key'}
                  tabIndex={-1}
                >
                  {showKeyPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
              {selectedProvider === PROVIDER_IDS.google && (
                <div className={styles.providerHelpRow}>
                  <span>Create a free Gemini API key from Google AI Studio.</span>
                  <a
                    href={AI_STUDIO_KEY_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={styles.providerHelpLink}
                  >
                    <span>Open AI Studio</span>
                    <ExternalLink size={11} aria-hidden="true" />
                  </a>
                </div>
              )}
              {validationError && (
                <div className={styles.errorBanner}>
                  <AlertCircle size={12} />
                  <span>{validationError}</span>
                </div>
              )}
            </div>

            <div className={styles.formActions}>
              <button
                type="button"
                className={styles.cancelButton}
                onClick={() => { setShowAddForm(false); setKeyValue(''); setValidationError(null); setShowKeyPassword(false); }}
              >
                Cancel
              </button>
              <button
                type="submit"
                className={styles.saveButton}
                disabled={!keyValue || saving}
              >
                {saving ? <Spinner size={13} /> : <ShieldCheck size={14} />}
                Encrypt &amp; Save
              </button>
            </div>
          </form>
        ) : (
          <button
            className={styles.addButton}
            onClick={() => setShowAddForm(true)}
            type="button"
          >
            <Plus size={15} aria-hidden="true" />
            Add API Key
          </button>
        )}
      </div>
    </div>
  );
}
