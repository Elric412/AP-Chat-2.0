"use client";

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  IconArchive,
  IconArrowLeft,
  IconBrain,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconEyeFilled,
  IconFileFilled,
  IconPhotoFilled,
  IconSearch,
  IconStar,
  IconStarFilled,
} from "@tabler/icons-react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";

import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ReasoningEffort } from "@/components/ui/reasoning-effort";
import { clampThinking } from "@/lib/composer-gates";
import type { LockedModelPolicy } from "@/lib/locked/locked-models";
import { filterLockedModels } from "@/lib/locked/locked-models";
import { isLegacyComposerTier, useComposerModels } from "@/lib/model-catalog";
import { useModelFavorites } from "@/lib/model-favorites";
import type { SetModelPref } from "@/lib/model-pref";
import { searchModels } from "@/lib/model-search";
import {
  THINKING_HINTS,
  THINKING_LABELS,
  type ComposerModel,
  type ThinkingLevel,
} from "@/lib/models";
import { EASE_OUT, pinRasterPath } from "@/lib/motion";
import { filterModels, ModelFilterMenu } from "./model-filter-menu";
import { ModelGlyph } from "./model-glyph";
import { ScrollFade, useScrollFades } from "./scroll-fade";
import { ToggleSwitch } from "./toggle-switch";
import { SearchIcon } from "../icons/search-icon";
import { WhirlRings } from "./whirl-rings";

const SMALL_WIDTH = 264;
const BIG_WIDTH = 320;
const MORPH_SPRING = {
  type: "spring",
  stiffness: 900,
  damping: 55,
  mass: 0.5,
} as const;

const slideVariants = {
  enter: (direction: number) => ({ x: 28 * direction, opacity: 0 }),
  center: { x: 0, opacity: 1 },
  exit: (direction: number) => ({ x: -28 * direction, opacity: 0 }),
};

const SLIDE_TRANSITION = {
  x: MORPH_SPRING,
  opacity: { duration: 0.14, ease: EASE_OUT },
} as const;

const ROLL = {
  initial: { y: 6, opacity: 0 },
  animate: { y: 0, opacity: 1 },
  exit: { y: -6, opacity: 0 },
  transition: { y: MORPH_SPRING, opacity: { duration: 0.12, ease: EASE_OUT } },
  transformTemplate: pinRasterPath,
} as const;

const GATE = {
  initial: { width: 0, marginLeft: 0, opacity: 0, scale: 0.9, filter: "blur(2px)" },
  animate: { width: 14, marginLeft: 6, opacity: 1, scale: 1, filter: "blur(0px)" },
  exit: { width: 0, marginLeft: 0, opacity: 0, scale: 0.9, filter: "blur(2px)" },
  transition: {
    width: MORPH_SPRING,
    marginLeft: MORPH_SPRING,
    scale: { duration: 0.15, ease: EASE_OUT },
    filter: { duration: 0.15, ease: EASE_OUT },
    opacity: { duration: 0.12, ease: EASE_OUT },
  },
  transformTemplate: pinRasterPath,
} as const;

const GATE_REDUCED = {
  initial: { width: 0, marginLeft: 0, opacity: 0 },
  animate: { width: 14, marginLeft: 6, opacity: 1 },
  exit: { width: 0, marginLeft: 0, opacity: 0 },
  transition: { duration: 0.1, ease: EASE_OUT },
} as const;

const ROW =
  "flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[14px]/5 font-medium transition-colors duration-[120ms] [transition-timing-function:cubic-bezier(0.23,1,0.32,1)] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-black/[0.05] [@media(hover:hover)_and_(pointer:fine)]:dark:hover:bg-white/[0.08] text-foreground/90";

