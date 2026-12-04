import { Button } from "../../components/ui/Button";
import { QuestionAttachments } from "./QuestionAttachments";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import type { ThreadUserInputQuestion } from "@t3tools/client-runtime/state/thread-requests";
import {
  markdownProseDirection,
  textDirection,
  type TextDirection,
} from "@t3tools/shared/textDirection";
import { useNavigation } from "@react-navigation/native";
import { Plural, T, useGT, Var, plural, part } from "gt-react-native";
import { useRef } from "react";
import { Platform, Pressable, ScrollView, View, type LayoutChangeEvent } from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  type DerivedValue,
  type SharedValue,
} from "react-native-reanimated";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { cn } from "../../lib/cn";
import { resolveMarkdownLinkPresentation } from "../../lib/markdownLinks";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import {
  fileRoutePathSegments,
  resolveFileLinkPath,
  resolveWorkspaceRelativeFilePath,
} from "../files/filePath";
import { useLiveThreadLinkLabels } from "../../state/entities";
import { type PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import {
  countAnsweredMobileQuestions,
  isMobileUserInputOptionSelected,
  splitRecommendedOptionLabel,
} from "./mobilePendingUserInput";
import type { PendingUserInput } from "../../lib/threadActivity";

export interface PendingUserInputCardProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly canOperateThread: boolean;
  readonly pendingUserInput: PendingUserInput;
  readonly maxHeight: DerivedValue<number>;
  readonly collapsed: boolean;
  readonly onToggleCollapsed: () => void;
  readonly onStopThread?: () => void;
  readonly cardProgress: SharedValue<number>;
  readonly cardCoverage: SharedValue<number>;
  readonly onLayout?: (event: LayoutChangeEvent) => void;
  readonly onInputFocusChange?: (focused: boolean) => void;
  readonly drafts: Record<string, PendingUserInputDraftAnswer>;
  readonly answers: Record<string, string | ReadonlyArray<string>> | null;
  readonly respondingUserInputId: RuntimeRequestId | null;
  readonly onSelectOption: (
    requestId: RuntimeRequestId,
    question: ThreadUserInputQuestion,
    value: string,
  ) => void;
  readonly onChangeCustomAnswer: (
    requestId: RuntimeRequestId,
    questionId: string,
    customAnswer: string,
  ) => void;
  readonly onSubmit: () => Promise<unknown>;
  readonly onDismiss: () => Promise<unknown>;
}

function proseDirectionStyle(text: string, setDirection: TextDirection | undefined) {
  const direction = textDirection(text);
  return {
    ...(direction ? { direction, writingDirection: direction } : null),
    textAlign: (direction === "rtl") === (setDirection === "rtl") ? "left" : "right",
  } as const;
}

function QuestionText(props: {
  readonly markdown: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly setDirection: TextDirection | undefined;
  readonly preserveSoftBreaks?: boolean;
}) {
  const styles = useMarkdownPreviewStyles();
  const markdown = useLiveThreadLinkLabels(props.markdown, props.environmentId);
  const navigation = useNavigation();
  const openPullRequest = useOpenPullRequest();
  const openLink = (href: string) => {
    const link = resolveMarkdownLinkPresentation(href);
    if (link.kind !== "file") {
      void openPullRequest(href);
      return;
    }
    const path = resolveFileLinkPath(props.workspaceRoot, link.path);
    if (path === null) return;
    navigation.navigate("ThreadFile", {
      environmentId: String(props.environmentId),
      threadId: String(props.threadId),
      path: fileRoutePathSegments(
        resolveWorkspaceRelativeFilePath(props.workspaceRoot, path) ?? path,
      ),
      ...(link.line ? { line: String(link.line) } : {}),
    });
  };
  return (
    <SelectableMarkdownText
      markdown={markdown}
      textStyle={styles.nativeTextStyle}
      writingDirection={markdownProseDirection(markdown)}
      // Android's renderer aligns relative to each paragraph's direction.
      textAlign={
        Platform.OS === "android" ? undefined : props.setDirection === "rtl" ? "right" : "left"
      }
      onLinkPress={openLink}
      preserveSoftBreaks={props.preserveSoftBreaks}
    />
  );
}

