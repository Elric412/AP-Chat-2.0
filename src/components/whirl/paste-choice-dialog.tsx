import React, { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

export type PasteChoice = "text" | "attachment";

export function PasteChoiceDialog({
  open,
  charCount,
  onChoose,
  onOpenChange,
}: {
  open: boolean;
  charCount: number;
  onChoose: (choice: PasteChoice, dontAskAgain: boolean) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const [dontAskAgain, setDontAskAgain] = useState(false);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Long Text Detected</DialogTitle>
          <DialogDescription>
            You pasted {charCount} characters. Would you like to attach this as a markdown file or paste inline?
          </DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2 py-2">
          <input
            type="checkbox"
            id="dont-ask"
            checked={dontAskAgain}
            onChange={(e) => setDontAskAgain(e.target.checked)}
            className="size-4 rounded border-border"
          />
          <label htmlFor="dont-ask" className="text-xs text-muted-foreground cursor-pointer">
            Remember my choice and don't ask again
          </label>
        </div>
        <DialogFooter className="gap-2 sm:gap-0">
          <Button
            variant="outline"
            onClick={() => onChoose("text", dontAskAgain)}
          >
            Paste as Text
          </Button>
          <Button
            onClick={() => onChoose("attachment", dontAskAgain)}
          >
            Attach as File
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
