/**
 * StreamTimeline.tsx
 *
 * Implements the linear, interleaved chronological execution stream UI
 * matching the user's uploaded screenshots.
 *
 * Renders:
 * - ⬡ Think · <summary> (accordion expand/collapse)
 * - ✦ Tool call · <tool_name> · <args>
 * - # <Action Title> · <sub_args> [Status Badge] + [Inner output box]
 * - 🗎 Context injection · <source>
 * - Interleaved Markdown text paragraphs
 * - Action footer (copy, thumbs up/down, retry)
 */

import React, { useState, useMemo } from 'react';
import {
  Check,
  Copy,
  FileText,
  Eye,
  Code2,
  FileCode,
  Package,
  Download,
} from 'lucide-react';
import type { MessageNode, StreamBlock } from '../../types/messages';
import type { StructuredSource } from '../../lib/citations';
import { buildStreamTimeline } from '../../engine/timeline-builder';
import { presentTool } from '../../tools/presenters';
import { MessageContent } from './MessageContent';
import { useAppStore } from '../../store';
import {
  FileEditIcon,
  FileReadIcon,
  InspectBracketsIcon,
  PackageCubeIcon,
  SkillLoadIcon,
  TerminalPromptIcon,
  ThinkingAtomIcon,
  ToolSparkleIcon,
  WebGlobeIcon,
} from '../execution/StatusIcons';
import styles from './StreamTimeline.module.css';

interface StreamTimelineProps {
  message: MessageNode;
  isStreaming?: boolean;
  onApproveToolCall?: (toolCallId: string) => void;
  onDenyToolCall?: (toolCallId: string) => void;
  onRegenerate?: (messageId: string) => void;
  /** The event timeline already owns tool activity for this message. */
  suppressToolBlocks?: boolean;
  /** The event timeline already displays unified thinking inside the status log. */
  suppressThinkBlocks?: boolean;
  /** Structured sources extracted for this message (for inline citation chips). */
  sources?: readonly StructuredSource[];
}

/** Safe reasoning status label that avoids exposing raw model chain-of-thought. */
function safeReasoningLabel(isRunning: boolean): string {
  return isRunning ? 'Evaluating task requirements' : 'Reviewed task requirements';
}

function inlineToolGlyph(name: string) {
  switch (name) {
    case 'read_file':
    case 'view_file':
    case 'read_spill':
    case 'list_files':
      return FileReadIcon;
    case 'write_file':
    case 'edit_file':
      return FileEditIcon;
    case 'skill_load':
    case 'load_skill':
    case 'run_skill_script':
      return SkillLoadIcon;
    case 'run_shell':
    case 'run_code':
      return TerminalPromptIcon;
    case 'install_package':
      return PackageCubeIcon;
    case 'web_search':
    case 'web_open':
    case 'web_find':
    case 'web_plan':
    case 'web_research':
      return WebGlobeIcon;
    case 'research_inspect':
    case 'research_continue':
    case 'research_control':
    case 'memory_search':
    case 'memory_write':
      return InspectBracketsIcon;
    default:
      return ToolSparkleIcon;
  }
}

function StreamThinkItem({
  block,
  isStreaming,
}: {
  block: Extract<StreamBlock, { type: 'think' }>;
  isStreaming?: boolean;
}): JSX.Element {
  const isRunning = Boolean(isStreaming && block.status === 'running');
  const label = safeReasoningLabel(isRunning);

  return (
    <div className={styles.thinkItem}>
      <div
        className={styles.thinkHeader}
        aria-label={isRunning ? `Working: ${label}` : label}
      >
        <span className={`${styles.thinkIcon}${isRunning ? ` ${styles.thinkPulse}` : ''}`}>
          <ThinkingAtomIcon size={15} />
        </span>
        <span className={styles.thinkLabel}>{label}</span>
      </div>
    </div>
  );
}