export function PendingUserInputCard(props: PendingUserInputCardProps) {
  const gt = useGT();
  const questionCount = props.pendingUserInput.questions.length;
  const answeredCount = countAnsweredMobileQuestions(
    props.pendingUserInput.questions,
    props.drafts,
  );
  const canRespond = props.pendingUserInput.responseCapability !== "not_resumable";
  const isResponding = props.respondingUserInputId === props.pendingUserInput.requestId;
  const responseDisabled = !canRespond || isResponding;
  const setDirection = markdownProseDirection(
    props.pendingUserInput.questions
      .flatMap((question) => [
        question.header,
        question.question,
        ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
      ])
      .join(" "),
  );

  const { cardCoverage, cardProgress, maxHeight } = props;
  const barHeightRef = useRef(0);
  const cardHeightRef = useRef(0);
  const cardHeight = useSharedValue(0);
  const notifyCoverage = () => {
    // The card resizes with the keyboard every frame, so easing each sample would leave the
    // feed inset and floating controls trailing it.
    cardCoverage.set(Math.max(0, cardHeightRef.current - barHeightRef.current));
  };
  const handleBarLayout = (event: LayoutChangeEvent) => {
    barHeightRef.current = event.nativeEvent.layout.height;
    notifyCoverage();
  };
  const handleCardLayout = (event: LayoutChangeEvent) => {
    cardHeightRef.current = event.nativeEvent.layout.height;
    cardHeight.set(event.nativeEvent.layout.height);
    notifyCoverage();
  };
  const cardAnimatedStyle = useAnimatedStyle(() => {
    const progress = cardProgress.value;
    const travel = Platform.OS === "android" ? cardCoverage.value : cardHeight.value;
    return {
      maxHeight: maxHeight.value,
      opacity:
        Platform.OS === "android"
          ? Math.min(1, (progress * cardHeight.value) / Math.max(1, cardHeight.value - travel))
          : 1,
      transform: [{ translateY: (1 - progress) * travel }],
    };
  });
  // Android hit-tests inside the parent; its height is also the space the card takes below the feed.
  const androidBoundsStyle = useAnimatedStyle(() => ({
    paddingTop: cardCoverage.value * cardProgress.value,
  }));
  const overlayHeightStyle = useAnimatedStyle(() => ({ height: maxHeight.value }));

  const stopButton = props.onStopThread ? (
    <ControlPill
      accessibilityLabel={gt({ context: "verb, stops the thread" })`Stop`}
      icon="stop.fill"
      variant="danger"
      className="h-9 w-9"
      disabled={!props.canOperateThread}
      onPress={props.onStopThread}
    />
  ) : null;
  const bar = (
    <View
      onLayout={handleBarLayout}
      pointerEvents={props.collapsed ? "auto" : "none"}
      accessibilityElementsHidden={!props.collapsed}
      importantForAccessibility={props.collapsed ? "auto" : "no-hide-descendants"}
      className="flex-row items-center gap-2 rounded-full border border-border bg-card-alt py-1.5 pl-4 pr-1.5"
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`${plural(
          { count: questionCount },
          {
            one: part`Expand user input, ${{ count: questionCount }} question`,
            other: part`Expand user input, ${{ count: questionCount }} questions`,
          },
        )}`}
        onPress={props.onToggleCollapsed}
        className="min-h-10 flex-1 flex-row items-center gap-2 active:opacity-70"
      >
        <Text className="font-t3-bold text-2xs uppercase tracking-[1.1px] text-foreground-secondary">
          <T>User input needed</T>
        </Text>
        <Text className="font-sans text-xs text-foreground-muted">
          <T>
            <Plural
              n={questionCount}
              one={
                <>
                  <Var>{questionCount}</Var> question
                </>
              }
            >
              <Var>{questionCount}</Var> questions
            </Plural>
          </T>
        </Text>
        <View className="flex-1" />
        <SymbolView
          name="chevron.up"
          size={12}
          tintColorClassName={"accent-icon-subtle"}
          type="monochrome"
        />
      </Pressable>
      {stopButton}
    </View>
  );
  const card = (
    <Animated.View
      onLayout={handleCardLayout}
      pointerEvents={props.collapsed ? "none" : "auto"}
      accessibilityElementsHidden={props.collapsed}
      importantForAccessibility={props.collapsed ? "no-hide-descendants" : "auto"}
      className="overflow-hidden rounded-[24px] border border-border bg-card-alt"
      style={cardAnimatedStyle}
    >
      <View className="flex-row items-center gap-2 border-b border-border-subtle px-4 py-3">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Collapse user input`}
          onPress={props.onToggleCollapsed}
          className="flex-1 flex-row items-center gap-2"
        >
          <View className="min-w-0 flex-1 flex-row items-baseline gap-2">
            <Text className="font-t3-bold text-base text-foreground">
              <T>Fill in the pending answers</T>
            </Text>
            {questionCount > 1 ? (
              <Text className="font-sans text-xs tabular-nums text-foreground-tertiary">
                {`${answeredCount} / ${questionCount}`}
              </Text>
            ) : null}
          </View>
          <View className="h-8 w-8 items-center justify-center rounded-full bg-subtle-strong">
            <SymbolView
              name="chevron.down"
              size={13}
              tintColorClassName={"accent-icon-subtle"}
              type="monochrome"
            />
          </View>
        </Pressable>
        {stopButton}
      </View>
      <ScrollView
        bounces={false}
        className="min-h-0"
        contentContainerClassName="px-4 pb-3 pt-1"
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
        showsVerticalScrollIndicator={false}
        style={{ flexShrink: 1 }}
      >
        {!canRespond ? (
          <Text className="pt-2.5 font-sans text-sm leading-5 text-foreground-muted">
            <T>
              The provider process for this request is no longer available. Interrupt or restart the
              run to continue.
            </T>
          </Text>
        ) : null}
        {props.pendingUserInput.questions.map((question, questionIndex) => {
          const draft = props.drafts[question.id];
          const hasSelectedOption = question.options.some((option) =>
            isMobileUserInputOptionSelected(question, draft, option.value ?? option.label.trim()),
          );
          const headerText = question.header.trim();
          return (
            <View
              key={question.id}
              className={cn("gap-2.5 py-3.5", questionIndex > 0 && "border-t border-border-subtle")}
            >
              {questionCount > 1 || headerText.length > 0 ? (
                <View className="flex-row items-center gap-1.5">
                  {questionCount > 1 ? (
                    <Text className="font-t3-medium text-xs tabular-nums text-foreground-tertiary">
                      {`${questionIndex + 1}`}
                    </Text>
                  ) : null}
                  {questionCount > 1 && headerText.length > 0 ? (
                    <Text className="font-sans text-xs text-foreground-tertiary">·</Text>
                  ) : null}
                  {headerText.length > 0 ? (
                    <Text
                      className="min-w-0 flex-1 font-t3-medium text-xs text-foreground-muted"
                      style={proseDirectionStyle(headerText, setDirection)}
                    >
                      {headerText}
                    </Text>
                  ) : null}
                </View>
              ) : null}
              <QuestionText
                markdown={question.question}
                environmentId={props.environmentId}
                threadId={props.threadId}
                workspaceRoot={props.workspaceRoot}
                setDirection={setDirection}
                preserveSoftBreaks
              />
              {question.options.length > 0 ? (
                <View className="overflow-hidden rounded-2xl border border-border bg-card">
                  {question.options.map((option, optionIndex) => {
                    const optionValue = option.value ?? option.label.trim();
                    const selected = isMobileUserInputOptionSelected(question, draft, optionValue);
                    const description =
                      option.description !== option.label ? option.description : undefined;
                    const { title, recommended } = splitRecommendedOptionLabel(option.label);
                    return (
                      <View
                        key={optionValue}
                        className={cn(
                          optionIndex > 0 && "border-t border-border-subtle",
                          selected && "bg-foreground/5",
                        )}
                      >
                        <Pressable
                          accessibilityRole={question.multiSelect ? "checkbox" : "radio"}
                          accessibilityState={{ checked: selected, disabled: responseDisabled }}
                          disabled={responseDisabled}
                          className="min-h-11 w-full flex-row items-start gap-2.5 px-3 py-2.5 active:opacity-80"
                          onPress={() =>
                            props.onSelectOption(
                              props.pendingUserInput.requestId,
                              question,
                              optionValue,
                            )
                          }
                        >
                          <View
                            className={cn(
                              "mt-0.5 h-[18px] w-[18px] shrink-0 items-center justify-center border",
                              question.multiSelect ? "rounded-[5px]" : "rounded-full",
                              selected
                                ? "border-foreground bg-foreground"
                                : "border-input-border bg-input",
                            )}
                          >
                            {selected ? (
                              <SymbolView
                                name="checkmark"
                                size={10}
                                weight="bold"
                                tintColorClassName="accent-screen"
                                type="monochrome"
                              />
                            ) : null}
                          </View>
                          <View className="min-w-0 flex-1 gap-0.5">
                            <View className="flex-row flex-wrap items-baseline gap-1.5">
                              <Text
                                className="font-t3-medium text-sm leading-5 text-foreground"
                                style={proseDirectionStyle(title, setDirection)}
                              >
                                {title}
                              </Text>
                              {recommended ? (
                                <Text className="font-sans text-[11px] text-foreground-tertiary">
                                  <T>Recommended</T>
                                </Text>
                              ) : null}
                            </View>
                            {description ? (
                              <Text
                                className="font-sans text-[13px] leading-[18px] text-foreground-muted"
                                style={proseDirectionStyle(description, setDirection)}
                              >
                                {description}
                              </Text>
                            ) : null}
                          </View>
                        </Pressable>
                        {option.preview ? (
                          <View className="pb-2.5 pl-10 pr-3">
                            <QuestionText
                              markdown={option.preview}
                              environmentId={props.environmentId}
                              threadId={props.threadId}
                              workspaceRoot={props.workspaceRoot}
                              setDirection={setDirection}
                              preserveSoftBreaks
                            />
                          </View>
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              ) : null}
              {question.allowCustomAnswer !== false ? (
                <QuestionAttachments
                  key={`${props.pendingUserInput.requestId}:${question.id}`}
                  requestId={props.pendingUserInput.requestId}
                  question={question}
                  questions={props.pendingUserInput.questions}
                  disabled={responseDisabled}
                  hasSelectedOption={hasSelectedOption}
                  value={draft?.customAnswer ?? ""}
                  onChangeText={(value) =>
                    props.onChangeCustomAnswer(props.pendingUserInput.requestId, question.id, value)
                  }
                  onInputFocusChange={props.onInputFocusChange}
                />
              ) : null}
            </View>
          );
        })}
      </ScrollView>
      <View className="gap-2 border-t border-border-subtle px-4 pb-3.5 pt-2.5">
        <Button
          label={gt`Submit answers`}
          fullWidth
          tone={props.answers ? "contrast" : "secondary"}
          disabled={!props.canOperateThread || responseDisabled || props.answers === null}
          onPress={() => void props.onSubmit()}
        />
        {props.pendingUserInput.dismissible ? (
          <Button
            label={gt`Dismiss without answering`}
            tone="text"
            disabled={isResponding}
            onPress={() => void props.onDismiss()}
          />
        ) : null}
        {!props.canOperateThread ? (
          <Text className="font-sans text-xs text-foreground-tertiary">
            <T>This connection cannot submit answers.</T>
          </Text>
        ) : null}
      </View>
    </Animated.View>
  );
  return (
    <Animated.View
      className="relative"
      style={Platform.OS === "android" ? androidBoundsStyle : undefined}
      onLayout={props.onLayout}
    >
      {bar}
      <Animated.View
        pointerEvents={props.collapsed ? "none" : "box-none"}
        className="absolute inset-x-0 bottom-0 justify-end overflow-hidden"
        style={overlayHeightStyle}
      >
        {card}
      </Animated.View>
    </Animated.View>
  );
}
