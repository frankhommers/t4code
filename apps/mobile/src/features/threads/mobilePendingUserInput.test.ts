import { describe, expect, it } from "vite-plus/test";

import {
  buildMobileUserInputAnswers,
  countAnsweredMobileQuestions,
  isMobileUserInputOptionSelected,
  resolveMobileUserInputAnswer,
  setMobileUserInputCustomAnswer,
  shouldExpandPendingUserInput,
  splitAnswerPrimaryAndNote,
  splitRecommendedOptionLabel,
  toggleMobileUserInputOptionSelection,
} from "./mobilePendingUserInput";
import { derivePendingUserInputMaxHeight } from "./pendingUserInputLayout";

const singleQuestion = {
  id: "q1",
  header: "Scope",
  question: "Keep per-period filter?",
  options: [
    { label: "Remove (Recommended)", description: "Simpler menu" },
    { label: "Keep in menu", description: "Matches spec" },
  ],
  multiSelect: false,
} as const;

const multiQuestion = {
  id: "q2",
  header: "Targets",
  question: "Which platforms?",
  options: [
    { value: "1", label: "iOS" },
    { value: "2", label: "macOS" },
  ],
  multiSelect: true,
} as const;

describe("mobilePendingUserInput", () => {
  it("keeps custom supplementary note when selecting or toggling options", () => {
    const selected = toggleMobileUserInputOptionSelection(
      singleQuestion,
      undefined,
      "Remove (Recommended)",
    );
    const withNote = setMobileUserInputCustomAnswer(
      singleQuestion,
      selected,
      "Keep a hidden toggle in Settings",
    );

    expect(isMobileUserInputOptionSelected(singleQuestion, withNote, "Remove (Recommended)")).toBe(
      true,
    );
    expect(resolveMobileUserInputAnswer(singleQuestion, withNote)).toBe(
      "Remove (Recommended)\n\nKeep a hidden toggle in Settings",
    );

    // Switching options preserves the typed note.
    const switched = toggleMobileUserInputOptionSelection(singleQuestion, withNote, "Keep in menu");
    expect(isMobileUserInputOptionSelected(singleQuestion, switched, "Keep in menu")).toBe(true);
    expect(switched.customAnswer).toBe("Keep a hidden toggle in Settings");
    expect(resolveMobileUserInputAnswer(singleQuestion, switched)).toBe(
      "Keep in menu\n\nKeep a hidden toggle in Settings",
    );

    // Tapping the active single-select option again deselects it while preserving the note.
    const deselected = toggleMobileUserInputOptionSelection(
      singleQuestion,
      switched,
      "Keep in menu",
    );
    expect(isMobileUserInputOptionSelected(singleQuestion, deselected, "Keep in menu")).toBe(false);
    expect(resolveMobileUserInputAnswer(singleQuestion, deselected)).toBe(
      "Keep a hidden toggle in Settings",
    );
  });

  it("combines multi-select options with a supplementary note on the last selected value", () => {
    const s1 = toggleMobileUserInputOptionSelection(multiQuestion, undefined, "1");
    const s2 = toggleMobileUserInputOptionSelection(multiQuestion, s1, "2");
    const withNote = setMobileUserInputCustomAnswer(multiQuestion, s2, "Start with iOS first");

    expect(isMobileUserInputOptionSelected(multiQuestion, withNote, "1")).toBe(true);
    expect(isMobileUserInputOptionSelected(multiQuestion, withNote, "2")).toBe(true);
    expect(resolveMobileUserInputAnswer(multiQuestion, withNote)).toEqual([
      "1",
      "2\n\nStart with iOS first",
    ]);
  });

  it("builds complete answers and counts answered questions accurately", () => {
    const drafts = {
      q1: { selectedOptionValues: ["Keep in menu"] },
      q2: {},
    };
    expect(countAnsweredMobileQuestions([singleQuestion, multiQuestion], drafts)).toBe(2);
    expect(buildMobileUserInputAnswers([singleQuestion, multiQuestion], drafts)).toEqual({
      q1: "Keep in menu",
      q2: [],
    });

    const requiredMulti = { ...multiQuestion, required: true };
    expect(countAnsweredMobileQuestions([singleQuestion, requiredMulti], drafts)).toBe(1);
    expect(buildMobileUserInputAnswers([singleQuestion, requiredMulti], drafts)).toBeNull();
  });

  it("enforces minSelections on multi-select questions even when a supplementary note is typed", () => {
    const minTwoMulti = { ...multiQuestion, required: true, minSelections: 2 };
    expect(
      resolveMobileUserInputAnswer(minTwoMulti, {
        selectedOptionValues: ["1"],
        customAnswer: "with extra context",
      }),
    ).toBeNull();
    expect(
      resolveMobileUserInputAnswer(minTwoMulti, {
        selectedOptionValues: ["1", "2"],
        customAnswer: "with extra context",
      }),
    ).toEqual(["1", "2\n\nwith extra context"]);
  });

  it("splits recommended suffixes cleanly without mutating plain labels", () => {
    expect(splitRecommendedOptionLabel("去掉（推荐）")).toEqual({
      title: "去掉",
      recommended: true,
    });
    expect(splitRecommendedOptionLabel("Remove (Recommended)")).toEqual({
      title: "Remove",
      recommended: true,
    });
    expect(splitRecommendedOptionLabel("留在菜单里")).toEqual({
      title: "留在菜单里",
      recommended: false,
    });
  });

  it("splits combined primary answer and supplementary note", () => {
    expect(splitAnswerPrimaryAndNote("去掉（推荐）\n\n留个开关")).toEqual({
      primary: "去掉（推荐）",
      note: "留个开关",
    });
    expect(splitAnswerPrimaryAndNote("去掉（推荐）")).toEqual({
      primary: "去掉（推荐）",
      note: null,
    });
  });

  it("expands max height for multi-question or long prompts while keeping short single prompts compact", () => {
    expect(shouldExpandPendingUserInput([singleQuestion])).toBe(false);
    expect(shouldExpandPendingUserInput([singleQuestion, multiQuestion])).toBe(true);
    expect(
      derivePendingUserInputMaxHeight({
        windowHeight: 900,
        keyboardHeight: 0,
        navigationHeaderHeight: 100,
        composerOverlapHeight: 34,
        expandToFullAvailableHeight: false,
      }),
    ).toBe(560);
    expect(
      derivePendingUserInputMaxHeight({
        windowHeight: 900,
        keyboardHeight: 0,
        navigationHeaderHeight: 100,
        composerOverlapHeight: 34,
        expandToFullAvailableHeight: true,
      }),
    ).toBe(754);
  });
});
