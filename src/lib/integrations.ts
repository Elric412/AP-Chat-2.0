export type MentionTarget = {
  serverId: string;
  name: string;
  logoUrl?: string | null;
  iconSvg?: string | null;
};

export function useMentionableIntegrations(): MentionTarget[] {
  return [
    { serverId: "web-search", name: "WebSearch" },
    { serverId: "code-interpreter", name: "CodeInterpreter" },
  ];
}
