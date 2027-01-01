export type QuestionSpec = {
  id: string;
  type?: string;
  question: string;
  options?: string[];
};

export type QuestionAnswer = {
  questionId: string;
  answer: string | string[];
};

export type ComposerQuestion = {
  key: string;
  questions: QuestionSpec[];
};

export function serializeAnswers(
  _questions: QuestionSpec[],
  answers: QuestionAnswer[],
): string {
  return answers
    .map((a) => (Array.isArray(a.answer) ? a.answer.join(", ") : a.answer))
    .join("\n");
}

export function findPendingQuestion(
  _messages?: unknown[],
): { messageId: string; questions: QuestionSpec[] } | null {
  return null;
}
