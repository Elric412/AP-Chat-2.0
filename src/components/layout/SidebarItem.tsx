import { memo, useCallback, useState, useRef, useEffect, type MouseEvent, type KeyboardEvent } from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import { X, MessageSquare, Check, Pin, Download } from 'lucide-react';
import type { Conversation } from '../../types/conversations';
import { useAppStore } from '../../store';
import { getMessagesByConversation } from '../../db/messages-repo';
import { getAnimSpeedProfile } from '../../lib/motion';
import { preloadChatTranscript } from '../../lib/route-preload';
import styles from './SidebarItem.module.css';

function ActiveIndicator(): JSX.Element {
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();
  const isInstant = Boolean(reduced) || animSpeed === 'instant';
  const motionProfile = getAnimSpeedProfile(animSpeed);
  return (
    <motion.span
      layoutId="sidebar-active-indicator"
      className={styles.activeIndicator}
      transition={isInstant ? { duration: 0.001 } : motionProfile.spring}
      aria-hidden="true"
    />
  );
}

interface SidebarItemProps {
  conversation: Conversation;
  isActive: boolean;
  onClick: (id: string) => void;
  onDelete: (id: string) => void;
  isPinned?: boolean;
  onTogglePin?: (id: string) => void;
  /** Collapsed-rail rendering: icon only, named by its accessible label. */
  compact?: boolean;
}

