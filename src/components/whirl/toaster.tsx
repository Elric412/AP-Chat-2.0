"use client";

import { forwardRef } from "react";
import { IconRefresh, IconTrashFilled } from "@tabler/icons-react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";

import { EASE_OUT, pinRasterPath } from "@/lib/motion";
import { setToasterHovered, useToasts, type Toast } from "@/lib/toasts";
import { Button } from "@/components/ui/button";

const ToastCard = forwardRef<HTMLDivElement, { toast: Toast }>(function ToastCard(
  { toast },
  ref,
) {
  const reduced = useReducedMotion();

  return (
    <motion.div
      ref={ref}
      layout={!reduced}
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 12, scale: 0.97, filter: "blur(2px)" }}
      animate={{
        opacity: 1,
        y: 0,
        scale: 1,
        filter: "blur(0px)",
        transition: reduced ? { duration: 0.12 } : { duration: 0.26, ease: EASE_OUT },
      }}
      exit={
        reduced
          ? { opacity: 0, transition: { duration: 0.1 } }
          : { opacity: 0, y: 6, scale: 0.97, filter: "blur(2px)", transition: { duration: 0.14, ease: EASE_OUT } }
      }
      transformTemplate={pinRasterPath}
      className="raised pointer-events-auto flex w-[min(20rem,calc(100vw-2rem))] items-center gap-2.5 rounded-xl bg-popover py-2 pr-2 pl-3 text-popover-foreground ring-1 ring-border"
    >
      {toast.kind === "delete" && (
        <IconTrashFilled size={15} className="shrink-0 text-muted-foreground" />
      )}
      {toast.kind === "update" && (
        <IconRefresh size={15} className="shrink-0 text-muted-foreground" />
      )}
      <span className="min-w-0 flex-1 line-clamp-2 break-words text-sm">{toast.message}</span>
      {toast.action && (
        <Button
          variant="ghost"
          size="sm"
          className="shrink-0 font-semibold"
          onClick={toast.action.onAction}
        >
          {toast.action.label}
        </Button>
      )}
    </motion.div>
  );
});

/* Fixed viewport for app toasts (delete + undo lives here). Mounted once
   in the shell; newest toast lands at the bottom. */
export function Toaster() {
  const toasts = useToasts();

  return (
    <div
      className="pointer-events-none fixed right-4 bottom-4 z-50 flex flex-col items-end gap-2"
      onPointerEnter={(e) => {
        if (e.pointerType !== "touch") setToasterHovered(true);
      }}
      onPointerLeave={() => setToasterHovered(false)}
    >
      <AnimatePresence mode="popLayout">
        {toasts.map((toast) => (
          <ToastCard key={toast.id} toast={toast} />
        ))}
      </AnimatePresence>
    </div>
  );
}
