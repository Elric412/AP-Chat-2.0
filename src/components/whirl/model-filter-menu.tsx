import { useMemo } from "react";
import { IconFilter, IconFilterFilled } from "@tabler/icons-react";

import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { ComposerModel } from "@/lib/models";

/**
 * The model filter, shared by the composer's picker and the models settings
 * page: one button opening a Provider submenu (a radio pick derived from the
 * lineup it is given) and stacking capability checkboxes. The button wears
 * primary ink while anything is engaged.
 *
 * Derived from Whirl's `apps/v2/components/model-filter-menu.tsx` (MIT,
 * Copyright (c) 2026 Anterra), with its white-label tier grouping dropped —
 * ap-chat has no white-label line, so every model files under its maker.
 */

/** Which provider a model files under, for grouping and filtering. */
export function providerOf(model: ComposerModel): string | undefined {
  return model.company ?? model.provider;
}

/** Each active capability keeps only models that clear its test; several
 *  stack (AND). */
export const CAPABILITY_FILTERS = [
  { key: "vision", label: "Vision", test: (model: ComposerModel) => model.vision === true },
  { key: "files", label: "Files", test: (model: ComposerModel) => model.files === true },
  {
    key: "thinking",
    label: "Thinking",
    test: (model: ComposerModel) => model.thinkingLevels.some((level) => level !== "none"),
  },
  { key: "image", label: "Makes images", test: (model: ComposerModel) => model.imageOutput === true },
] as const;

/** Keep only the models clearing the active provider + capability filters. */
export function filterModels(
  models: ComposerModel[],
  provider: string | null,
  capabilities: ReadonlySet<string>,
): ComposerModel[] {
  return models.filter(
    (model) =>
      (provider === null || providerOf(model) === provider) &&
      CAPABILITY_FILTERS.every(
        (filter) => !capabilities.has(filter.key) || filter.test(model),
      ),
  );
}

/** Providers represented in a lineup, in first-seen order. */
export function providerNames(models: readonly ComposerModel[]): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const model of models) {
    const name = providerOf(model);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

export function ModelFilterMenu({
  models,
  provider,
  onProviderChange,
  capabilities,
  onCapabilitiesChange,
}: {
  /** The lineup to derive the provider list from (pre-filter). */
  models: ComposerModel[];
  provider: string | null;
  onProviderChange: (provider: string | null) => void;
  capabilities: ReadonlySet<string>;
  onCapabilitiesChange: (capabilities: ReadonlySet<string>) => void;
}) {
  const providers = useMemo(() => providerNames(models), [models]);
  const active = provider !== null || capabilities.size > 0;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        type="button"
        aria-label={active ? "Filter models (active)" : "Filter models"}
        title="Filter models"
        className={`flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full transition-[background-color,color,transform] duration-[160ms] [transition-timing-function:cubic-bezier(0.23,1,0.32,1)] active:scale-[0.96] active:duration-[90ms] motion-reduce:transform-none ${
          active
            ? "bg-primary text-primary-foreground"
            : "text-muted-foreground [@media(hover:hover)_and_(pointer:fine)]:hover:bg-muted [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground"
        }`}
      >
        {active ? <IconFilterFilled size={15} /> : <IconFilter size={15} />}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="bottom" sideOffset={6} className="w-52">
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            Provider
            {provider && (
              <span className="ml-auto max-w-24 truncate pl-2 text-xs text-muted-foreground">
                {provider}
              </span>
            )}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-48">
            <DropdownMenuRadioGroup
              value={provider ?? ""}
              onValueChange={(value) => onProviderChange(value === "" ? null : String(value))}
            >
              <DropdownMenuRadioItem value="">All providers</DropdownMenuRadioItem>
              {providers.map((name) => (
                <DropdownMenuRadioItem key={name} value={name}>
                  <span className="truncate">{name}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        {CAPABILITY_FILTERS.map((filter) => (
          <DropdownMenuCheckboxItem
            key={filter.key}
            checked={capabilities.has(filter.key)}
            onSelect={(event) => event.preventDefault()}
            onCheckedChange={(checked) => {
              const next = new Set(capabilities);
              if (checked) next.add(filter.key);
              else next.delete(filter.key);
              onCapabilitiesChange(next);
            }}
          >
            {filter.label}
          </DropdownMenuCheckboxItem>
        ))}
        {active && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => {
                onProviderChange(null);
                onCapabilitiesChange(new Set());
              }}
            >
              Clear filters
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
