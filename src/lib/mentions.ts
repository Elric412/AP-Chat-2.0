import type { MentionTarget } from "./integrations";

export type MentionSegment =
  | { type: "text"; text: string }
  | { type: "mention"; target: MentionTarget; text: string };

/** Character span of one inline mention inside the composer value. */
export interface MentionRange {
  start: number;
  end: number;
  target: MentionTarget;
}

export function splitMentionSegments(
  value: string,
  targets: MentionTarget[],
): MentionSegment[] {
  if (!value) return [];
  const targetMap = new Map<string, MentionTarget>();
  for (const t of targets) {
    targetMap.set(t.name.toLowerCase(), t);
  }

  const regex = /@([a-zA-Z0-9_-]+)/g;
  const segments: MentionSegment[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(value)) !== null) {
    const start = match.index;
    const name = match[1];
    const target = targetMap.get(name.toLowerCase());

    if (start > lastIndex) {
      segments.push({ type: "text", text: value.slice(lastIndex, start) });
    }

    if (target) {
      segments.push({ type: "mention", target, text: match[0] });
    } else {
      segments.push({ type: "text", text: match[0] });
    }

    lastIndex = start + match[0].length;
  }

  if (lastIndex < value.length) {
    segments.push({ type: "text", text: value.slice(lastIndex) });
  }

  return segments;
}

export function mentionRanges(segments: MentionSegment[]): MentionRange[] {
  const ranges: MentionRange[] = [];
  let offset = 0;
  for (const seg of segments) {
    const len = seg.text.length;
    if (seg.type === "mention") {
      ranges.push({ start: offset, end: offset + len, target: seg.target });
    }
    offset += len;
  }
  return ranges;
}

export function findMentionedTargets(
  value: string,
  targets: MentionTarget[],
): MentionTarget[] {
  const segments = splitMentionSegments(value, targets);
  const found: MentionTarget[] = [];
  for (const seg of segments) {
    if (seg.type === "mention" && !found.some((f) => f.serverId === seg.target.serverId)) {
      found.push(seg.target);
    }
  }
  return found;
}
