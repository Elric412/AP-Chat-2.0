/**
 * AssistantStatus — the assistant's live activity line.
 *
 * A thin adapter: `deriveAssistantActivity` reads the real stream state and
 * this maps it onto the AiStatus component, so the "worked for" summary is the
 * measured latency and the working label is a stage the turn actually reached.
 */

import { AiStatus, type AiStatusStateConfig } from '../ui/ai-status';
import type { AssistantActivity } from '../../lib/assistant-activity';

const STATES: Record<string, AiStatusStateConfig> = {
  done: {
    label: (elapsed) => (elapsed ? `Worked for ${elapsed}` : 'Done'),
    active: false,
  },
  cancelled: {
    label: (elapsed) => (elapsed ? `Stopped after ${elapsed}` : 'Stopped'),
    active: false,
  },
};

export function AssistantStatus({ activity }: { activity: AssistantActivity }): JSX.Element {
  return (
    <AiStatus
      state={activity.state}
      states={STATES}
      label={activity.label}
      detail={activity.detail}
      elapsed={activity.elapsedSeconds}
      shimmer={activity.active}
      className={activity.active ? undefined : 'text-muted-foreground'}
    />
  );
}
