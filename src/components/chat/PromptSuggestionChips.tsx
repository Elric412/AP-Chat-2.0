import { useMemo } from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import { CornerDownRight, ListTree, Terminal } from 'lucide-react';
import { useAppStore } from '../../store';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import { EASE_OUT } from '../../lib/motion';
import styles from './PromptSuggestionChips.module.css';

export type SuggestionKind = 'reply' | 'action' | 'approval_sensitive';

export interface PromptSuggestion {
  text: string;
  kind: SuggestionKind;
  badge?: string;
}

interface PromptSuggestionChipsProps {
  onPick: (text: string) => void;
}

const MAX_SUGGESTIONS = 3;

function stripCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]+`/g, ' ');
}

function extractCodeBlocks(text: string): string[] {
  const blocks: string[] = [];
  const re = /```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    blocks.push(m[1].trim());
  }
  return blocks;
}

function hasProseQuestion(text: string): boolean {
  const prose = stripCodeBlocks(text).trim();
  if (!prose) return false;
  return /\?(?:\s|$|\n)/.test(prose);
}

function extractHeadings(text: string): string[] {
  const out: string[] = [];
  const prose = stripCodeBlocks(text);
  const re = /^#{1,3}\s+(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(prose)) !== null) {
    out.push(m[1].trim());
  }
  return out;
}

function extractListItems(text: string): string[] {
  const out: string[] = [];
  const prose = stripCodeBlocks(text);
  const re = /^\s*(?:[-*]|\d+\.)\s+(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(prose)) !== null) {
    out.push(m[1].trim());
  }
  return out;
}

function dedupSuggestions(items: PromptSuggestion[]): PromptSuggestion[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.text)) return false;
    seen.add(item.text);
    return true;
  });
}

export function deriveSuggestions(lastAssistantText: string): PromptSuggestion[] {
  const trimmed = lastAssistantText.trim();
  const suggestions: PromptSuggestion[] = [];
  if (!trimmed) {
    return [
      { text: 'What can you help me with?', kind: 'reply' },
      { text: 'Summarize the conversation.', kind: 'action' },
    ];
  }

  const codeBlocks = extractCodeBlocks(trimmed);
  const headings = extractHeadings(trimmed);
  const listItems = extractListItems(trimmed);
  const proseLower = stripCodeBlocks(trimmed).toLowerCase();

  if (codeBlocks.length > 0) {
    if (proseLower.includes('error') || proseLower.includes('bug') || proseLower.includes('fail')) {
      suggestions.push({ text: 'How do I fix this error?', kind: 'reply' });
    }
    suggestions.push({ text: 'Explain what this code does step by step.', kind: 'reply' });
    suggestions.push({ text: 'Check this code for edge cases.', kind: 'action' });
    suggestions.push({
      text: 'Run this code and show the output.',
      kind: 'approval_sensitive',
      badge: 'Runs code',
    });
  }

  if (hasProseQuestion(trimmed)) {
    suggestions.push({ text: 'Yes, go ahead.', kind: 'reply' });
    suggestions.push({ text: 'Try a different approach.', kind: 'reply' });
  }

  if (listItems.length >= 2) {
    const cleanItem = listItems[0].replace(/[*_`]/g, '').slice(0, 36).trim();
    if (cleanItem) {
      suggestions.push({ text: `Elaborate on "${cleanItem}".`, kind: 'action' });
    }
  }

  if (headings.length >= 2) {
    const cleanHeading = headings[0].replace(/[*_`]/g, '').slice(0, 36).trim();
    if (cleanHeading) {
      suggestions.push({ text: `Go deeper on "${cleanHeading}".`, kind: 'action' });
    }
  }

  if (proseLower.includes('trade-off') || proseLower.includes('tradeoff') || proseLower.includes('pros and cons')) {
    suggestions.push({ text: 'Compare alternatives in a table.', kind: 'action' });
  }
  if (proseLower.includes('next step') || proseLower.includes('todo') || proseLower.includes('action item')) {
    suggestions.push({ text: 'Turn this into a concrete plan.', kind: 'action' });
  }

  if (trimmed.length > 480) {
    suggestions.push({ text: 'Summarize the key points in 3 bullets.', kind: 'action' });
  }

  if (suggestions.length < 2) {
    suggestions.push({ text: 'Give a concrete example.', kind: 'reply' });
    suggestions.push({ text: 'Explain in more detail.', kind: 'reply' });
  }

  return dedupSuggestions(suggestions).slice(0, MAX_SUGGESTIONS);
}

function SuggestionIcon({ kind }: { kind: SuggestionKind }) {
  if (kind === 'approval_sensitive') {
    return <Terminal size={13} className={styles.icon} aria-hidden="true" />;
  }
  if (kind === 'action') {
    return <ListTree size={13} className={styles.icon} aria-hidden="true" />;
  }
  return <CornerDownRight size={13} className={styles.icon} aria-hidden="true" />;
}

export function PromptSuggestionChips({ onPick }: PromptSuggestionChipsProps): JSX.Element | null {
  const reduced = useReducedMotion();
  const branch = useAppStore((s) => s.getActiveBranchMessages());
  const lastAssistant = useMemo(() => {
    for (let i = branch.length - 1; i >= 0; i--) {
      const m = branch[i];
      if (m.role === 'assistant') {
        return (m.content || [])
          .filter((p) => p && p.type === 'text')
          .map((p) => (p as { type: 'text'; text: string }).text)
          .join('\n');
      }
    }
    return '';
  }, [branch]);

  if (branch.length === 0) return null;
  const last = branch[branch.length - 1];
  if (last?.role !== 'assistant') return null;
  if (last.status === 'streaming') return null;

  const suggestions = deriveSuggestions(lastAssistant);
  if (suggestions.length === 0) return null;

  return (
    <motion.div
      className={styles.root}
        role="group"
        aria-label="Suggested next prompts"
        initial={reduced ? false : { opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.18, ease: EASE_OUT }}
      >
        {suggestions.map((item) => {
          const btn = (
            <button
              key={item.text}
              type="button"
              className={styles.chip}
              data-kind={item.kind}
              onClick={() => onPick(item.text)}
              aria-label={
                item.kind === 'approval_sensitive'
                  ? `${item.text} (Executable operation)`
                  : item.text
              }
            >
              <SuggestionIcon kind={item.kind} />
              <span className={styles.label}>{item.text}</span>
              {item.badge && <span className={styles.badge}>{item.badge}</span>}
            </button>
          );

          if (item.kind === 'approval_sensitive') {
            return (
              <Tooltip key={item.text}>
                <TooltipTrigger asChild>{btn}</TooltipTrigger>
                <TooltipContent side="top">
                  Inserts a prompt that requests running code or tools
                </TooltipContent>
              </Tooltip>
            );
          }

          return btn;
        })}
      </motion.div>
  );
}