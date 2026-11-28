import * as Haptics from "expo-haptics";
import { GlassView } from "expo-glass-effect";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import Animated, {
  Easing,
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { withUniwind } from "uniwind";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { cn } from "../../lib/cn";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";

const HoldButtonGlass = withUniwind(GlassView, {
  style: { fromClassName: "className" },
});

const HOLD_DURATION_MS = 1_350;
const QUICK_TAP_THRESHOLD_MS = 320;
const INITIAL_HAPTIC_INTERVAL_MS = 250;
const MIN_HAPTIC_INTERVAL_MS = 65;

export interface HoldToResetButtonProps {
  readonly label: string;
  readonly holdingLabel: string;
  readonly tapHintLabel: string;
  readonly busyLabel: string;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly accentColor?: string | undefined;
  readonly onComplete: () => void;
}

export function HoldToResetButton({
  label,
  holdingLabel,
  tapHintLabel,
  busyLabel,
  disabled = false,
  busy = false,
  accentColor,
  onComplete,
}: HoldToResetButtonProps) {
  const { themeAppearance } = useAppearancePreferences();
  const isDisabled = disabled || busy;
  const [holding, setHolding] = useState(false);
  const [showTapHint, setShowTapHint] = useState(false);
  const [buttonWidth, setButtonWidth] = useState(0);

  const holdProgress = useSharedValue(0);
  const pressScale = useSharedValue(1);

  const activeHoldRef = useRef(false);
  const startedAtRef = useRef(0);
  const completedRef = useRef(false);
  const completeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hapticTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearHoldTimers = useCallback(() => {
    if (completeTimerRef.current !== null) {
      clearTimeout(completeTimerRef.current);
      completeTimerRef.current = null;
    }
    if (hapticTimerRef.current !== null) {
      clearTimeout(hapticTimerRef.current);
      hapticTimerRef.current = null;
    }
  }, []);

  const handlePressIn = useCallback(() => {
    if (isDisabled) return;
    clearHoldTimers();
    if (hintTimerRef.current !== null) {
      clearTimeout(hintTimerRef.current);
      hintTimerRef.current = null;
    }
    setShowTapHint(false);
    activeHoldRef.current = true;
    completedRef.current = false;
    startedAtRef.current = Date.now();
    setHolding(true);

    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);

    const schedulePulse = () => {
      if (!activeHoldRef.current || completedRef.current) return;
      const elapsed = Date.now() - startedAtRef.current;
      const ratio = Math.min(Math.max(elapsed / HOLD_DURATION_MS, 0), 1);
      const delayMs = Math.round(
        INITIAL_HAPTIC_INTERVAL_MS -
          (INITIAL_HAPTIC_INTERVAL_MS - MIN_HAPTIC_INTERVAL_MS) * Math.pow(ratio, 0.85),
      );
      hapticTimerRef.current = setTimeout(() => {
        if (!activeHoldRef.current || completedRef.current) return;
        const nowRatio = Math.min(
          Math.max((Date.now() - startedAtRef.current) / HOLD_DURATION_MS, 0),
          1,
        );
        const style =
          nowRatio >= 0.76
            ? Haptics.ImpactFeedbackStyle.Heavy
            : nowRatio >= 0.4
              ? Haptics.ImpactFeedbackStyle.Medium
              : Haptics.ImpactFeedbackStyle.Light;
        void Haptics.impactAsync(style);
        schedulePulse();
      }, delayMs);
    };
    schedulePulse();

    pressScale.set(
      withTiming(0.98, {
        duration: 120,
        easing: Easing.out(Easing.quad),
      }),
    );
    holdProgress.set(0);
    holdProgress.set(
      withTiming(1, {
        duration: HOLD_DURATION_MS,
        easing: Easing.linear,
      }),
    );

    completeTimerRef.current = setTimeout(() => {
      if (!activeHoldRef.current) return;
      completedRef.current = true;
      activeHoldRef.current = false;
      clearHoldTimers();
      setHolding(false);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      pressScale.set(withTiming(1, { duration: 150, easing: Easing.out(Easing.quad) }));
      holdProgress.set(withTiming(0, { duration: 220, easing: Easing.out(Easing.quad) }));
      onComplete();
    }, HOLD_DURATION_MS);
  }, [clearHoldTimers, holdProgress, isDisabled, onComplete, pressScale]);

  const handlePressOut = useCallback(() => {
    if (!activeHoldRef.current) return;
    const elapsed = Date.now() - startedAtRef.current;
    activeHoldRef.current = false;
    clearHoldTimers();
    setHolding(false);

    pressScale.set(
      withTiming(1, {
        duration: 150,
        easing: Easing.out(Easing.quad),
      }),
    );
    cancelAnimation(holdProgress);
    holdProgress.set(
      withTiming(0, {
        duration: 180,
        easing: Easing.out(Easing.quad),
      }),
    );

    if (!completedRef.current && elapsed < QUICK_TAP_THRESHOLD_MS) {
      void Haptics.selectionAsync();
      setShowTapHint(true);
      hintTimerRef.current = setTimeout(() => {
        setShowTapHint(false);
      }, 2_200);
    }
  }, [clearHoldTimers, holdProgress, pressScale]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending hold timers and animations on unmount
  useEffect(() => {
    return () => {
      activeHoldRef.current = false;
      clearHoldTimers();
      if (hintTimerRef.current !== null) {
        clearTimeout(hintTimerRef.current);
        hintTimerRef.current = null;
      }
      cancelAnimation(holdProgress);
      cancelAnimation(pressScale);
    };
  }, [clearHoldTimers, holdProgress, pressScale]);

  const scaleAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ scale: pressScale.value }],
  }));

  const progressFillStyle = useAnimatedStyle(() => ({
    width: buttonWidth * holdProgress.value,
    opacity: holdProgress.value > 0.005 ? 0.34 : 0,
  }));

  const fillTint = accentColor ?? (themeAppearance === "dark" ? "#34D399" : "#10B981");

  const innerContent = (
    <>
      <Animated.View
        pointerEvents="none"
        style={[styles.progressFill, { backgroundColor: fillTint }, progressFillStyle]}
      >
        <View style={styles.progressLeadingEdge} />
      </Animated.View>
      <View className="flex-row items-center justify-center gap-2">
        {busy ? (
          <AppActivityIndicator colorClassName="accent-foreground-muted" />
        ) : (
          <SymbolView
            name="arrow.clockwise"
            size={15}
            tintColorClassName={isDisabled ? "accent-foreground-muted" : "accent-foreground"}
            type="monochrome"
            weight="semibold"
          />
        )}
        <Text
          className={cn(
            "text-sm font-t3-semibold",
            isDisabled ? "text-foreground-muted" : "text-foreground",
          )}
        >
          {busy ? busyLabel : holding ? holdingLabel : label}
        </Text>
      </View>
    </>
  );

  return (
    <View className="gap-1.5">
      <Animated.View style={scaleAnimatedStyle}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityHint={tapHintLabel}
          accessibilityState={{ disabled: isDisabled, busy }}
          disabled={isDisabled}
          onPressIn={handlePressIn}
          onPressOut={handlePressOut}
          onLayout={(event) => {
            const width = event.nativeEvent.layout.width;
            setButtonWidth((prev) => (prev === width ? prev : width));
          }}
          className={cn("w-full", isDisabled && "opacity-50")}
        >
          {NATIVE_LIQUID_GLASS_SUPPORTED ? (
            <HoldButtonGlass
              glassEffectStyle="regular"
              isInteractive={!isDisabled}
              colorScheme={themeAppearance}
              className="min-h-[46px] w-full items-center justify-center overflow-hidden rounded-full px-5"
              style={styles.glassPill}
            >
              {innerContent}
            </HoldButtonGlass>
          ) : (
            <View
              className={cn(
                "min-h-[46px] w-full items-center justify-center overflow-hidden rounded-full px-5",
                isDisabled ? "bg-subtle" : "bg-subtle-strong",
              )}
            >
              {innerContent}
            </View>
          )}
        </Pressable>
      </Animated.View>
      {showTapHint ? (
        <Text className="text-center text-xs text-foreground-muted">{tapHintLabel}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  glassPill: {
    borderRadius: 9999,
    overflow: "hidden",
  },
  progressFill: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    opacity: 0.32,
  },
  progressLeadingEdge: {
    position: "absolute",
    right: 0,
    top: 0,
    bottom: 0,
    width: 2,
    backgroundColor: "rgba(255, 255, 255, 0.55)",
  },
});
