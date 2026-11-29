import { createContext, use, type ComponentProps } from "react";
import { Platform } from "react-native";
import { cn } from "../../lib/cn";
import { NativeScrollView as ScrollView } from "../../native/NativeScrollViewMarker";

export const ScreenScrollViewBottomInset = createContext(0);
/**
 * The screen's surface class. UIKit's scroll-edge material under the header takes the scroll
 * view's own color; a clear scroll view gets the system's near-white bar over the screen's surface.
 */
export const ScreenScrollViewSurface = createContext<string | undefined>(undefined);

const DEFAULT_READABLE_MAX_WIDTH = 720;

export function ScreenScrollView({
  maxWidth = DEFAULT_READABLE_MAX_WIDTH,
  ...props
}: ComponentProps<typeof ScrollView> & {
  /** Caps content width on wide displays. Pass null for full-width dashboards/maps. */
  readonly maxWidth?: number | null;
}) {
  const bottomInset = use(ScreenScrollViewBottomInset);
  const surface = use(ScreenScrollViewSurface);
  const readableWidthStyle =
    !props.horizontal && maxWidth !== null
      ? {
          width: "100%" as const,
          maxWidth,
          alignSelf: "center" as const,
        }
      : undefined;
  return (
    <ScrollView
      {...props}
      className={Platform.OS === "ios" && surface ? cn(surface, props.className) : props.className}
      contentInset={
        Platform.OS === "ios" && bottomInset > 0
          ? { ...props.contentInset, bottom: (props.contentInset?.bottom ?? 0) + bottomInset }
          : props.contentInset
      }
      contentContainerStyle={[props.contentContainerStyle, readableWidthStyle]}
    />
  );
}
