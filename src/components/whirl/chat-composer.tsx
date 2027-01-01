"use client";

import { memo, useCallback, type ComponentProps } from "react";

import { DEFAULT_DRAFT_KEY, setComposerDraft, useComposerDraft } from "@/lib/composer-draft";
import { Composer } from "./composer";

/**
 * The composer bound to one persistent draft.
 *
 * `draftKey` is the conversation id (or `new` for the homepage), so returning
 * to a conversation restores its own text and never shows another chat's.
 */
export const ChatComposer = memo(function ChatComposer(
  props: Omit<ComponentProps<typeof Composer>, "value" | "onValueChange"> & {
    draftKey?: string;
  },
) {
  const { draftKey = DEFAULT_DRAFT_KEY, ...composerProps } = props;
  const value = useComposerDraft(draftKey);
  const handleValueChange = useCallback(
    (next: string) => setComposerDraft(next, draftKey),
    [draftKey],
  );
  return (
    <Composer
      {...composerProps}
      value={value}
      onValueChange={handleValueChange}
    />
  );
});