function CapabilityIcon({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="flex cursor-default items-center">{children}</span>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function MoreUsageBadge() {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="flex size-5 shrink-0 cursor-default items-center justify-center rounded-full bg-black/[0.06] text-[#595959] dark:bg-white/[0.09] dark:text-[#d4d4d4]">
          <span className="relative block size-3">
            <WhirlRings layers={[{ className: "bg-current" }]} />
          </span>
        </span>
      </TooltipTrigger>
      <TooltipContent>You get extra usage on this model.</TooltipContent>
    </Tooltip>
  );
}

function ModelTags({ model }: { model: ComposerModel }) {
  const thinks = model.thinkingLevels.some((level) => level !== "none");
  const hasMarks = model.vision || model.files || thinks || model.imageOutput;
  if (!hasMarks && !model.whiteLabel) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {hasMarks && (
        <span className="flex h-5 items-center gap-1.5 rounded-full bg-black/[0.05] px-2 text-muted-foreground dark:bg-white/[0.06]">
          {model.vision && (
            <CapabilityIcon label="Sees images">
              <IconEyeFilled size={12} />
            </CapabilityIcon>
          )}
          {model.files && (
            <CapabilityIcon label="Reads files">
              <IconFileFilled size={12} />
            </CapabilityIcon>
          )}
          {thinks && (
            <CapabilityIcon label="Can think">
              <IconBrain size={12} stroke={2.5} />
            </CapabilityIcon>
          )}
          {model.imageOutput && (
            <CapabilityIcon label="Makes images">
              <IconPhotoFilled size={12} />
            </CapabilityIcon>
          )}
        </span>
      )}
      {model.whiteLabel && <MoreUsageBadge />}
    </div>
  );
}

