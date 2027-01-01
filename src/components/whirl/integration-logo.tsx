import React from "react";
import { IconSparkles, IconPuzzle } from "@tabler/icons-react";

export function IntegrationLogo({
  name,
  logoUrl,
  iconSvg,
  size = 18,
}: {
  name: string;
  logoUrl?: string | null;
  iconSvg?: string | null;
  size?: number;
}) {
  if (logoUrl) {
    return (
      <img
        src={logoUrl}
        alt={name}
        style={{ width: size, height: size }}
        className="shrink-0 rounded-sm object-contain"
      />
    );
  }

  if (iconSvg) {
    return (
      <span
        style={{ width: size, height: size }}
        className="shrink-0 inline-flex items-center justify-center [&>svg]:size-full"
        dangerouslySetInnerHTML={{ __html: iconSvg }}
      />
    );
  }

  return (
    <span
      style={{ width: size, height: size }}
      className="shrink-0 inline-flex items-center justify-center rounded bg-muted text-muted-foreground"
    >
      {name.toLowerCase().includes("skill") ? (
        <IconSparkles size={size * 0.75} />
      ) : (
        <IconPuzzle size={size * 0.75} />
      )}
    </span>
  );
}
