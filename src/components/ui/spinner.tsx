import { IconLoader2 } from "@tabler/icons-react";

export function Spinner({ size = 14, className }: { size?: number; className?: string }) {
  return <IconLoader2 size={size} className={`animate-spin ${className ?? ""}`} />;
}
