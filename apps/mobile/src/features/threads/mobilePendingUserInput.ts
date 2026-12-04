import {
  normalizeSelectedOptionValues,
  resolvePendingUserInputAnswer,
  setPendingUserInputCustomAnswer,
  type PendingUserInputAnswer,
  type PendingUserInputDraftAnswer,
  type PendingUserInputQuestion,
} from "@t3tools/client-runtime/state/pending-user-input";

const RECOMMENDED_SUFFIX_PATTERN = /\s*(?:（推荐）|\(推荐\)|\(Recommended\))\s*$/i;

export function splitRecommendedOptionLabel(label: string): {
  readonly title: string;
  readonly recommended: boolean;
} {
  const trimmed = label.trim();
  if (!RECOMMENDED_SUFFIX_PATTERN.test(trimmed)) {
    return { title: label, recommended: false };
  }
  const stripped = trimmed.replace(RECOMMENDED_SUFFIX_PATTERN, "").trim();
  if (stripped.length === 0) {
    return { title: label, recommended: false };
  }
  return { title: stripped, recommended: true };
}

export function splitAnswerPrimaryAndNote(answerText: string): {
  readonly primary: string;
  readonly note: string | null;
} {
  const marker = answerText.indexOf("\n\n");
  if (marker < 0) {
    return { primary: answerText, note: null };
  }
  const primary = answerText.slice(0, marker).trim();
  const note = answerText.slice(marker + 2).trim();
  if (primary.length === 0 || note.length === 0) {
    return { primary: answerText, note: null };
  }
  return { primary, note };
}

export function shouldExpandPendingUserInput(
  questions:
    | ReadonlyArray<{
        readonly header?: string;
        readonly question: string;
        readonly options: ReadonlyArray<{
          readonly label: string;
          readonly description?: string;
        }>;
      }>
    | undefined,
): boolean {
  if (!questions || questions.length === 0) return false;
  if (questions.length >= 2) return true;
  const first = questions[0]!;
  if (first.options.length >= 4) return true;
  const textLength =
    (first.header?.length ?? 0) +
    first.question.length +
    first.options.reduce(
      (sum, option) => sum + option.label.length + (option.description?.length ?? 0),
      0,
    );
  return textLength >= 220;
}

function resolveOptionValue(question: PendingUserInputQuestion, value: string): string | null {
  if (question.options.some((option) => option.value === value)) {
    return value;
  }
  const label = value.trim();
  return label.length > 0 &&
    question.options.some((option) => option.value === undefined && option.label.trim() === label)
    ? label
    : null;
}

export function isMobileUserInputOptionSelected(
  question: PendingUserInputQuestion,
  draft: PendingUserInputDraftAnswer | undefined,
  optionValue: string,
): boolean {
  const resolved = resolveOptionValue(question, optionValue);
  return (
    resolved !== null &&
    normalizeSelectedOptionValues(question, draft?.selectedOptionValues).includes(resolved)
  );
}

/**
 * Toggles an option while keeping any typed supplementary note intact.
 * Tapping the active single-select option again deselects it.
 */
export function toggleMobileUserInputOptionSelection(
  question: PendingUserInputQuestion,
  draft: PendingUserInputDraftAnswer | undefined,
  optionValue: string,
): PendingUserInputDraftAnswer {
  const resolved = resolveOptionValue(question, optionValue);
  if (resolved === null) {
    return draft ?? {};
  }

  const preservedCustom =
    question.allowCustomAnswer === false || question.initialAnswer !== undefined
      ? ""
      : (draft?.customAnswer ?? "");
  const currentSelected = normalizeSelectedOptionValues(question, draft?.selectedOptionValues);

  if (question.multiSelect) {
    const nextSelected = currentSelected.includes(resolved)
      ? currentSelected.filter((entry) => entry !== resolved)
      : [...currentSelected, resolved];
    return {
      customAnswer: preservedCustom,
      ...(nextSelected.length > 0 ? { selectedOptionValues: nextSelected } : {}),
    };
  }

  const nextSelected = currentSelected[0] === resolved ? [] : [resolved];
  return {
    customAnswer: preservedCustom,
    ...(nextSelected.length > 0 ? { selectedOptionValues: nextSelected } : {}),
  };
}

/**
 * Updates custom/supplementary text while keeping selected option(s) intact.
 */
export function setMobileUserInputCustomAnswer(
  question: PendingUserInputQuestion,
  draft: PendingUserInputDraftAnswer | undefined,
  customAnswer: string,
): PendingUserInputDraftAnswer {
  if (question.allowCustomAnswer === false) {
    return draft ?? {};
  }
  if (question.initialAnswer !== undefined) {
    return setPendingUserInputCustomAnswer(question, draft, customAnswer);
  }
  const selectedOptionValues = normalizeSelectedOptionValues(question, draft?.selectedOptionValues);
  return {
    customAnswer,
    ...(selectedOptionValues.length > 0 ? { selectedOptionValues } : {}),
  };
}

export function resolveMobileUserInputAnswer(
  question: PendingUserInputQuestion,
  draft: PendingUserInputDraftAnswer | undefined,
): PendingUserInputAnswer | null {
  if (draft?.attachmentsBlocked) return null;
  if (question.allowCustomAnswer === false || question.initialAnswer !== undefined) {
    return resolvePendingUserInputAnswer(question, draft);
  }

  const selected = normalizeSelectedOptionValues(question, draft?.selectedOptionValues);
  const trimmedCustom = typeof draft?.customAnswer === "string" ? draft.customAnswer.trim() : "";

  if (selected.length > 0 && trimmedCustom.length > 0) {
    if (question.multiSelect) {
      if (selected.length < (question.minSelections ?? 1)) {
        return null;
      }
      const head = selected.slice(0, -1);
      const last = selected[selected.length - 1]!;
      return [...head, `${last}\n\n${trimmedCustom}`];
    }
    return `${selected[0]}\n\n${trimmedCustom}`;
  }

  return resolvePendingUserInputAnswer(question, draft);
}

export function buildMobileUserInputAnswers(
  questions: ReadonlyArray<PendingUserInputQuestion>,
  draftAnswers: Record<string, PendingUserInputDraftAnswer>,
): Record<string, PendingUserInputAnswer> | null {
  const entries: Array<[string, PendingUserInputAnswer]> = [];
  for (const question of questions) {
    const answer = resolveMobileUserInputAnswer(question, draftAnswers[question.id]);
    if (answer === null) {
      return null;
    }
    entries.push([question.id, answer]);
  }
  return Object.fromEntries(entries);
}

export function countAnsweredMobileQuestions(
  questions: ReadonlyArray<PendingUserInputQuestion>,
  draftAnswers: Record<string, PendingUserInputDraftAnswer>,
): number {
  let count = 0;
  for (const question of questions) {
    if (resolveMobileUserInputAnswer(question, draftAnswers[question.id]) !== null) {
      count += 1;
    }
  }
  return count;
}
