import React from 'react';
import {
  Globe,
  MessageSquare,
  Languages,
  Type,
  Code2,
  Layers,
  BellRing,
} from 'lucide-react';
import type { BehaviourPrefs } from './types';
import { Toggle, OptionRow } from './ui';
import styles from '../SettingsPage.module.css';
import cc from './ControlCenter.module.css';

const SAMPLE_LINES = [
  'export async function runTask(id: string) {',
  '  return await executor.dispatch({ id, mode: "sandbox" });',
  '}',
];

export function ChatUXTab({
  behaviour,
  updateBehaviour,
}: {
  behaviour: BehaviourPrefs;
  updateBehaviour: (p: Partial<BehaviourPrefs>) => void;
}) {
  return (
    <div className={styles.section}>
      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Formatting preview</span>
        <div className={cc.panel}>
          <div className={cc.panelHeader}>
            <span className={cc.panelTitle}>Live code & density rendering</span>
            <span className={cc.monoMetric}>
              {behaviour.sendWithEnter ? 'Enter sends' : 'Ctrl/Cmd+Enter sends'}
              {' · '}
              {behaviour.compactMessages ? 'Compact' : 'Standard'}
            </span>
          </div>
          <div
            className={cc.previewGlassSurface}
            data-density={behaviour.compactMessages ? 'compact' : 'comfortable'}
          >
            <div className={cc.previewBubbleAssistant}>
              <span>
                {behaviour.markdownRendering
                  ? 'Rich Markdown enabled — formatted snippet:'
                  : 'Plain text output:'}
              </span>
              <div className={cc.previewCodeBlock} data-wrap={behaviour.codeWrap}>
                {behaviour.codeLineNumbers && (
                  <div className={cc.previewCodeGutter} aria-hidden="true">
                    {SAMPLE_LINES.map((_, idx) => (
                      <div key={idx}>{idx + 1}</div>
                    ))}
                  </div>
                )}
                <div>
                  {SAMPLE_LINES.map((line, idx) => (
                    <div key={idx}>{line}</div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Input</span>
        <OptionRow icon={Globe} label="Send with Enter" description="Enter sends. Shift + Enter starts a new line.">
          <Toggle on={behaviour.sendWithEnter} onToggle={() => updateBehaviour({ sendWithEnter: !behaviour.sendWithEnter })} />
        </OptionRow>

        <OptionRow icon={MessageSquare} label="Name chats automatically" description="Use the first message as the chat title.">
          <Toggle on={behaviour.autoTitle} onToggle={() => updateBehaviour({ autoTitle: !behaviour.autoTitle })} />
        </OptionRow>

        <OptionRow icon={Languages} label="Language" description="Language used for menus and labels.">
          <select
            className={styles.select}
            value={behaviour.locale}
            onChange={(e) => updateBehaviour({ locale: e.target.value })}
          >
            <option value="en">English (US)</option>
            <option value="es">Español</option>
            <option value="fr">Français</option>
            <option value="de">Deutsch</option>
            <option value="ja">日本語</option>
            <option value="zh">中文</option>
          </select>
        </OptionRow>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Formatting</span>
        <OptionRow icon={Type} label="Markdown" description="Show headings, lists, tables, and links as rich text.">
          <Toggle on={behaviour.markdownRendering} onToggle={() => updateBehaviour({ markdownRendering: !behaviour.markdownRendering })} />
        </OptionRow>

        <OptionRow icon={Code2} label="Code highlighting" description="Color code by language.">
          <Toggle on={behaviour.codeHighlighting} onToggle={() => updateBehaviour({ codeHighlighting: !behaviour.codeHighlighting })} />
        </OptionRow>

        <OptionRow icon={Code2} label="Line numbers" description="Show line numbers beside code blocks.">
          <Toggle on={behaviour.codeLineNumbers} onToggle={() => updateBehaviour({ codeLineNumbers: !behaviour.codeLineNumbers })} />
        </OptionRow>

        <OptionRow icon={Code2} label="Wrap long lines" description="Wrap code instead of scrolling sideways.">
          <Toggle on={behaviour.codeWrap} onToggle={() => updateBehaviour({ codeWrap: !behaviour.codeWrap })} />
        </OptionRow>

        <OptionRow icon={MessageSquare} label="Compact messages" description="Less space between messages, so more fits on screen.">
          <Toggle on={behaviour.compactMessages} onToggle={() => updateBehaviour({ compactMessages: !behaviour.compactMessages })} />
        </OptionRow>

        <OptionRow icon={Layers} label="Follow new output" description="Scroll along while a reply is still streaming.">
          <Toggle on={behaviour.autoScroll} onToggle={() => updateBehaviour({ autoScroll: !behaviour.autoScroll })} />
        </OptionRow>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Notifications</span>
        <OptionRow icon={BellRing} label="Desktop notifications" description="Get an alert when a long reply finishes.">
          <Toggle on={behaviour.enableNotifications} onToggle={() => updateBehaviour({ enableNotifications: !behaviour.enableNotifications })} />
        </OptionRow>
      </div>
    </div>
  );
}