/** Single Tool Call Line or Action Card */
function StreamToolItem({
  block,
  onApprove,
  onDeny,
}: {
  block: Extract<StreamBlock, { type: 'tool_call' }>;
  onApprove?: (id: string) => void;
  onDeny?: (id: string) => void;
}): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const [showCode, setShowCode] = useState(false);
  const [fileCopied, setFileCopied] = useState(false);

  const setCanvasOpen = useAppStore((s) => s.setCanvasOpen);
  const setActiveArtifact = useAppStore((s) => s.setActiveArtifact);
  const setSpillModalTarget = useAppStore((s) => s.setSpillModalTarget);

  const name = block.toolName || 'tool';
  const isPendingApproval = block.status === 'pending_approval';
  const isRunning = block.status === 'executing';
  const isFailed = block.status === 'failed';
  const hasOutput = Boolean(block.output || block.error);

  const parsedArgs = useMemo<Record<string, unknown>>(() => {
    try {
      return typeof block.arguments === 'string'
        ? (JSON.parse(block.arguments) as Record<string, unknown>)
        : (block.arguments || {});
    } catch {
      return {};
    }
  }, [block.arguments]);

  // One presenter per tool decides the title and summary; the renderer below
  // keys off the card kind instead of guessing from the tool name.
  const card = useMemo(
    () => presentTool(name, parsedArgs, typeof block.output === 'string' ? block.output : undefined),
    [name, parsedArgs, block.output],
  );
  const argsSummary = card.subtitle;

  const filePath = String(parsedArgs.path || parsedArgs.filename || '');
  const fileContent = typeof parsedArgs.content === 'string' ? parsedArgs.content : '';
  const isWriteFile = name === 'write_file' && Boolean(filePath);

  const handleOpenCanvas = () => {
    const { artifacts, activeConversationId, upsertSandboxArtifact } = useAppStore.getState();
    // Look up existing artifact
    for (const a of artifacts.values()) {
      if (a.sandboxPath === filePath || a.title === filePath) {
        setActiveArtifact(a.id);
        setCanvasOpen(true);
        return;
      }
    }
    // Or if content is present, activate
    if (activeConversationId && fileContent) {
      const artId = upsertSandboxArtifact({
        conversationId: activeConversationId,
        messageNodeId: block.id,
        path: filePath,
        content: fileContent,
        type: filePath.endsWith('.html') ? 'html' : filePath.endsWith('.svg') ? 'svg' : 'code',
        language: filePath.split('.').pop(),
        activate: true,
      });
      if (artId) {
        setActiveArtifact(artId);
      }
    }
    setCanvasOpen(true);
  };

  const handleCopyFileCode = async () => {
    if (!fileContent) return;
    try {
      await navigator.clipboard.writeText(fileContent);
      setFileCopied(true);
      setTimeout(() => setFileCopied(false), 2000);
    } catch { /* noop */ }
  };

  const handleDownloadFile = () => {
    if (!fileContent && !filePath) return;
    const filename = filePath.split('/').pop() || 'sandbox-file.txt';
    const blob = new Blob([fileContent || String(block.output || '')], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  // If this is a file writing operation, render a dedicated Agency-Grade Sandbox File Card
  if (isWriteFile) {
    const ext = filePath.split('.').pop()?.toLowerCase() || 'txt';
    const displayFilename = filePath.split('/').pop() || filePath;
    const dirPath = filePath.includes('/') ? filePath.substring(0, filePath.lastIndexOf('/')) : '';

    return (
      <div className={styles.sandboxFileCard}>
        <div className={styles.sandboxFileHeader}>
          <div className={styles.sandboxFileInfo}>
            <span className={styles.sandboxFileIcon}>
              <FileCode size={16} />
            </span>
            <div className={styles.sandboxFileMeta}>
              <div className={styles.sandboxFileTitleRow}>
                <span className={styles.sandboxFileName}>{displayFilename}</span>
                <span className={styles.sandboxFileBadge}>{ext}</span>
              </div>
              {dirPath && <span className={styles.sandboxFileDir}>{dirPath}/</span>}
            </div>
          </div>

          <div className={styles.sandboxFileActions}>
            <button
              type="button"
              className={`${styles.fileBtn} ${styles.fileBtnPrimary}`}
              onClick={handleOpenCanvas}
              title="Preview in Canvas"
            >
              <Eye size={13} />
              <span>Preview</span>
            </button>
            {fileContent && (
              <button
                type="button"
                className={styles.fileBtn}
                onClick={() => setShowCode(!showCode)}
                title="Toggle Code View"
              >
                <Code2 size={13} />
                <span>{showCode ? 'Hide' : 'Code'}</span>
              </button>
            )}
            {fileContent && (
              <button
                type="button"
                className={styles.fileBtn}
                onClick={handleCopyFileCode}
                title="Copy File Code"
              >
                {fileCopied ? <Check size={13} /> : <Copy size={13} />}
                <span>{fileCopied ? 'Copied' : 'Copy'}</span>
              </button>
            )}
            <button
              type="button"
              className={styles.fileBtn}
              onClick={handleDownloadFile}
              title="Download File"
            >
              <Download size={13} />
              <span>Save</span>
            </button>
          </div>
        </div>

        {showCode && fileContent && (
          <pre className={styles.sandboxCodeArea}>
            <code>{fileContent}</code>
          </pre>
        )}
      </div>
    );
  }

  // If this is a complex tool / execution (e.g. plugin, command, script, approval needed, or has output):
  // Render as the `# Action Title · sub_args` Card matching screenshot!
  const isMajorAction =
    isPendingApproval ||
    hasOutput ||
    card.kind !== 'generic' ||
    card.spilled !== null;

  if (!isMajorAction) {
    const InlineIcon = inlineToolGlyph(name);
    // Lightweight inline tool call: `<sparkle> Tool call · cordis_inspect_list · {}`
    return (
      <button
        type="button"
        className={styles.toolCallLine}
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className={styles.toolCallIcon} aria-hidden="true">
          <InlineIcon size={15} />
        </span>
        <span className={styles.toolCallPrefix}>Tool call</span>
        <span className={styles.dot} aria-hidden="true">·</span>
        <span className={styles.toolCallName}>{name}</span>
        {argsSummary && (
          <>
            <span className={styles.dot} aria-hidden="true">·</span>
            <span className={styles.toolCallArgs}>{argsSummary}</span>
          </>
        )}
      </button>
    );
  }

  // Action card matching: `# 运行 Cordis 插件 · snake-7 · pkg-8  [待审批]`
  return (
    <div className={styles.actionCard}>
      <div className={styles.actionCardHeader}>
        <div className={styles.actionCardTitleGroup}>
          <span className={styles.actionHash}>#</span>
          <span className={styles.actionTitle}>{card.title}</span>
          <span className={styles.actionSub}>· {argsSummary}</span>
        </div>

        {/* Status Badge */}
        {isPendingApproval ? (
          <span className={`${styles.statusBadge} ${styles.statusApproval}`}>
            Awaiting approval
          </span>
        ) : isRunning ? (
          <span className={`${styles.statusBadge} ${styles.statusRunning}`}>
            Running
          </span>
        ) : isFailed ? (
          <span className={`${styles.statusBadge} ${styles.statusFailed}`}>
            Failed
          </span>
        ) : (
          <span className={`${styles.statusBadge} ${styles.statusCompleted}`}>
            Completed
          </span>
        )}
      </div>

      {/* Inner Box for Output / Status Message / Approval */}
      {(hasOutput || isPendingApproval) && (
        <div className={styles.actionCardBody}>
          {card.spilled && (
            <div className={styles.spillNotice}>
              <div className={styles.spillText}>
                <Package size={14} aria-hidden="true" />
                <span>Output spilled: {card.spilled.chars.toLocaleString()} chars preserved in storage.</span>
              </div>
              <button
                type="button"
                className={`${styles.fileBtn} ${styles.spillBtn}`}
                onClick={() => setSpillModalTarget({ id: card.spilled!.id, chars: card.spilled!.chars, toolName: name })}
              >
                <Eye size={12} aria-hidden="true" />
                <span>View Full Output</span>
              </button>
            </div>
          )}

          {isPendingApproval && !block.output ? (
            <div>
              <div>{`${name} is awaiting user approval.`}</div>
              <div className={styles.approvalButtonGroup}>
                <button
                  type="button"
                  className={styles.approveBtn}
                  onClick={() => onApprove?.(block.id)}
                >
                  Approve
                </button>
                <button
                  type="button"
                  className={styles.denyBtn}
                  onClick={() => onDeny?.(block.id)}
                >
                  Deny
                </button>
              </div>
            </div>
          ) : (
            <div>
              {typeof block.output === 'object'
                ? JSON.stringify(block.output, null, 2)
                : block.output || block.error}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Single Context Injection Item */
function StreamContextItem({ block }: { block: Extract<StreamBlock, { type: 'context' }> }): JSX.Element {
  return (
    <div className={styles.contextItem}>
      <span className={styles.contextIcon}>
        <FileText size={14} />
      </span>
      <span className={styles.contextLabel}>{block.label || 'Context injection'}</span>
      {block.source && <span className={styles.contextSource}>· {block.source}</span>}
    </div>
  );
}

export function StreamTimeline({
  message,
  isStreaming = false,
  onApproveToolCall,
  onDenyToolCall,
  suppressToolBlocks = false,
  suppressThinkBlocks = false,
  sources,
}: StreamTimelineProps): JSX.Element {
  // Build the interleaved timeline blocks. When execution events exist, the
  // unified status log renders tool calls, context, and thinking cleanly above prose.
  const blocks = useMemo(() => {
    const all = buildStreamTimeline(message, isStreaming);
    return all.filter((block) => {
      if (suppressToolBlocks && (block.type === 'tool_call' || block.type === 'context')) {
        return false;
      }
      if (suppressThinkBlocks && block.type === 'think') {
        return false;
      }
      return true;
    });
  }, [message, isStreaming, suppressToolBlocks, suppressThinkBlocks]);

  return (
    <div className={styles.timelineContainer}>
      {blocks.map((block) => {
        switch (block.type) {
          case 'think':
            return (
              <StreamThinkItem
                key={block.id}
                block={block}
                isStreaming={isStreaming}
              />
            );
          case 'tool_call':
            return (
              <StreamToolItem
                key={block.id}
                block={block}
                onApprove={onApproveToolCall}
                onDeny={onDenyToolCall}
              />
            );
          case 'context':
            return <StreamContextItem key={block.id} block={block} />;
          case 'text':
            return (
              <div key={block.id} className={styles.textBlock}>
                <MessageContent
                  text={block.text}
                  messageId={message.id}
                  conversationId={message.conversationId}
                  isStreaming={isStreaming}
                  sources={sources}
                />
              </div>
            );
          default:
            return null;
        }
      })}
    </div>
  );
}
