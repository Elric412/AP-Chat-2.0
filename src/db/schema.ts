import type { DBSchema } from 'idb';
import type { Conversation } from '../types/conversations';
import type { MessageNode } from '../types/messages';
import type { Attachment } from '../types/attachments';
import type { EncryptedKeyRecord, VaultEnvelope } from '../types/vault';
import type { Artifact } from '../types/artifacts';
import type { SwarmRun } from '../types/swarm/run';
import type { SerializedGraph } from '../types/swarm/task-graph';
import type { BlackboardEntry } from '../types/swarm/blackboard';
import type { AgentMessage } from '../types/swarm/messages';
import type { MemoryRecord } from '../types/swarm/memory';
import type { SessionEvent } from '../session/types';
import type { ResearchProject, ResearchRunState } from '../research/types';
import type { DiagnosticRecord, IncidentRecord, SpanRecord } from '../diagnostics/types';
import type { AgentTaskState } from '../agent/task-runtime';
import type { SerializedTaskControl } from '../agent/task-control/persistence';
import type { AgentProfile } from '../profiles/types';
import type { QueueItem } from '../session/steering';
import type { CompactionCandidate } from '../context/compaction';
import type { ArchivedContextEntry } from '../context/archive';

export const DB_NAME = 'byok-chat';
// v2: add swarm_runs, swarm_graphs, blackboard_entries, agent_messages, memory_records.
// v3: add session_events (append-only session log).
// v4: add tool_spills (paged overflow for oversized tool output).
// v5: add research_runs (resumable deep-research checkpoints).
// v6: add research_state (unified research runs) and research_projects.
// v7: add palimpsest_state (per-user memory engine snapshot).
// v8: add diagnostic_records, diagnostic_spans, diagnostic_incidents.
// v9: add agent_task_states and task_control_snapshots (browser persistence).
// v10: add agent_profiles, steering_queues and compaction_candidates (P1).
// v11: add compaction_archive (reversible context compaction retrieval).
export const DB_VERSION = 11;

export interface ByokChatDB extends DBSchema {
  conversations: {
    key: string;
    value: Conversation;
    indexes: {
      'by-updatedAt': number;
      'by-isArchived': number;
    };
  };
  messages: {
    key: string;
    value: MessageNode;
    indexes: {
      'by-conversationId': string;
      'by-parentId': string;
      'by-timestamp': number;
    };
  };
  attachments: {
    key: string;
    value: Attachment;
    indexes: {
      'by-conversationId': string;
    };
  };
  encrypted_keys: {
    key: string;
    value: EncryptedKeyRecord;
  };
  vault_envelope: {
    key: string;
    value: VaultEnvelope;
  };
  presets: {
    key: string;
    value: Record<string, unknown>;
  };
  prompt_templates: {
    key: string;
    value: Record<string, unknown>;
    indexes: {
      'by-lastUsedAt': number;
    };
  };
  artifacts: {
    key: string;
    value: Artifact;
    indexes: {
      'by-conversationId': string;
      'by-messageNodeId': string;
    };
  };
  // ─── Swarm (v2) ──────────────────────────────────────────
  swarm_runs: {
    key: string;
    value: SwarmRun;
    indexes: {
      'by-status': string;
      'by-createdAt': number;
    };
  };
  swarm_graphs: {
    key: string;
    value: SerializedGraph;
    indexes: {
      'by-runId': string;
    };
  };
  blackboard_entries: {
    key: [string, string]; // [runId, key]
    value: BlackboardEntry;
    indexes: {
      'by-runId': string;
    };
  };
  agent_messages: {
    key: string;
    value: AgentMessage;
    indexes: {
      'by-runId': string;
      'by-timestamp': number;
    };
  };
  memory_records: {
    key: string;
    value: MemoryRecord;
    indexes: {
      'by-scope': string;
      'by-runId': string;
      'by-tags': string;
    };
  };
  // ─── Session log (v3) ────────────────────────────────────
  session_events: {
    key: string;
    value: SessionEvent;
    indexes: {
      'by-sessionId': string;
    };
  };
  // ─── Tool output spill (v4) ──────────────────────────────
  tool_spills: {
    key: string;
    value: { id: string; text: string; createdAt: number };
  };
  // ─── Legacy deep-research checkpoints (v5; read-only, no longer written) ──
  research_runs: {
    key: string;
    value: unknown;
    indexes: {
      'by-updatedAt': number;
    };
  };
  // ─── Unified research engine (v6) ───────────────────────
  research_state: {
    key: string;
    value: ResearchRunState;
    indexes: {
      'by-updatedAt': number;
      'by-projectId': string;
      'by-conversationId': string;
    };
  };
  research_projects: {
    key: string;
    value: ResearchProject;
    indexes: {
      'by-updatedAt': number;
    };
  };
  // ─── Palimpsest memory engine (v7) ──────────────────────
  palimpsest_state: {
    key: string;
    value: { userId: string; state: unknown; updatedAt: number };
  };
  // ─── Intelligent diagnostics (v8) ───────────────────────
  diagnostic_records: {
    key: string;
    value: DiagnosticRecord;
    indexes: {
      'by-traceId': string;
      'by-runId': string;
      'by-level': string;
      'by-category': string;
      'by-fingerprint': string;
      'by-timestamp': number;
    };
  };
  diagnostic_spans: {
    key: string;
    value: SpanRecord;
    indexes: {
      'by-traceId': string;
      'by-runId': string;
      'by-parentSpanId': string;
      'by-startTime': number;
    };
  };
  diagnostic_incidents: {
    key: string;
    value: IncidentRecord;
    indexes: {
      'by-status': string;
      'by-category': string;
      'by-lastSeenAt': number;
    };
  };
  // ─── Task control plane (v9) ────────────────────────────
  agent_task_states: {
    key: string;
    value: AgentTaskState;
    indexes: {
      'by-conversationId': string;
    };
  };
  task_control_snapshots: {
    key: string;
    value: SerializedTaskControl;
    indexes: {
      'by-conversationId': string;
    };
  };
  // ─── P1 profiles, steering and compaction (v10) ─────────
  agent_profiles: {
    key: string;
    value: AgentProfile;
    indexes: {
      'by-origin': string;
    };
  };
  steering_queues: {
    key: string;
    value: { sessionId: string; items: readonly QueueItem[]; updatedAt: number };
  };
  compaction_candidates: {
    key: string;
    value: CompactionCandidate;
    indexes: {
      'by-sessionId': string;
      'by-branchId': string;
    };
  };
  compaction_archive: {
    key: string;
    value: ArchivedContextEntry;
    indexes: {
      'by-sessionId': string;
      'by-branchId': string;
      'by-toolCallId': string;
      'by-artifactId': string;
    };
  };
}

