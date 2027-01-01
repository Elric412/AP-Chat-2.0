import { IconBarbell, IconBolt, IconPhoto, IconSparkles } from "@tabler/icons-react";
import type { ComposerModel } from "@/lib/models";

export function ModelGlyph({
  model,
  size = 15,
  className = "",
}: {
  model?: ComposerModel;
  size?: number;
  className?: string;
}) {
  const key = model?.key?.toLowerCase() ?? "";
  if (key === "heavy" || key.includes("pro")) {
    return <IconBarbell size={size} className={className} stroke={2.2} />;
  }
  if (key === "fast" || key.includes("flash")) {
    return <IconBolt size={size} className={className} stroke={2.2} />;
  }
  if (key === "image" || key.includes("imagen")) {
    return <IconPhoto size={size} className={className} stroke={2} />;
  }
  return <IconSparkles size={size} className={className} stroke={2} />;
}
