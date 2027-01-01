"use client";

import React from "react";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { IntegrationLogo } from "./integration-logo";

export function enabledStatus(enabled: boolean): string {
  return enabled ? "Enabled" : "Disabled";
}

export function InstalledRowsList({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={`divide-y divide-border/40 ${className ?? ""}`}>
      {children}
    </div>
  );
}

export function RowSkeletons({ rows = 2 }: { rows?: number }) {
  return (
    <div className="divide-y divide-border/40">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="flex items-center gap-3 p-3 sm:p-4">
          <Skeleton className="size-9 shrink-0 rounded-lg" />
          <div className="flex flex-1 flex-col gap-1">
            <Skeleton className="h-[18px] w-32" />
            <Skeleton className="h-[14px] w-48" />
          </div>
          <Skeleton className="h-6 w-11 shrink-0 rounded-full" />
        </div>
      ))}
    </div>
  );
}

export function InstalledRow({
  name,
  description,
  verified,
  logoUrl,
  iconSvg,
  logo,
  status,
  enabled,
  onToggle,
  action,
  children,
}: {
  name: string;
  description?: string;
  verified?: boolean;
  logoUrl?: string | null;
  iconSvg?: string | null;
  logo?: React.ReactNode;
  status?: string;
  enabled: boolean;
  onToggle: (enabled: boolean) => void;
  action?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div className="group/row flex flex-col transition-colors duration-150 [transition-timing-function:cubic-bezier(0.23,1,0.32,1)] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-muted/30">
      <div className="flex items-center justify-between gap-3 p-3 sm:p-4">
        <div className="flex min-w-0 items-center gap-3">
          {logo ? (
            logo
          ) : (
            <IntegrationLogo
              name={name}
              logoUrl={logoUrl}
              iconSvg={iconSvg}
              size={36}
            />
          )}
          <div className="flex min-w-0 flex-col">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">
                {name}
              </span>
              {verified && (
                <span className="rounded bg-primary/10 px-1 py-0.5 text-[10px] font-medium text-primary">
                  Verified
                </span>
              )}
            </div>
            {description ? (
              <span className="line-clamp-1 text-xs text-muted-foreground">
                {description}
              </span>
            ) : status ? (
              <span className="text-xs text-muted-foreground/80">
                {status}
              </span>
            ) : null}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {action}
          <Switch
            checked={enabled}
            onCheckedChange={onToggle}
            aria-label={`Toggle ${name}`}
          />
        </div>
      </div>

      {children && <div className="border-t border-border/40 p-4">{children}</div>}
    </div>
  );
}
