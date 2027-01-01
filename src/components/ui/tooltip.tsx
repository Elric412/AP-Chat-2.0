import * as React from "react";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";

import { useDesktopHover } from "@/hooks/use-media-query";
import { cn } from "@/lib/utils";

const DesktopHoverContext = React.createContext<boolean>(false);

interface TooltipControlValue {
  canShow: boolean;
  hoverEligibleRef: React.MutableRefObject<boolean>;
  suppressedUntilLeaveRef: React.MutableRefObject<boolean>;
  closeTooltip: () => void;
}

const TooltipControlContext = React.createContext<TooltipControlValue | null>(null);

const TooltipProvider: React.FC<
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Provider>
> = ({ children, ...props }) => {
  const canShow = useDesktopHover();

  return (
    <DesktopHoverContext.Provider value={canShow}>
      <TooltipPrimitive.Provider {...props}>{children}</TooltipPrimitive.Provider>
    </DesktopHoverContext.Provider>
  );
};
TooltipProvider.displayName = TooltipPrimitive.Provider.displayName;

const Tooltip: React.FC<
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Root>
> = ({ open: openProp, defaultOpen = false, onOpenChange, ...props }) => {
  const canShow = React.useContext(DesktopHoverContext);
  const isControlled = openProp !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const open = canShow ? (isControlled ? openProp : uncontrolledOpen) : false;

  const openRef = React.useRef(open);
  openRef.current = open;
  const hoverEligibleRef = React.useRef(false);
  const suppressedUntilLeaveRef = React.useRef(false);

  const setOpen = React.useCallback(
    (next: boolean) => {
      if (next === openRef.current) return;
      openRef.current = next;
      if (!isControlled) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [isControlled, onOpenChange],
  );

  const closeTooltip = React.useCallback(() => {
    hoverEligibleRef.current = false;
    setOpen(false);
  }, [setOpen]);

  React.useEffect(() => {
    if (!canShow) {
      hoverEligibleRef.current = false;
      suppressedUntilLeaveRef.current = false;
      if (!isControlled && uncontrolledOpen) {
        openRef.current = false;
        setUncontrolledOpen(false);
      }
    }
  }, [canShow, isControlled, uncontrolledOpen]);

  // Block focus-triggered and post-click opens; Radix opens on focus when closing popovers restores it.
  const handleOpenChange = React.useCallback(
    (next: boolean) => {
      if (!next) {
        setOpen(false);
        return;
      }
      if (!canShow || !hoverEligibleRef.current || suppressedUntilLeaveRef.current) {
        return;
      }
      setOpen(true);
    },
    [canShow, setOpen],
  );

  const controlValue = React.useMemo<TooltipControlValue>(
    () => ({ canShow, hoverEligibleRef, suppressedUntilLeaveRef, closeTooltip }),
    [canShow, closeTooltip],
  );

  return (
    <TooltipControlContext.Provider value={controlValue}>
      <TooltipPrimitive.Root
        open={open}
        onOpenChange={handleOpenChange}
        {...props}
      />
    </TooltipControlContext.Provider>
  );
};

const TooltipTrigger = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Trigger>
>(({ onPointerEnter, onPointerMove, onPointerLeave, onPointerDown, onClick, ...props }, ref) => {
  const control = React.useContext(TooltipControlContext);

  const handlePointerHover = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (!control || !control.canShow) return;
    if (event.pointerType !== "mouse" || event.buttons !== 0) {
      control.closeTooltip();
      return;
    }
    if (!control.suppressedUntilLeaveRef.current) {
      control.hoverEligibleRef.current = true;
    }
  };

  return (
    <TooltipPrimitive.Trigger
      ref={ref}
      onPointerEnter={(event) => {
        onPointerEnter?.(event);
        handlePointerHover(event);
      }}
      onPointerMove={(event) => {
        onPointerMove?.(event);
        handlePointerHover(event);
      }}
      onPointerLeave={(event) => {
        onPointerLeave?.(event);
        if (!control) return;
        control.suppressedUntilLeaveRef.current = false;
        control.closeTooltip();
      }}
      onPointerDown={(event) => {
        onPointerDown?.(event);
        if (!control) return;
        control.suppressedUntilLeaveRef.current = true;
        control.closeTooltip();
      }}
      onClick={(event) => {
        onClick?.(event);
        if (!control) return;
        control.suppressedUntilLeaveRef.current = true;
        control.closeTooltip();
      }}
      {...props}
    />
  );
});
TooltipTrigger.displayName = TooltipPrimitive.Trigger.displayName;

const TooltipContent = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 4, ...props }, ref) => {
  const canShow = React.useContext(DesktopHoverContext);
  if (!canShow) return null;

  return (
    <TooltipPrimitive.Content
      ref={ref}
      sideOffset={sideOffset}
      className={cn(
        "z-50 overflow-hidden rounded-md border bg-popover px-3 py-1.5 text-sm text-popover-foreground shadow-md ui-surface",
        className,
      )}
      {...props}
    />
  );
});
TooltipContent.displayName = TooltipPrimitive.Content.displayName;

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
