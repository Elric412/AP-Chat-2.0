import React from "react";
import { cn } from "@/lib/utils";
import { soundManager, type UISound } from "@/lib/sound";

export interface SquishButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  children?: React.ReactNode;
  sound?: UISound | false;
}

export const SquishButton = React.forwardRef<HTMLButtonElement, SquishButtonProps>(
  ({ className, children, sound = "ui.click", onClick, ...props }, ref) => {
    const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
      if (!props.disabled && sound !== false && !e.defaultPrevented) {
        soundManager.play(sound);
      }
      onClick?.(e);
    };

    return (
      <button
        ref={ref}
        type="button"
        className={cn(
          "inline-flex items-center justify-center font-medium transition-[transform,background-color,color,opacity] duration-[160ms] [transition-timing-function:cubic-bezier(0.23,1,0.32,1)] active:scale-[0.96] active:duration-[90ms] cursor-pointer select-none outline-none disabled:pointer-events-none bg-primary text-primary-foreground [@media(hover:hover)_and_(pointer:fine)]:hover:bg-primary/90 motion-reduce:transform-none motion-reduce:transition-colors",
          className
        )}
        onClick={handleClick}
        {...props}
      >
        {children}
      </button>
    );
  }
);

SquishButton.displayName = "SquishButton";