export const SidebarItem = memo(function SidebarItem({
  conversation,
  isActive,
  onClick,
  onDelete,
  isPinned = false,
  onTogglePin,
  compact = false,
}: SidebarItemProps): JSX.Element {
  const [editing, setEditing] = useState(false);
  const [editValue, setEditValue] = useState(conversation.title);
  const [pressed, setPressed] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const handleClick = useCallback(() => {
    if (!editing) onClick(conversation.id);
  }, [conversation.id, onClick, editing]);

  const handleDelete = useCallback((e: MouseEvent) => {
    e.stopPropagation();
    if (!window.confirm(`Delete "${conversation.title}"? This cannot be undone.`)) return;
    onDelete(conversation.id);
  }, [conversation.id, conversation.title, onDelete]);

  const handleTogglePin = useCallback((e: MouseEvent) => {
    e.stopPropagation();
    if (onTogglePin) onTogglePin(conversation.id);
  }, [conversation.id, onTogglePin]);

  const handleExportMarkdown = useCallback(async (e: MouseEvent) => {
    e.stopPropagation();
    const { addToast } = useAppStore.getState();
    try {
      const allMsgs = await getMessagesByConversation(conversation.id);
      const messages = allMsgs.sort((a, b) => a.timestamp - b.timestamp);
      let mdContent = `# ${conversation.title}\n\n`;
      mdContent += `*Exported on ${new Date().toLocaleString()}*\n\n---\n\n`;
      for (const msg of messages) {
        const roleName = msg.role === 'user' ? '👤 User' : '🤖 Assistant';
        const timestamp = new Date(msg.timestamp).toLocaleTimeString();
        mdContent += `### ${roleName} (${timestamp})\n\n`;
        for (const block of msg.content) {
          if (block.type === 'text') {
            mdContent += `${block.text}\n\n`;
          }
        }
        mdContent += `---\n\n`;
      }

      const blob = new Blob([mdContent], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${conversation.title.replace(/[^a-zA-Z0-9-_ ]/g, '').trim() || 'chat'}.md`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      addToast({
        type: 'success',
        title: 'Exported Chat',
        description: 'Saved conversation as Markdown.',
        duration: 2500,
        dismissible: true
      });
    } catch {
      addToast({
        type: 'error',
        title: 'Export Failed',
        description: 'Unable to export messages.',
        duration: 3000,
        dismissible: true
      });
    }
  }, [conversation]);

  const handleDoubleClick = useCallback((e: MouseEvent) => {
    e.stopPropagation();
    setEditValue(conversation.title);
    setEditing(true);
  }, [conversation.title]);

  const commitRename = useCallback(() => {
    const trimmed = editValue.trim();
    if (trimmed && trimmed !== conversation.title) {
      useAppStore.getState().updateConversation(conversation.id, { title: trimmed });
    }
    setEditing(false);
  }, [editValue, conversation.id, conversation.title]);

  const handleInputKeyDown = useCallback((e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      commitRename();
    } else if (e.key === 'Escape') {
      setEditing(false);
    }
  }, [commitRename]);

  useEffect(() => {
    if (editing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editing]);

  const handleKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      if (!editing && e.target === e.currentTarget) {
        e.preventDefault();
        onClick(conversation.id);
      }
    }
  }, [conversation.id, onClick, editing]);

  if (compact) {
    return (
      <button
        type="button"
        className={styles.sidebarItem}
        data-compact="true"
        data-active={isActive}
        data-pressed={pressed || undefined}
        onPointerEnter={preloadChatTranscript}
        onFocus={preloadChatTranscript}
        onPointerDown={(e) => {
          preloadChatTranscript();
          if (e.pointerType === 'mouse' && e.button !== 0) return;
          setPressed(true);
        }}
        onPointerUp={() => setPressed(false)}
        onPointerLeave={() => setPressed(false)}
        onPointerCancel={() => setPressed(false)}
        onBlur={() => setPressed(false)}
        onClick={handleClick}
        aria-current={isActive ? 'page' : undefined}
        aria-label={conversation.title}
        title={conversation.title}
      >
        <MessageSquare size={15} className={styles.chatIcon} aria-hidden="true" />
      </button>
    );
  }

  return (
    <div
      className={styles.sidebarItem}
      data-active={isActive}
      data-pressed={pressed && !editing ? 'true' : undefined}
      onPointerEnter={preloadChatTranscript}
      onFocus={preloadChatTranscript}
      onPointerDown={(e) => {
        preloadChatTranscript();
        if (editing || (e.pointerType === 'mouse' && e.button !== 0)) return;
        if ((e.target as HTMLElement).closest('button')) return;
        setPressed(true);
      }}
      onPointerUp={() => setPressed(false)}
      onPointerLeave={() => setPressed(false)}
      onPointerCancel={() => setPressed(false)}
      onBlur={() => setPressed(false)}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
      tabIndex={0}
      role="button"
      aria-pressed={isActive}
      title={editing ? undefined : `${conversation.title} (Double-click to rename)`}
    >
      {isActive && <ActiveIndicator />}
      <MessageSquare size={13} className={styles.chatIcon} aria-hidden="true" />

      {editing ? (
        <div className={styles.editWrap} onClick={(e) => e.stopPropagation()}>
          <input
            ref={inputRef}
            className={styles.editInput}
            value={editValue}
            onChange={(e) => setEditValue(e.target.value)}
            onKeyDown={handleInputKeyDown}
            onBlur={commitRename}
            maxLength={120}
            aria-label="Rename conversation"
          />
          <button
            className={styles.confirmBtn}
            onClick={(e) => { e.stopPropagation(); commitRename(); }}
            type="button"
            aria-label="Confirm rename"
          >
            <Check size={12} aria-hidden="true" />
          </button>
        </div>
      ) : (
        <span className={styles.title}>{conversation.title}</span>
      )}

      {!editing && (
        <div className={styles.actionsWrap}>
          {isPinned && (
            <button
              className={`${styles.actionBtn} ${styles.pinnedActive}`}
              onClick={handleTogglePin}
              type="button"
              title="Unpin chat"
            >
              <Pin size={11} fill="currentColor" />
            </button>
          )}

          {!isPinned && onTogglePin && (
            <button
              className={styles.actionBtn}
              onClick={handleTogglePin}
              type="button"
              title="Pin chat"
            >
              <Pin size={11} />
            </button>
          )}

          <button
            className={styles.actionBtn}
            onClick={handleExportMarkdown}
            type="button"
            title="Export as Markdown (.md)"
          >
            <Download size={11} />
          </button>

          <button
            className={styles.deleteButton}
            onClick={handleDelete}
            type="button"
            aria-label={`Delete ${conversation.title}`}
            title="Delete chat"
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
});
