import { useAppStore } from '../../store';
import { executePluginWorkflow, type PluginCommandView } from '../../plugin/runtime';

const MAX_TOAST_CHARS = 300;

function clip(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > MAX_TOAST_CHARS ? `${oneLine.slice(0, MAX_TOAST_CHARS)}…` : oneLine;
}

/**
 * Run a command contributed by a plugin. Navigation and clipboard actions are
 * interface-level; a `tool` action goes through the ordinary tool executor so
 * its gates and validation still apply.
 */
export async function runPluginCommand(
  command: PluginCommandView,
  navigate: (to: string) => void,
): Promise<string | null> {
  const action = command.action;
  if (action.type === 'navigate') {
    navigate(action.to);
    return null;
  }
  if (action.type === 'panel') {
    navigate(`/plugins?panel=${command.pluginId}:${action.panelId}`);
    return null;
  }
  if (action.type === 'copy') {
    try {
      await navigator.clipboard.writeText(action.text);
      return `Copied “${command.label}” to the clipboard.`;
    } catch {
      return 'Clipboard access was refused by the browser.';
    }
  }

  const conversationId = useAppStore.getState().activeConversationId;
  if (!conversationId) return 'Open a conversation before running a plugin tool.';

  const { executeTool } = await import('../../engine/tool-executor');
  if (action.type === 'workflow') {
    const result = await executePluginWorkflow(command.pluginId, action.workflowId, action.arguments ?? {}, {
      dispatch: (nested) => executeTool(nested, conversationId),
    });
    const text = typeof result.output === 'string' ? result.output : JSON.stringify(result.output);
    return clip(text);
  }
  const result = await executeTool(
    {
      id: `plugin-command-${Date.now()}`,
      toolName: action.tool,
      arguments: action.arguments ?? {},
      status: 'executing',
    },
    conversationId,
  );
  const text = typeof result.output === 'string' ? result.output : JSON.stringify(result.output);
  return clip(text);
}
