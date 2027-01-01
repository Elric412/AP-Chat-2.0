import { cn } from "@/lib/utils";

export function ToggleSwitch({
  checked = false,
  className = "",
}: {
  checked?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "group relative inline-flex h-5 w-[34px] shrink-0 cursor-pointer items-center rounded-full p-0.5 transition-colors duration-[180ms] [transition-timing-function:cubic-bezier(0.23,1,0.32,1)]",
        checked
          ? "bg-foreground"
          : "bg-white/20 dark:bg-white/15 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-white/25",
        className
      )}
    >
      <span
        className={cn(
          "inline-block h-4 w-4 rounded-full shadow-xs transition-[transform,width] duration-[415ms] [transition-timing-function:var(--spring-snappy)] group-active:w-[20px] group-active:duration-[90ms] motion-reduce:[transition-duration:0.01ms]",
          checked
            ? "translate-x-[14px] group-active:translate-x-[10px] bg-background"
            : "translate-x-0 bg-[#121214] dark:bg-[#0c0c0e]"
        )}
      />
    </span>
  );
}