export function ModelSelect({
  value,
  onValueChange,
  searchAvailable = true,
  searchOn,
  onSearchOnChange,
  searchLocked = false,
  thinking,
  onThinkingChange,
  lockedPolicy,
}: {
  value: string;
  onValueChange: SetModelPref;
  searchAvailable?: boolean;
  searchOn: boolean;
  onSearchOnChange: (on: boolean) => void;
  /** Research makes search mandatory; the row stays on but cannot be changed. */
  searchLocked?: boolean;
  thinking: ThinkingLevel;
  onThinkingChange: (level: ThinkingLevel) => void;
  lockedPolicy?: LockedModelPolicy;
}) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"small" | "big">("small");
  const [query, setQuery] = useState("");
  const [legacyOpen, setLegacyOpen] = useState(false);
  const [providerFilter, setProviderFilter] = useState<string | null>(null);
  const [capabilityFilters, setCapabilityFilters] = useState<
    ReadonlySet<string>
  >(new Set());
  const reduced = Boolean(useReducedMotion());
  const { favorites, toggleFavorite } = useModelFavorites();
  const { scrollRef, onScroll, fades } = useScrollFades();

  const allModels = useComposerModels();
  const models = useMemo(
    () =>
      lockedPolicy ? filterLockedModels(allModels, lockedPolicy) : allModels,
    [allModels, lockedPolicy],
  );
  const fallbackModel: ComposerModel = {
    key: "Auto",
    name: "Model",
    provider: "google",
    company: "Google",
    aliases: [],
    thinkingLevels: ["none", "low", "medium", "high"],
    autoGates: false,
  };
  const current =
    models.find((model) => model.key === value) ?? models[0] ?? allModels[0] ?? fallbackModel;
  const displayName = isLegacyComposerTier(current?.key ?? "Auto") ? "Model" : (current?.name ?? "Model");

  const levels = useMemo(() => current?.thinkingLevels ?? ["none"], [current?.thinkingLevels]);
  const level = current ? clampThinking(current, thinking) : "none";
  const reasoningOptions = useMemo(
    () =>
      levels.map((id) => ({
        id,
        label: THINKING_LABELS[id] ?? String(id),
        hint: THINKING_HINTS[id] ?? "",
      })),
    [levels],
  );
  const gatesLocked = Boolean(current?.autoGates);
  const searchShown = Boolean((searchOn || searchLocked) && !gatesLocked);
  const searchDisabled = gatesLocked || searchLocked;
  const thinkingOn = Boolean(level !== "none" && !gatesLocked);
  const thinkingLabel = gatesLocked ? "Model default" : (THINKING_LABELS[level] ?? "Default");

  const twinRef = useRef<HTMLSpanElement>(null);
  const [chipWidth, setChipWidth] = useState<number | "auto">("auto");
  useLayoutEffect(() => {
    if (twinRef.current) setChipWidth(twinRef.current.offsetWidth);
  }, [value, displayName, searchShown, thinkingOn]);

  const [measureEl, setMeasureEl] = useState<HTMLDivElement | null>(null);
  const [height, setHeight] = useState<number | "auto">("auto");
  useEffect(() => {
    if (!measureEl) return;
    if (typeof ResizeObserver === "undefined") {
      setHeight(measureEl.offsetHeight || "auto");
      return;
    }
    const observer = new ResizeObserver(() => {
      if (measureEl) setHeight(measureEl.offsetHeight);
    });
    observer.observe(measureEl);
    return () => observer.disconnect();
  }, [measureEl]);

  const direction = view === "big" ? 1 : -1;
  const targetWidth = view === "big" ? BIG_WIDTH : SMALL_WIDTH;

  const visibleModels = useMemo(
    () => models.filter((model) => !isLegacyComposerTier(model.key)),
    [models],
  );

  /* Models whose provider has a key lead; the rest stay reachable but sit
     below, keeping catalog order within each group. */
  const orderedModels = useMemo(() => {
    const ready = visibleModels.filter((model) => model.available !== false);
    const unready = visibleModels.filter((model) => model.available === false);
    return [...ready, ...unready];
  }, [visibleModels]);
  const anyAvailable = orderedModels.some((model) => model.available !== false);

  const trimmed = query.trim();
  const filtered = filterModels(orderedModels, providerFilter, capabilityFilters);
  const catalog = trimmed
    ? searchModels(filtered, trimmed)
    : filtered.filter((model) => !model.legacy);
  const legacyModels = trimmed
    ? []
    : filtered.filter((model) => model.legacy);

  const selectModel = (key: string) => {
    onValueChange(key);
    try {
      localStorage.setItem("whirl:model", key);
      localStorage.setItem("composer-model", key);
    } catch {
      // Ignore unavailable browser storage.
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setView("small");
          setQuery("");
          setLegacyOpen(false);
          setProviderFilter(null);
          setCapabilityFilters(new Set());
          setHeight("auto");
        }
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Choose model"
          className="relative flex h-9 shrink-0 cursor-pointer items-center rounded-full bg-black/[0.05] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-black/[0.08] data-[state=open]:bg-black/[0.12] dark:bg-white/[0.08] [@media(hover:hover)_and_(pointer:fine)]:dark:hover:bg-white/[0.14] dark:data-[state=open]:bg-white/[0.16] [data-theme=dark]_&:bg-white/[0.08] [@media(hover:hover)_and_(pointer:fine)]:[data-theme=dark]_&:hover:bg-white/[0.14] [data-theme=dark]_&:data-[state=open]:bg-white/[0.16] px-2.5 text-[13.5px]/4 font-medium text-foreground transition-[background-color,transform] duration-[160ms] [transition-timing-function:cubic-bezier(0.23,1,0.32,1)] active:scale-[0.96] active:duration-[90ms] motion-reduce:transform-none select-none"
        >
          <span
            ref={twinRef}
            aria-hidden
            className="invisible absolute top-0 left-2.5 flex items-center whitespace-nowrap pointer-events-none"
          >
            <span className="flex items-center gap-1.5">
              <ModelGlyph model={current} size={15} className="shrink-0" />
              <span className="max-w-[72px] xs:max-w-[110px] sm:max-w-none truncate">{displayName}</span>
            </span>
            {searchShown && <IconSearch size={13} className="ml-1.5 hidden xs:inline-flex" />}
            {thinkingOn && <IconBrain size={13} className="ml-1.5 hidden xs:inline-flex" />}
          </span>
          <motion.span
            initial={false}
            animate={{ width: chipWidth }}
            transition={reduced ? { duration: 0.01 } : MORPH_SPRING}
            className="flex items-center overflow-hidden"
          >
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span
                key={value}
                {...(reduced
                  ? {
                      initial: { opacity: 0 },
                      animate: { opacity: 1 },
                      exit: { opacity: 0 },
                      transition: { duration: 0.1, ease: EASE_OUT },
                    }
                  : ROLL)}
                className="flex shrink-0 items-center gap-1.5 whitespace-nowrap"
              >
                <ModelGlyph model={current} size={15} className="shrink-0 text-foreground" />
                <span className="font-medium max-w-[72px] xs:max-w-[110px] sm:max-w-none truncate">{displayName}</span>
              </motion.span>
            </AnimatePresence>
            <AnimatePresence initial={false}>
              {searchShown && (
                <motion.span
                  key="search"
                  {...(reduced ? GATE_REDUCED : GATE)}
                  className="hidden xs:flex shrink-0 items-center overflow-hidden text-muted-foreground"
                >
                  <IconSearch size={13} stroke={2.5} className="shrink-0" />
                </motion.span>
              )}
            </AnimatePresence>
            <AnimatePresence initial={false}>
              {thinkingOn && (
                <motion.span
                  key="thinking"
                  {...(reduced ? GATE_REDUCED : GATE)}
                  className="hidden xs:flex shrink-0 items-center overflow-hidden text-foreground"
                >
                  <IconBrain size={13} stroke={2.5} className="shrink-0" />
                </motion.span>
              )}
            </AnimatePresence>
          </motion.span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={10}
        className="w-auto min-w-0 p-1.5 rounded-2xl border border-border bg-popover shadow-2xl backdrop-blur-2xl text-foreground"
      >
        <motion.div
          initial={false}
          animate={{ width: targetWidth, height }}
          transition={reduced ? { duration: 0.01 } : MORPH_SPRING}
          className="overflow-hidden"
        >
          <div ref={setMeasureEl} style={{ width: targetWidth }}>
            <AnimatePresence mode="popLayout" custom={direction} initial={false}>
              <motion.div
                key={view}
                custom={direction}
                variants={
                  reduced
                    ? {
                        enter: { opacity: 0 },
                        center: { opacity: 1 },
                        exit: { opacity: 0 },
                      }
                    : slideVariants
                }
                initial="enter"
                animate="center"
                exit="exit"
                transition={reduced ? { duration: 0.1 } : SLIDE_TRANSITION}
              >
                {view === "small" ? (
                  <div className="flex flex-col gap-0.5">
                    {/* Top Row: Search models */}
                    <button
                      type="button"
                      className={ROW}
                      onClick={() => setView("big")}
                    >
                      <SearchIcon size={17} className="shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="flex-1">Search models</span>
                      <IconChevronRight
                        size={15}
                        className="ml-auto shrink-0 text-muted-foreground"
                        stroke={2}
                      />
                    </button>
                    <div className="my-1 h-px bg-black/10 dark:bg-white/[0.08]" />
                    {/* Search switch row */}
                    {searchAvailable && (
                      <div
                        role="button"
                        tabIndex={0}
                        aria-disabled={searchDisabled || undefined}
                        title={searchLocked ? "Web search is required for Research mode." : undefined}
                        onClick={() => {
                          if (!searchDisabled) onSearchOnChange(!searchOn);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            if (!searchDisabled) onSearchOnChange(!searchOn);
                          }
                        }}
                        className={`${ROW} justify-between ${
                          searchDisabled ? "opacity-60 cursor-not-allowed" : ""
                        }`}
                      >
                        <span>{searchLocked ? "Search required" : "Search"}</span>
                        <ToggleSwitch checked={searchShown} />
                      </div>
                    )}
                    {/* Reasoning effort — exactly the levels this model supports */}
                    <div
                      className={`flex w-full flex-col rounded-xl px-2.5 py-1.5 ${
                        gatesLocked || levels.length < 2 ? "opacity-60" : ""
                      }`}
                    >
                      <div className="flex items-center justify-between text-[14px]/5 font-medium">
                        <span>Reasoning</span>
                        <span className="text-xs font-normal text-muted-foreground">
                          {thinkingLabel}
                        </span>
                      </div>
                      {levels.length > 1 ? (
                        <ReasoningEffort
                          className="mx-auto mt-1"
                          options={reasoningOptions}
                          value={level}
                          onValueChange={(id) => onThinkingChange(id as ThinkingLevel)}
                          disabled={gatesLocked}
                        />
                      ) : (
                        <span className="mt-0.5 text-xs text-muted-foreground">
                          Fixed reasoning budget for this model.
                        </span>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="p-1">
                    <button
                      type="button"
                      onClick={() => setView("small")}
                      className="flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-[13.5px]/4 font-medium text-muted-foreground transition-colors duration-[120ms] [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground"
                    >
                      <IconArrowLeft size={14} className="shrink-0" />
                      Back
                    </button>
                    <div className="mt-1.5 mb-1 flex items-center gap-1.5">
                      <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] px-3">
                        <IconSearch
                          size={15}
                          className="shrink-0 text-muted-foreground"
                        />
                        <input
                          autoFocus
                          value={query}
                          onChange={(event) => setQuery(event.target.value)}
                          placeholder="Search models"
                          className="h-full min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground text-foreground"
                        />
                      </div>
                      <ModelFilterMenu
                        models={visibleModels}
                        provider={providerFilter}
                        onProviderChange={setProviderFilter}
                        capabilities={capabilityFilters}
                        onCapabilitiesChange={setCapabilityFilters}
                      />
                    </div>
                    {!anyAvailable && (
                      <p className="px-2.5 pb-1.5 text-[12px]/4 text-muted-foreground">
                        No provider keys yet — add one in Settings → API Keys.
                      </p>
                    )}
                    <div className="relative">
                      <div
                        ref={scrollRef}
                        onScroll={onScroll}
                        className="h-56 overflow-y-auto [scrollbar-gutter:stable]"
                      >
                        <div className="flex min-h-full flex-col">
                          {catalog.length === 0 && legacyModels.length === 0 && (
                            <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
                              {trimmed ? (
                                <>No models match &quot;{query.trim()}&quot;</>
                              ) : (
                                "No models wear all those filters"
                              )}
                            </div>
                          )}
                          {catalog.map((model) => (
                            <CatalogRow
                              key={model.key}
                              model={model}
                              selected={value === model.key}
                              favorite={favorites.has(model.key)}
                              onSelect={() => selectModel(model.key)}
                              onToggleFavorite={() => toggleFavorite(model.key)}
                            />
                          ))}
                          {legacyModels.length > 0 && (
                            <>
                              <button
                                type="button"
                                aria-expanded={legacyOpen}
                                onClick={() => setLegacyOpen((prev) => !prev)}
                                className={`${ROW} mt-0.5 py-1.5 text-muted-foreground`}
                              >
                                <IconArchive size={15} className="shrink-0" />
                                {legacyModels.length} legacy{" "}
                                {legacyModels.length === 1 ? "model" : "models"}
                                <IconChevronDown
                                  size={14}
                                  className={`ml-auto shrink-0 transition-transform duration-[180ms] [transition-timing-function:cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none ${
                                    legacyOpen ? "rotate-180" : ""
                                  }`}
                                />
                              </button>
                              <div className="t-disclosure" data-open={String(legacyOpen)}>
                                <div
                                  className="t-disclosure-inner"
                                  {...(!legacyOpen ? { inert: "" } : {})}
                                >
                                  {legacyModels.map((model) => (
                                    <CatalogRow
                                      key={model.key}
                                      model={model}
                                      selected={value === model.key}
                                      favorite={favorites.has(model.key)}
                                      onSelect={() => selectModel(model.key)}
                                      onToggleFavorite={() => toggleFavorite(model.key)}
                                    />
                                  ))}
                                </div>
                              </div>
                            </>
                          )}
                        </div>
                      </div>
                      <ScrollFade side="top" visible={fades.top} from="from-popover" />
                      <ScrollFade
                        side="bottom"
                        visible={fades.bottom}
                        from="from-popover"
                      />
                    </div>
                  </div>
                )}
              </motion.div>
            </AnimatePresence>
          </div>
        </motion.div>
      </PopoverContent>
    </Popover>
  );
}

