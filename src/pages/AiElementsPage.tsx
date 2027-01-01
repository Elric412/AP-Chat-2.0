import { useState } from 'react';
import { Check, ChevronDown, Circle, ExternalLink, Loader2, Search, Sparkles, Terminal } from 'lucide-react';
import styles from './AiElementsPage.module.css';

const steps = [
  { label: 'Understand the request', detail: 'Identify the smallest useful change.', done: true },
  { label: 'Review the existing chat flow', detail: 'Trace messages, tools, and streaming state.', done: true },
  { label: 'Apply the interface pattern', detail: 'Keep execution details visible without interrupting the reply.', done: false },
];

export function AiElementsPage(): JSX.Element {
  const [reasoningOpen, setReasoningOpen] = useState(true);
  const [planOpen, setPlanOpen] = useState(true);
  const [toolOpen, setToolOpen] = useState(false);

  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <div className={styles.eyebrow}><Sparkles size={14} /> AI Elements</div>
        <h1>Agent work, made legible.</h1>
        <p>Patterns for showing reasoning, plans, tool calls, and sources alongside a streamed answer.</p>
      </header>

      <section className={styles.thread} aria-label="AI Elements example conversation">
        <article className={styles.message}>
          <div className={styles.avatar}>Y</div>
          <div className={styles.messageBody}>
            <div className={styles.messageMeta}><strong>You</strong><span>10:42 AM</span></div>
            <p>Review the latest search flow and make it easier to understand what the agent is doing.</p>
          </div>
        </article>

        <article className={styles.message}>
          <div className={`${styles.avatar} ${styles.assistantAvatar}`}><Sparkles size={15} /></div>
          <div className={styles.messageBody}>
            <div className={styles.messageMeta}><strong>Assistant</strong><span className={styles.live}><span />Working</span></div>

            <div className={styles.element}>
              <button className={styles.elementHeader} onClick={() => setReasoningOpen((value) => !value)} aria-expanded={reasoningOpen}>
                <span className={styles.elementTitle}><Sparkles size={14} /> Reasoning</span>
                <ChevronDown size={15} className={reasoningOpen ? '' : styles.collapsed} />
              </button>
              {reasoningOpen && <div className={styles.elementContent}><p>Tracing the current message lifecycle first, then grouping the live work into compact, expandable steps.</p></div>}
            </div>

            <div className={styles.element}>
              <button className={styles.elementHeader} onClick={() => setPlanOpen((value) => !value)} aria-expanded={planOpen}>
                <span className={styles.elementTitle}><Check size={14} /> Plan <span className={styles.counter}>2/3</span></span>
                <ChevronDown size={15} className={planOpen ? '' : styles.collapsed} />
              </button>
              {planOpen && <div className={styles.plan}>{steps.map((step) => <div className={styles.planRow} key={step.label}>{step.done ? <Check size={14} className={styles.done} /> : <Loader2 size={14} className={styles.active} />}<div><strong>{step.label}</strong><span>{step.detail}</span></div></div>)}</div>}
            </div>

            <div className={styles.element}>
              <button className={styles.elementHeader} onClick={() => setToolOpen((value) => !value)} aria-expanded={toolOpen}>
                <span className={styles.elementTitle}><Search size={14} /> Tool call <span className={styles.toolStatus}><Check size={12} /> Done</span></span>
                <ChevronDown size={15} className={toolOpen ? '' : styles.collapsed} />
              </button>
              {toolOpen && <div className={styles.toolContent}><div className={styles.command}><Terminal size={13} /><code>search({`{ query: "chat streaming UX" }`})</code></div><p>Found 8 relevant sources.</p></div>}
            </div>

            <p className={styles.answer}>I found the main opportunity: keep the assistant&apos;s response readable, while exposing its work as compact Trace elements that can be expanded when someone wants detail.</p>
            <div className={styles.sources}><span className={styles.sourceLabel}>Sources</span><a href="https://ui.shadcn.com/docs/ai-elements" target="_blank" rel="noreferrer">shadcn/ui AI Elements <ExternalLink size={12} /></a><a href="https://ai-sdk.dev" target="_blank" rel="noreferrer">AI SDK <ExternalLink size={12} /></a></div>
          </div>
        </article>
      </section>
    </main>
  );
}
