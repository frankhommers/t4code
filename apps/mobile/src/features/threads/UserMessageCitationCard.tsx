import type { AssistantCitation } from "@t3tools/contracts";
import { textDirection } from "@t3tools/shared/textDirection";
import { useGT } from "gt-react-native";
import { memo } from "react";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import type { NativeMarkdownTextStyle } from "../../native/SelectableMarkdownText.types";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

function flattenQuotePreview(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export const UserMessageCitationCard = memo(function UserMessageCitationCard(props: {
  readonly citation: AssistantCitation;
  readonly textStyle: NativeMarkdownTextStyle;
  readonly onPress: (citation: AssistantCitation) => void;
}) {
  const { citation, textStyle, onPress } = props;
  const gt = useGT();
  const { themeAppearance } = useAppearancePreferences();
  const isDark = themeAppearance === "dark";
  const quotePreview =
    flattenQuotePreview(citation.image?.name ?? citation.text) || gt`Assistant quote`;
  const isImage = citation.image !== undefined;
  const comment = citation.comment?.trim() ? citation.comment.trim() : undefined;
  const quoteFontSize = Math.max(12, Math.round(textStyle.fontSize * 0.86));
  const quoteLineHeight = Math.round(quoteFontSize * 1.38);
  const quoteDirection = textDirection(quotePreview);
  const commentDirection = comment ? textDirection(comment) : undefined;

  return (
    <View className="w-full">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${gt`Open quote`}: ${quotePreview}`}
        onPress={() => onPress(citation)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "stretch",
          gap: 8,
          borderRadius: 10,
          borderCurve: "continuous",
          paddingHorizontal: 10,
          paddingVertical: 7,
          backgroundColor: isDark ? "rgba(0, 0, 0, 0.34)" : "rgba(0, 0, 0, 0.08)",
          opacity: pressed ? 0.72 : 1,
        })}
      >
        <View
          style={{
            width: 2.5,
            borderRadius: 2,
            backgroundColor: isDark ? "rgba(255, 255, 255, 0.28)" : "rgba(0, 0, 0, 0.22)",
          }}
        />
        {isImage ? (
          <View className="flex-1 flex-row items-center gap-1.5">
            <SymbolView
              name="photo"
              size={Math.max(13, quoteFontSize)}
              tintColor={textStyle.mutedColor}
              type="monochrome"
            />
            <Text
              numberOfLines={1}
              ellipsizeMode="tail"
              style={{
                flex: 1,
                color: textStyle.mutedColor,
                fontFamily: textStyle.fontFamily,
                fontSize: quoteFontSize,
                lineHeight: quoteLineHeight,
                writingDirection: quoteDirection,
              }}
            >
              {quotePreview}
            </Text>
          </View>
        ) : (
          <Text
            numberOfLines={2}
            ellipsizeMode="tail"
            style={{
              flex: 1,
              color: textStyle.mutedColor,
              fontFamily: textStyle.fontFamily,
              fontSize: quoteFontSize,
              lineHeight: quoteLineHeight,
              writingDirection: quoteDirection,
            }}
          >
            {quotePreview}
          </Text>
        )}
      </Pressable>
      {comment ? (
        <Text
          selectable
          style={{
            marginTop: 5,
            color: textStyle.color,
            fontFamily: textStyle.fontFamily,
            fontSize: textStyle.fontSize,
            lineHeight: textStyle.lineHeight,
            writingDirection: commentDirection,
          }}
        >
          {comment}
        </Text>
      ) : null}
    </View>
  );
});
