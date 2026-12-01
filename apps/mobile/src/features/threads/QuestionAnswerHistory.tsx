import type {
  EnvironmentId,
  UserInputAttachmentAnswerPayload,
  UserInputAttachments,
} from "@t3tools/contracts";
import { Image } from "expo-image";
import { Pressable, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import {
  getQuestionAnswerText,
  type QuestionAnswerDisplayQuestion,
} from "@t3tools/client-runtime/work-log/user-input";
import { AppText as Text } from "../../components/ui/AppText";
import { assetImageSource } from "../../lib/assetImageSource";
import { useAssetUrl } from "../../state/assets";

function AnswerFile(props: {
  environmentId: EnvironmentId;
  attachment: UserInputAttachments[string][number];
}) {
  const resource = { _tag: "attachment", attachmentId: props.attachment.id } as const;
  const url = useAssetUrl(props.environmentId, resource);
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={props.attachment.name}
      disabled={!url}
      onPress={() => {
        if (url) void tryOpenExternalUrl(url);
      }}
      className="gap-1"
    >
      {props.attachment.type === "image" && url ? (
        <Image
          source={assetImageSource(props.environmentId, resource, url)}
          cachePolicy="memory-disk"
          style={{ width: 160, height: 96 }}
          contentFit="contain"
        />
      ) : null}
      <Text className="text-sm text-foreground underline">{props.attachment.name}</Text>
    </Pressable>
  );
}

export function QuestionAnswerHistory(props: {
  environmentId: EnvironmentId;
  answer: UserInputAttachmentAnswerPayload;
  questions?: ReadonlyArray<QuestionAnswerDisplayQuestion> | undefined;
}) {
  const questionById =
    props.questions && props.questions.length > 0
      ? new Map(props.questions.map((question) => [question.id, question] as const))
      : undefined;
  return (
    <View className="gap-2">
      {[
        ...new Set([
          ...Object.keys(props.answer.questionTextById ?? {}),
          ...Object.keys(props.answer.answers),
          ...Object.keys(props.answer.attachmentsByQuestionId),
        ]),
      ].map((questionId) => {
        const question = questionById?.get(questionId);
        const questionText = props.answer.questionTextById?.[questionId] ?? question?.question;
        const answerText = getQuestionAnswerText(props.answer.answers[questionId], question);
        return (
          <View key={questionId} className="gap-1">
            {questionText ? (
              <Text className="text-sm text-foreground-muted">{questionText}</Text>
            ) : null}
            {answerText ? (
              <Text className="ml-3 text-sm text-foreground-muted">{answerText}</Text>
            ) : null}
            {(props.answer.attachmentsByQuestionId[questionId] ?? []).map((attachment) => (
              <AnswerFile
                key={attachment.id}
                environmentId={props.environmentId}
                attachment={attachment}
              />
            ))}
          </View>
        );
      })}
    </View>
  );
}
