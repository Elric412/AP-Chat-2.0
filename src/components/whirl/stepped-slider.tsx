import { cn } from "@/lib/utils";

export function SteppedSlider({
  index = 0,
  count = 3,
  onIndexChange,
  className = "",
  "aria-label": ariaLabel,
}: {
  index: number;
  count: number;
  onIndexChange: (index: number) => void;
  className?: string;
  "aria-label"?: string;
  getValueText?: (index: number) => string;
}) {
  const stops = Math.max(2, count);
  const ratio = count > 1 ? index / (count - 1) : 0;
  // Track is w-[48px] with 2px padding, thumb is 16px. Available travel = 48 - 4 - 16 = 28px.
  const travelPx = ratio * 28;

  return (
    <div
      role="slider"
      aria-label={ariaLabel}
      aria-valuenow={index}
      aria-valuemin={0}
      aria-valuemax={count - 1}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight" || e.key === "ArrowUp") {
          e.preventDefault();
          onIndexChange(Math.min(count - 1, index + 1));
        } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
          e.preventDefault();
          onIndexChange(Math.max(0, index - 1));
        }
      }}
      className={cn(
        "relative flex h-5 w-[48px] cursor-pointer items-center select-none rounded-full bg-white/20 dark:bg-white/15 p-0.5 transition-colors duration-[130ms] [transition-timing-function:cubic-bezier(0.23,1,0.32,1)] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-white/25",
        className
      )}
      onClick={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        const clickRatio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const nearest = Math.round(clickRatio * (stops - 1));
        onIndexChange(nearest);
      }}
    >
      <div
        className="size-4 rounded-full bg-[#121214] dark:bg-[#0c0c0e] shadow-xs transition-transform duration-[150ms] [transition-timing-function:cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none"
        style={{ transform: `translateX(${travelPx}px)` }}
      />
    </div>
  );
}
