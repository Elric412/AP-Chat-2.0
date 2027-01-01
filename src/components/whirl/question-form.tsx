import React from "react";
import type { ComposerQuestion, QuestionAnswer } from "@/lib/questions";
import type { FileLike } from "@/lib/attachments";
import { Button } from "@/components/ui/button";

export function QuestionForm({
  question,
  attachments: _attachments,
  rejectionFor: _rejectionFor,
  onDismiss,
  onSubmit,
}: {
  question: ComposerQuestion;
  attachments?: unknown;
  rejectionFor?: (file: FileLike) => string | null;
  onDismiss: () => void;
  onSubmit: (answers: QuestionAnswer[]) => void;
}) {
  const [answers, setAnswers] = React.useState<Record<string, string>>({});

  return (
    <div className="flex flex-col gap-3 p-4">
      <div className="flex items-center justify-between">
        <span className="text-sm font-semibold">Question</span>
        <button
          type="button"
          onClick={onDismiss}
          className="text-xs text-muted-foreground hover:text-foreground cursor-pointer"
        >
          Dismiss
        </button>
      </div>
      <div className="flex flex-col gap-2">
        {question.questions.map((q) => (
          <div key={q.id} className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">{q.question}</span>
            <input
              type="text"
              value={answers[q.id] ?? ""}
              onChange={(e) =>
                setAnswers((prev) => ({ ...prev, [q.id]: e.target.value }))
              }
              className="rounded-md border border-border bg-transparent px-2.5 py-1.5 text-xs outline-none"
            />
          </div>
        ))}
      </div>
      <Button
        size="sm"
        onClick={() => {
          const list = Object.entries(answers).map(([questionId, answer]) => ({
            questionId,
            answer,
          }));
          onSubmit(list);
        }}
      >
        Submit Answers
      </Button>
    </div>
  );
}
