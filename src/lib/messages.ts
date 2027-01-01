export type MessageAttachment = {
  id: string;
  name: string;
  type?: string;
  size?: number;
  url?: string;
};

export type ChatMessage = {
  id: string;
  role: "user" | "assistant" | "system";
  content?: string;
  model?: string;
  sealed?: boolean;
};

export function computeIsGenerating(messages: ChatMessage[] | undefined): boolean {
  if (!messages || messages.length === 0) return false;
  const last = messages[messages.length - 1];
  return last?.role === "assistant" && !last?.content;
}

export function useThreadMessages(
  _threadId: string,
  _isAuthenticated: boolean,
  _cache: boolean,
  _compaction?: unknown
): ChatMessage[] {
  return [];
}

export function useMessageActions() {
  return {
    send: async (_payload: unknown) => "thread-1",
    retryAssistant: async (_threadId: string, _messageId: string) => {},
    editUserMessage: async (_threadId: string, _messageId: string, _content: string) => {},
    branchFromMessage: async (_threadId: string, _messageId: string) => "thread-branch",
    rollbackToMessage: async (_threadId: string, _messageId: string) => {},
    answerQuestion: async (_threadId: string, _messageId: string, _answers: unknown[]) => {},
    stopAssistant: async (_threadId: string, _messages: unknown[]) => {},
  };
}
