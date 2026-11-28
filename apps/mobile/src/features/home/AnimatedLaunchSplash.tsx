import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Image, StyleSheet, View } from "react-native";
import Animated, {
  Easing,
  Extrapolation,
  cancelAnimation,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import Svg, {
  Circle,
  Defs,
  Ellipse,
  LinearGradient,
  Path,
  RadialGradient,
  Rect,
  Stop,
} from "react-native-svg";

import { T3_CODE_BRAND_MARK_SOURCE } from "../../components/brandAssets";

const LOGO_SIZE = 220;
const LOGO_RADIUS = 56;
const STAGE_SIZE = 440;
const HALF_STAGE = STAGE_SIZE / 2;

const START_ANGLE_DEG = -142;
const END_ANGLE_DEG = 72;
const OPTICAL_SEQUENCE_MS = 1_150;
const MIN_OPTICAL_BEAT_MS = 960;
const DISMISS_FADE_MS = 280;
const REDUCED_MOTION_FADE_MS = 180;

// Exact measured perimeter for the 220x220 iOS squircle (half-width 110pt, 45deg radius 131.5pt).
function squircleOrbitOffset(angleDeg: number, outwardOffset: number): { x: number; y: number } {
  "worklet";
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const p = 4.15;
  const denom = Math.pow(Math.pow(Math.abs(cos), p) + Math.pow(Math.abs(sin), p), 1 / p);
  const radius = 110 / denom + outwardOffset;
  return { x: cos * radius, y: sin * radius };
}

export interface AnimatedLaunchSplashProps {
  readonly themeAppearance: "light" | "dark";
  readonly readyToDismiss: boolean;
  readonly onNativeSplashReady: () => void;
  readonly onFinish: () => void;
}

export function AnimatedLaunchSplash({
  themeAppearance,
  readyToDismiss,
  onNativeSplashReady,
  onFinish,
}: AnimatedLaunchSplashProps) {
  const reducedMotion = useReducedMotion();
  const isLight = themeAppearance === "light";
  const idPrefix = useId().replace(/:/g, "");

  const [dismissing, setDismissing] = useState(false);
  const [beatElapsed, setBeatElapsed] = useState(false);
  const nativeReadyNotified = useRef(false);
  const dismissStarted = useRef(false);
  const beatDone = reducedMotion || beatElapsed;

  const progress = useSharedValue(0);
  const overlayOpacity = useSharedValue(1);
  const stageScale = useSharedValue(1);

  const handleRootLayout = useCallback(() => {
    if (nativeReadyNotified.current) return;
    nativeReadyNotified.current = true;
    requestAnimationFrame(() => {
      onNativeSplashReady();
    });
  }, [onNativeSplashReady]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives the one-shot Reanimated launch light sequence and clears timers/animations on unmount
  useEffect(() => {
    if (reducedMotion) return;

    progress.value = withTiming(1, {
      duration: OPTICAL_SEQUENCE_MS,
      easing: Easing.inOut(Easing.cubic),
    });

    const timer = setTimeout(() => {
      setBeatElapsed(true);
    }, MIN_OPTICAL_BEAT_MS);

    return () => {
      clearTimeout(timer);
      cancelAnimation(progress);
    };
  }, [progress, reducedMotion]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fades out and unmounts the one-shot splash overlay once data is ready and the optical beat finishes
  useEffect(() => {
    if (!readyToDismiss || !beatDone || dismissStarted.current) return;
    dismissStarted.current = true;
    const rafId = requestAnimationFrame(() => setDismissing(true));

    const fadeDuration = reducedMotion ? REDUCED_MOTION_FADE_MS : DISMISS_FADE_MS;
    if (!reducedMotion) {
      stageScale.value = withTiming(1.03, {
        duration: fadeDuration,
        easing: Easing.out(Easing.cubic),
      });
    }
    overlayOpacity.value = withTiming(
      0,
      {
        duration: fadeDuration,
        easing: Easing.out(Easing.quad),
      },
      (finished) => {
        if (finished) {
          runOnJS(onFinish)();
        }
      },
    );
    return () => cancelAnimationFrame(rafId);
  }, [beatDone, onFinish, overlayOpacity, readyToDismiss, reducedMotion, stageScale]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- guarantees Reanimated shared values are cancelled when the overlay unmounts
  useEffect(() => {
    return () => {
      cancelAnimation(progress);
      cancelAnimation(overlayOpacity);
      cancelAnimation(stageScale);
    };
  }, [overlayOpacity, progress, stageScale]);

  const containerAnimatedStyle = useAnimatedStyle(() => ({
    opacity: overlayOpacity.value,
  }));

  const stageAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ scale: stageScale.value }],
  }));

  // 1. Soft ambient glow behind the opaque logo (0 -> awake -> peak -> calm)
  const ambientStyle = useAnimatedStyle(() => {
    const opacity = interpolate(
      progress.value,
      [0, 0.16, 0.48, 0.78, 1],
      [0, 0.48, 0.86, 0.52, 0.08],
      Extrapolation.CLAMP,
    );
    return { opacity };
  });

  // 2. Rotating volumetric light fan strictly BEHIND the opaque T4 logo
  const coneStyle = useAnimatedStyle(() => {
    const angleDeg = interpolate(
      progress.value,
      [0, 1],
      [START_ANGLE_DEG, END_ANGLE_DEG],
      Extrapolation.CLAMP,
    );
    const opacity = interpolate(
      progress.value,
      [0, 0.18, 0.48, 0.78, 1],
      [0, 0.56, 0.94, 0.64, 0.1],
      Extrapolation.CLAMP,
    );
    return {
      opacity,
      transform: [{ rotate: `${angleDeg + 90}deg` }],
    };
  });

  // 3. Localized eclipse backlight halo orbiting just behind the outer perimeter (+16pt)
  const eclipseBloomStyle = useAnimatedStyle(() => {
    const angleDeg = interpolate(
      progress.value,
      [0, 1],
      [START_ANGLE_DEG, END_ANGLE_DEG],
      Extrapolation.CLAMP,
    );
    const pt = squircleOrbitOffset(angleDeg, 16);
    const opacity = interpolate(
      progress.value,
      [0, 0.16, 0.48, 0.78, 1],
      [0, 0.58, 0.92, 0.68, 0.12],
      Extrapolation.CLAMP,
    );
    const scale = interpolate(
      progress.value,
      [0, 0.48, 1],
      [0.78, 1.04, 0.82],
      Extrapolation.CLAMP,
    );
    return {
      opacity,
      transform: [{ translateX: pt.x }, { translateY: pt.y }, { scale }],
    };
  });

  // 4. Subtle diagonal specular glass reflection gliding across the beveled T4 face
  const sheenStyle = useAnimatedStyle(() => {
    const translateX = interpolate(progress.value, [0.18, 0.8], [-220, 220], Extrapolation.CLAMP);
    const translateY = interpolate(progress.value, [0.18, 0.8], [-76, 76], Extrapolation.CLAMP);
    const opacity = interpolate(
      progress.value,
      [0, 0.24, 0.48, 0.74, 1],
      [0, 0.12, 0.34, 0.1, 0],
      Extrapolation.CLAMP,
    );
    return {
      opacity,
      transform: [{ translateX }, { translateY }],
    };
  });

  // 5. Delicate outer bezel rim shimmer aligned 1:1 with the 220x220 squircle silhouette
  const rimStyle = useAnimatedStyle(() => {
    const opacity = interpolate(
      progress.value,
      [0, 0.2, 0.48, 0.76, 1],
      [0, 0.32, 0.78, 0.38, 0.06],
      Extrapolation.CLAMP,
    );
    return { opacity };
  });

  // 6. Compact optical diffraction micro-starburst anchored STRICTLY outside the outer edge (+2.5pt)
  //    Peaks only when the orbiting light grazes the top-right outer corner (~0.55s) and subsides naturally.
  const starburstStyle = useAnimatedStyle(() => {
    const angleDeg = interpolate(
      progress.value,
      [0, 1],
      [START_ANGLE_DEG, END_ANGLE_DEG],
      Extrapolation.CLAMP,
    );
    const pt = squircleOrbitOffset(angleDeg, 2.5);
    const opacity = interpolate(
      progress.value,
      [0, 0.28, 0.42, 0.48, 0.58, 0.74, 0.86, 1],
      [0, 0, 0.56, 0.96, 0.62, 0.12, 0, 0],
      Extrapolation.CLAMP,
    );
    const scale = interpolate(
      progress.value,
      [0.28, 0.48, 0.74],
      [0.32, 1.0, 0.48],
      Extrapolation.CLAMP,
    );
    return {
      opacity,
      transform: [{ translateX: pt.x }, { translateY: pt.y }, { scale }],
    };
  });

  const starburstBladesStyle = useAnimatedStyle(() => {
    const rotation = interpolate(progress.value, [0.28, 0.74], [8, 28], Extrapolation.CLAMP);
    return {
      transform: [{ rotate: `${rotation}deg` }],
    };
  });

  const bgColor = isLight ? "#FFFFFF" : "#0A0A0A";
  const ambientCenterColor = isLight ? "#38BDF8" : "#CBD5E1";
  const ambientMidColor = isLight ? "#818CF8" : "#818CF8";
  const bloomCoreOpacity = isLight ? 0.52 : 0.78;
  const bloomMidOpacity = isLight ? 0.26 : 0.42;

  return (
    <Animated.View
      onLayout={handleRootLayout}
      pointerEvents={dismissing ? "none" : "auto"}
      style={[
        StyleSheet.absoluteFill,
        styles.overlay,
        { backgroundColor: bgColor },
        containerAnimatedStyle,
      ]}
      accessible={false}
    >
      <Animated.View style={[styles.stage, stageAnimatedStyle]}>
        {!reducedMotion ? (
          <>
            {/* BEHIND 1: Soft ambient backlight aura */}
            <Animated.View style={[styles.fullStage, ambientStyle]} pointerEvents="none">
              <Svg
                width={STAGE_SIZE}
                height={STAGE_SIZE}
                viewBox={`0 0 ${STAGE_SIZE} ${STAGE_SIZE}`}
              >
                <Defs>
                  <RadialGradient id={`${idPrefix}-ambient`} cx="50%" cy="50%" r="50%">
                    <Stop
                      offset="0%"
                      stopColor={ambientCenterColor}
                      stopOpacity={isLight ? 0.16 : 0.14}
                    />
                    <Stop
                      offset="52%"
                      stopColor={ambientMidColor}
                      stopOpacity={isLight ? 0.08 : 0.07}
                    />
                    <Stop offset="100%" stopColor={bgColor} stopOpacity={0} />
                  </RadialGradient>
                </Defs>
                <Circle
                  cx={HALF_STAGE}
                  cy={HALF_STAGE}
                  r={192}
                  fill={`url(#${idPrefix}-ambient)`}
                />
              </Svg>
            </Animated.View>

            {/* BEHIND 2: Rotating volumetric spotlight cone occluded by the opaque logo */}
            <Animated.View style={[styles.fullStage, coneStyle]} pointerEvents="none">
              <Svg
                width={STAGE_SIZE}
                height={STAGE_SIZE}
                viewBox={`0 0 ${STAGE_SIZE} ${STAGE_SIZE}`}
              >
                <Defs>
                  <RadialGradient id={`${idPrefix}-cone`} cx="50%" cy="50%" r="50%">
                    <Stop offset="0%" stopColor="#FFFFFF" stopOpacity={isLight ? 0.18 : 0.28} />
                    <Stop offset="48%" stopColor="#BAE6FD" stopOpacity={isLight ? 0.14 : 0.2} />
                    <Stop offset="76%" stopColor="#A5B4FC" stopOpacity={isLight ? 0.05 : 0.08} />
                    <Stop offset="100%" stopColor="#60A5FA" stopOpacity={0} />
                  </RadialGradient>
                </Defs>
                <Path
                  d={`M ${HALF_STAGE} ${HALF_STAGE} L ${HALF_STAGE - 120} 18 A 210 210 0 0 1 ${HALF_STAGE + 120} 18 Z`}
                  fill={`url(#${idPrefix}-cone)`}
                />
              </Svg>
            </Animated.View>

            {/* BEHIND 3: Orbiting eclipse bloom peeking from behind the outer perimeter */}
            <Animated.View style={[styles.centeredNode, eclipseBloomStyle]} pointerEvents="none">
              <Svg width={210} height={210} viewBox="0 0 210 210">
                <Defs>
                  <RadialGradient id={`${idPrefix}-bloom`} cx="50%" cy="50%" r="50%">
                    <Stop offset="0%" stopColor="#FFFFFF" stopOpacity={bloomCoreOpacity} />
                    <Stop offset="26%" stopColor="#E0F2FE" stopOpacity={bloomMidOpacity} />
                    <Stop offset="58%" stopColor="#93C5FD" stopOpacity={isLight ? 0.1 : 0.16} />
                    <Stop offset="100%" stopColor="#60A5FA" stopOpacity={0} />
                  </RadialGradient>
                </Defs>
                <Circle cx={105} cy={105} r={100} fill={`url(#${idPrefix}-bloom)`} />
              </Svg>
            </Animated.View>
          </>
        ) : null}

        {/* MIDDLE: Exact 220x220 opaque T4 logo matching SplashScreen.storyboard 1:1 */}
        <View style={styles.logoFrame}>
          <Image source={T3_CODE_BRAND_MARK_SOURCE} style={styles.logoImage} resizeMode="contain" />
          {!reducedMotion ? (
            <Animated.View style={[styles.sheenLayer, sheenStyle]} pointerEvents="none">
              <Svg width={LOGO_SIZE * 2} height={LOGO_SIZE * 2} viewBox="0 0 440 440">
                <Defs>
                  <LinearGradient id={`${idPrefix}-sheen`} x1="0%" y1="0%" x2="100%" y2="70%">
                    <Stop offset="41%" stopColor="#FFFFFF" stopOpacity={0} />
                    <Stop offset="47.5%" stopColor="#E0F2FE" stopOpacity={0.22} />
                    <Stop offset="50%" stopColor="#FFFFFF" stopOpacity={0.44} />
                    <Stop offset="52.5%" stopColor="#E0F2FE" stopOpacity={0.18} />
                    <Stop offset="59%" stopColor="#FFFFFF" stopOpacity={0} />
                  </LinearGradient>
                </Defs>
                <Rect x={0} y={0} width={440} height={440} fill={`url(#${idPrefix}-sheen)`} />
              </Svg>
            </Animated.View>
          ) : null}
        </View>

        {!reducedMotion ? (
          <>
            {/* FOREGROUND 1: Precision outer bezel rim highlight hugging the 220x220 perimeter */}
            <Animated.View style={[styles.rimOverlay, rimStyle]} pointerEvents="none">
              <Svg width={LOGO_SIZE + 4} height={LOGO_SIZE + 4} viewBox="0 0 224 224">
                <Defs>
                  <LinearGradient id={`${idPrefix}-rim`} x1="12%" y1="88%" x2="88%" y2="12%">
                    <Stop offset="0%" stopColor="#FFFFFF" stopOpacity={0} />
                    <Stop offset="55%" stopColor="#BAE6FD" stopOpacity={0.08} />
                    <Stop offset="82%" stopColor="#E0F2FE" stopOpacity={0.44} />
                    <Stop offset="96%" stopColor="#FFFFFF" stopOpacity={0.92} />
                    <Stop offset="100%" stopColor="#E0F2FE" stopOpacity={0.62} />
                  </LinearGradient>
                </Defs>
                <Rect
                  x={1.5}
                  y={1.5}
                  width={LOGO_SIZE + 1}
                  height={LOGO_SIZE + 1}
                  rx={LOGO_RADIUS}
                  fill="none"
                  stroke={`url(#${idPrefix}-rim)`}
                  strokeWidth={1.5}
                />
              </Svg>
            </Animated.View>

            {/* FOREGROUND 2: Jewel-crisp optical micro-starburst strictly on the outer edge (+2.5pt) */}
            <Animated.View style={[styles.centeredNode, starburstStyle]} pointerEvents="none">
              {/* Whisper-thin horizontal anamorphic optical graze (stays horizontal like real lens) */}
              <Svg width={220} height={220} viewBox="-110 -110 220 220">
                <Defs>
                  <LinearGradient id={`${idPrefix}-streak`} x1="0%" y1="50%" x2="100%" y2="50%">
                    <Stop offset="0%" stopColor="#93C5FD" stopOpacity={0} />
                    <Stop offset="26%" stopColor="#BAE6FD" stopOpacity={0.28} />
                    <Stop offset="45%" stopColor="#F0F9FF" stopOpacity={0.78} />
                    <Stop offset="50%" stopColor="#FFFFFF" stopOpacity={0.98} />
                    <Stop offset="55%" stopColor="#F0F9FF" stopOpacity={0.78} />
                    <Stop offset="74%" stopColor="#BAE6FD" stopOpacity={0.28} />
                    <Stop offset="100%" stopColor="#93C5FD" stopOpacity={0} />
                  </LinearGradient>
                </Defs>
                <Ellipse
                  cx={0}
                  cy={0}
                  rx={102}
                  ry={1.15}
                  fill={`url(#${idPrefix}-streak)`}
                  opacity={isLight ? 0.65 : 0.86}
                />
                <Ellipse
                  cx={0}
                  cy={0}
                  rx={54}
                  ry={3.2}
                  fill={`url(#${idPrefix}-streak)`}
                  opacity={isLight ? 0.16 : 0.28}
                />
              </Svg>

              {/* Rotating 6-blade camera aperture diffraction spikes */}
              <Animated.View style={[styles.absoluteCenter, starburstBladesStyle]}>
                <Svg width={120} height={120} viewBox="-60 -60 120 120">
                  <Defs>
                    <RadialGradient id={`${idPrefix}-core`} cx="50%" cy="50%" r="50%">
                      <Stop offset="0%" stopColor="#FFFFFF" stopOpacity={1} />
                      <Stop offset="22%" stopColor="#F8FAFC" stopOpacity={0.88} />
                      <Stop offset="56%" stopColor="#BAE6FD" stopOpacity={0.28} />
                      <Stop offset="100%" stopColor="#38BDF8" stopOpacity={0} />
                    </RadialGradient>
                    <LinearGradient id={`${idPrefix}-spike`} x1="0%" y1="50%" x2="100%" y2="50%">
                      <Stop offset="0%" stopColor="#E0F2FE" stopOpacity={0} />
                      <Stop offset="36%" stopColor="#E0F2FE" stopOpacity={0.5} />
                      <Stop offset="50%" stopColor="#FFFFFF" stopOpacity={0.99} />
                      <Stop offset="64%" stopColor="#E0F2FE" stopOpacity={0.5} />
                      <Stop offset="100%" stopColor="#E0F2FE" stopOpacity={0} />
                    </LinearGradient>
                  </Defs>
                  <Circle cx={0} cy={0} r={15.5} fill={`url(#${idPrefix}-core)`} />
                  <Ellipse cx={0} cy={0} rx={44} ry={0.95} fill={`url(#${idPrefix}-spike)`} />
                  <Ellipse
                    cx={0}
                    cy={0}
                    rx={34}
                    ry={0.82}
                    fill={`url(#${idPrefix}-spike)`}
                    rotation={60}
                  />
                  <Ellipse
                    cx={0}
                    cy={0}
                    rx={38}
                    ry={0.86}
                    fill={`url(#${idPrefix}-spike)`}
                    rotation={120}
                  />
                  <Ellipse
                    cx={0}
                    cy={0}
                    rx={20}
                    ry={0.6}
                    fill={`url(#${idPrefix}-spike)`}
                    opacity={0.45}
                    rotation={30}
                  />
                  <Ellipse
                    cx={0}
                    cy={0}
                    rx={18}
                    ry={0.56}
                    fill={`url(#${idPrefix}-spike)`}
                    opacity={0.4}
                    rotation={90}
                  />
                  <Circle cx={0} cy={0} r={3.4} fill="#FFFFFF" />
                </Svg>
              </Animated.View>
            </Animated.View>
          </>
        ) : null}
      </Animated.View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    zIndex: 9999,
    alignItems: "center",
    justifyContent: "center",
  },
  stage: {
    width: STAGE_SIZE,
    height: STAGE_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
  fullStage: {
    position: "absolute",
    width: STAGE_SIZE,
    height: STAGE_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
  centeredNode: {
    position: "absolute",
    alignItems: "center",
    justifyContent: "center",
  },
  absoluteCenter: {
    position: "absolute",
    alignItems: "center",
    justifyContent: "center",
  },
  logoFrame: {
    width: LOGO_SIZE,
    height: LOGO_SIZE,
    borderRadius: LOGO_RADIUS,
    overflow: "hidden",
    backgroundColor: "#050506",
  },
  logoImage: {
    width: LOGO_SIZE,
    height: LOGO_SIZE,
  },
  sheenLayer: {
    position: "absolute",
    top: -LOGO_SIZE / 2,
    left: -LOGO_SIZE / 2,
    width: LOGO_SIZE * 2,
    height: LOGO_SIZE * 2,
  },
  rimOverlay: {
    position: "absolute",
    width: LOGO_SIZE + 4,
    height: LOGO_SIZE + 4,
    alignItems: "center",
    justifyContent: "center",
  },
});
