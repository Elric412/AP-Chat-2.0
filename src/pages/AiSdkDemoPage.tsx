import { useChat } from '@ai-sdk/react';
import { aiSdkDemoChat } from '../lib/ai-sdk-demo-chat';
import styles from './AiSdkDemoPage.module.css';

export function AiSdkDemoPage(): JSX.Element {
  const { messages, sendMessage, status, error, clearError } = useChat({
    messages: aiSdkDemoChat.get(0),
    transport: aiSdkDemoChat.transport(),
  });

  const nextMessage = aiSdkDemoChat.next(messages);
  const isBusy = status === 'submitted' || status === 'streaming';

  return (
    <main className={styles.page}>
      <section className={styles.panel} aria-labelledby="ai-sdk-demo-title">
        <p className={styles.eyebrow}>shadcn/ui helper</p>
        <h1 id="ai-sdk-demo-title">AI SDK local conversation</h1>
        <p className={styles.description}>
          This deterministic conversation uses the real AI SDK useChat lifecycle without a model, API route, network request, or API key.
        </p>

        <div className={styles.messages} aria-live="polite">
          {messages.length === 0 ? (
            <p className={styles.empty}>Press send to start the conversation.</p>
          ) : null}
          {messages.map((message) => (
            <article className={message.role === 'user' ? styles.user : styles.assistant} key={message.id}>
              <span className={styles.role}>{message.role === 'user' ? 'You' : 'Assistant'}</span>
              <div>
                {message.parts.map((part, index) =>
                  part.type === 'text' ? <p key={`${message.id}-${index}`}>{part.text}</p> : null,
                )}
              </div>
            </article>
          ))}
        </div>

        {error ? (
          <div className={styles.error} role="alert">
            {error.message}
            <button type="button" onClick={clearError}>Dismiss</button>
          </div>
        ) : null}

        <div className={styles.actions}>
          <button
            type="button"
            disabled={!nextMessage || isBusy}
            onClick={() => {
              if (nextMessage && !isBusy) void sendMessage(nextMessage);
            }}
          >
            {isBusy ? 'Streaming…' : nextMessage ? 'Send next message' : 'Conversation complete'}
          </button>
        </div>
      </section>
    </main>
  );
}