function CatalogRow({
  model,
  selected,
  favorite,
  onSelect,
  onToggleFavorite,
}: {
  model: ComposerModel;
  selected: boolean;
  favorite: boolean;
  onSelect: () => void;
  onToggleFavorite: () => void;
}) {
  return (
    <div className="group/model relative">
      <button
        type="button"
        onClick={onSelect}
        className={`flex w-full cursor-pointer flex-col gap-1 rounded-xl px-2.5 py-1.5 pr-10 text-left transition-colors duration-[120ms] [transition-timing-function:cubic-bezier(0.23,1,0.32,1)] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-black/[0.05] [@media(hover:hover)_and_(pointer:fine)]:dark:hover:bg-white/[0.08] ${
          model.available === false ? "opacity-60" : ""
        }`}
      >
        <span className="flex items-center gap-2 text-[13.5px]/5 font-medium">
          <ModelGlyph
            model={model}
            size={15}
            className="shrink-0 text-muted-foreground"
          />
          <span className="truncate">{model.fullName ?? model.name}</span>
          {selected && (
            <IconCheck size={14} className="shrink-0 text-foreground" />
          )}
        </span>
        <div className="flex items-center gap-1.5">
          <ModelTags model={model} />
          {model.available === false && (
            <span
              className="flex h-5 items-center rounded-full bg-black/[0.05] px-2 text-[11px]/none font-medium text-muted-foreground dark:bg-white/[0.06]"
              title="Add or replace this provider's key in Settings → API Keys"
            >
              Needs key
            </span>
          )}
        </div>
      </button>
      <button
        type="button"
        aria-label={
          favorite
            ? `Unpin ${model.name} from the quick picker`
            : `Pin ${model.name} to the quick picker`
        }
        aria-pressed={favorite}
        onClick={onToggleFavorite}
        className="absolute top-1.5 right-1.5 flex size-6 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-[background-color,color,transform] duration-[150ms] [transition-timing-function:cubic-bezier(0.23,1,0.32,1)] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-black/[0.05] [@media(hover:hover)_and_(pointer:fine)]:dark:hover:bg-white/[0.08] [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground active:scale-[0.94] active:duration-[90ms] motion-reduce:transform-none"
      >
        {favorite ? <IconStarFilled size={14} /> : <IconStar size={14} />}
      </button>
    </div>
  );
}
