import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAppStore } from '../store';
import { KEYBOARD_SHORTCUTS } from '../constants/keyboard-shortcuts';

interface UseKeyboardReturn {
  commandPaletteOpen: boolean;
  setCommandPaletteOpen: (open: boolean) => void;
  shortcutsOpen: boolean;
  setShortcutsOpen: (open: boolean) => void;
}

/** A bare key must never fire while the user is writing. */
function isTypingTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element) return false;
  return (
    element.tagName === 'INPUT' ||
    element.tagName === 'TEXTAREA' ||
    element.tagName === 'SELECT' ||
    element.isContentEditable === true
  );
}

export function useKeyboard(): UseKeyboardReturn {
  const toggleFocusMode = useAppStore((s) => s.toggleFocusMode);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const toggleCanvas = useAppStore((s) => s.toggleCanvas);
  const setInteractionMode = useAppStore((s) => s.setInteractionMode);
  const setParamDrawerOpen = useAppStore((s) => s.setParamDrawerOpen);
  const paramDrawerOpen = useAppStore((s) => s.paramDrawerOpen);
  const createConversation = useAppStore((s) => s.createConversation);
  const navigate = useNavigate();

  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent): void {
      const isMeta = e.metaKey || e.ctrlKey;
      const typing = isTypingTarget(e.target);

      if (!isMeta && !e.altKey && !typing && e.key === '?') {
        e.preventDefault();
        setShortcutsOpen((prev) => !prev);
        return;
      }

      for (const shortcut of KEYBOARD_SHORTCUTS) {
        const parts = shortcut.keys.split('+');
        const requiresMeta = parts.includes('Meta');
        const requiresShift = parts.includes('Shift');
        const requiresAlt = parts.includes('Alt');
        const key = parts[parts.length - 1].toLowerCase();

        if (requiresMeta && !isMeta) continue;
        if (!requiresMeta && isMeta) continue;
        if (requiresAlt && !e.altKey) continue;
        if (!requiresAlt && e.altKey) continue;
        if (requiresShift && !e.shiftKey) continue;
        if (!requiresShift && e.shiftKey && parts.length > 1) continue;
        if (e.key.toLowerCase() !== key) continue;
        // A bare shortcut inside a text field is text, not a command.
        if (!requiresMeta && !requiresAlt && typing) continue;

        e.preventDefault();

        switch (shortcut.id) {
          case 'focus-mode':
            toggleFocusMode();
            break;
          case 'toggle-sidebar':
            toggleSidebar();
            break;
          case 'command-palette':
            setCommandPaletteOpen((prev) => !prev);
            break;
          case 'new-chat': {
            const conv = createConversation();
            navigate(`/chat/${conv.id}`);
            break;
          }
          case 'toggle-params':
            setParamDrawerOpen(!paramDrawerOpen);
            break;
          case 'mode-chat':
            setInteractionMode('chat');
            break;
          case 'mode-research':
            setInteractionMode('research');
            break;
          case 'mode-agent':
            setInteractionMode('agent');
            break;
          case 'mode-swarm':
            setInteractionMode('swarm');
            break;
          case 'toggle-canvas':
            toggleCanvas();
            break;
          case 'toggle-theme': {
            const state = useAppStore.getState();
            state.setTheme(state.resolvedTheme === 'dark' ? 'light' : 'dark');
            break;
          }
          case 'focus-input': {
            const input = document.querySelector<HTMLTextAreaElement>(
              '[data-composer-textarea="true"]',
            );
            if (input) {
              input.focus({ preventScroll: true });
              const end = input.value.length;
              input.setSelectionRange(end, end);
            }
            break;
          }
          case 'search-conversations':
            window.dispatchEvent(new CustomEvent('byok:search-conversation'));
            break;
          case 'shortcuts':
            setShortcutsOpen((prev) => !prev);
            break;
          case 'toggle-terminal': {
            const state = useAppStore.getState();
            const latest = [...state.getActiveBranchMessages()]
              .reverse()
              .find((message) => message.role === 'assistant' && (message.executionEvents?.length ?? 0) > 0);
            state.setExecutionTerminalMessageId(
              latest
                ? state.executionTerminalMessageId === latest.id
                  ? null
                  : latest.id
                : null,
            );
            break;
          }
          default:
            break;
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    toggleFocusMode,
    toggleSidebar,
    toggleCanvas,
    setInteractionMode,
    createConversation,
    setParamDrawerOpen,
    paramDrawerOpen,
    navigate,
  ]);

  return { commandPaletteOpen, setCommandPaletteOpen, shortcutsOpen, setShortcutsOpen };
}
