import { useCallback, useEffect, useRef, useState } from "react";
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

import { T3_CODE_BRAND_MARK_SOURCE } from "../../components/brandAssets";

const TEX_AMBIENT_AURA = require("../../../assets/splash/ambient-aura.png");
const TEX_VOLUMETRIC_CONE = require("../../../assets/splash/volumetric-cone.png");
const TEX_ECLIPSE_BLOOM = require("../../../assets/splash/eclipse-bloom.png");
const TEX_GLASS_SHEEN = require("../../../assets/splash/glass-sheen.png");
const TEX_SQUIRCLE_RIM = require("../../../assets/splash/squircle-rim.png");
const TEX_STARBURST_FLARE = require("../../../assets/splash/starburst-flare.png");

const LOGO_SIZE = 220;
const LOGO_CONTINUOUS_RADIUS = 49.5;
const STAGE_SIZE = 460;

const START_ANGLE_DEG = -142;
const END_ANGLE_DEG = 72;
const OPTICAL_SEQUENCE_MS = 1_850;
const DISMISS_FADE_MS = 260;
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

  const [dismissing, setDismissing] = useState(false);
  const nativeReadyNotified = useRef(false);
  const dismissStarted = useRef(false);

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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives the slow-start accelerating launch light sequence and clears animation on unmount
  useEffect(() => {
    if (reducedMotion) return;

    progress.value = withTiming(1, {
      duration: OPTICAL_SEQUENCE_MS,
      easing: Easing.bezier(0.36, 0, 0.82, 0.45),
    });

    return () => {
      cancelAnimation(progress);
    };
  }, [progress, reducedMotion]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dissolves immediately when app data is ready from wherever the light currently sits, never delaying launch
  useEffect(() => {
    if (!readyToDismiss || dismissStarted.current) return;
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
  }, [onFinish, overlayOpacity, readyToDismiss, reducedMotion, stageScale]);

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

  const lightScale = isLight ? 0.72 : 1;

  // 1. Soft Gaussian ambient aura behind the opaque logo
  const ambientStyle = useAnimatedStyle(() => {
    const opacity =
      interpolate(
        progress.value,
        [0, 0.16, 0.48, 0.78, 1],
        [0, 0.55, 0.92, 0.55, 0.08],
        Extrapolation.CLAMP,
      ) * lightScale;
    return { opacity };
  });

  // 2. Pre-blurred rotating volumetric spotlight cone occluded by the opaque T4 logo
  const coneStyle = useAnimatedStyle(() => {
    const angleDeg = interpolate(
      progress.value,
      [0, 1],
      [START_ANGLE_DEG, END_ANGLE_DEG],
      Extrapolation.CLAMP,
    );
    const opacity =
      interpolate(
        progress.value,
        [0, 0.18, 0.48, 0.78, 1],
        [0, 0.62, 0.96, 0.68, 0.1],
        Extrapolation.CLAMP,
      ) * lightScale;
    return {
      opacity,
      transform: [{ rotate: `${angleDeg + 90}deg` }],
    };
  });

  // 3. Soft eclipse backlight bloom orbiting just behind the outer squircle perimeter (+16pt)
  const eclipseBloomStyle = useAnimatedStyle(() => {
    const angleDeg = interpolate(
      progress.value,
      [0, 1],
      [START_ANGLE_DEG, END_ANGLE_DEG],
      Extrapolation.CLAMP,
    );
    const pt = squircleOrbitOffset(angleDeg, 16);
    const opacity =
      interpolate(
        progress.value,
        [0, 0.16, 0.48, 0.78, 1],
        [0, 0.62, 0.95, 0.72, 0.1],
        Extrapolation.CLAMP,
      ) * lightScale;
    const scale = interpolate(
      progress.value,
      [0, 0.48, 1],
      [0.82, 1.05, 0.85],
      Extrapolation.CLAMP,
    );
    return {
      opacity,
      transform: [{ translateX: pt.x }, { translateY: pt.y }, { scale }],
    };
  });

  // 4. Ultra-soft Gaussian diagonal glass sheen gliding across the T4 face
  const sheenStyle = useAnimatedStyle(() => {
    const translateX = interpolate(progress.value, [0.18, 0.8], [-220, 220], Extrapolation.CLAMP);
    const translateY = interpolate(progress.value, [0.18, 0.8], [-74, 74], Extrapolation.CLAMP);
    const opacity = interpolate(
      progress.value,
      [0, 0.24, 0.48, 0.74, 1],
      [0, 0.12, 0.36, 0.1, 0],
      Extrapolation.CLAMP,
    );
    return {
      opacity,
      transform: [{ translateX }, { translateY }],
    };
  });

  // 5. Alpha-matched squircle rim glint hugging the exact outer silhouette
  const rimStyle = useAnimatedStyle(() => {
    const opacity =
      interpolate(
        progress.value,
        [0, 0.2, 0.48, 0.76, 1],
        [0, 0.35, 0.95, 0.4, 0.05],
        Extrapolation.CLAMP,
      ) * lightScale;
    return { opacity };
  });

  // 6. Photographic Gaussian starburst + anamorphic graze anchored STRICTLY outside the corner (+2.5pt)
  const starburstStyle = useAnimatedStyle(() => {
    const angleDeg = interpolate(
      progress.value,
      [0, 1],
      [START_ANGLE_DEG, END_ANGLE_DEG],
      Extrapolation.CLAMP,
    );
    const pt = squircleOrbitOffset(angleDeg, 2.5);
    const opacity =
      interpolate(
        progress.value,
        [0, 0.28, 0.42, 0.48, 0.58, 0.74, 0.86, 1],
        [0, 0, 0.58, 0.98, 0.62, 0.14, 0, 0],
        Extrapolation.CLAMP,
      ) * lightScale;
    const scale = interpolate(
      progress.value,
      [0.28, 0.48, 0.74],
      [0.35, 1.0, 0.5],
      Extrapolation.CLAMP,
    );
    return {
      opacity,
      transform: [{ translateX: pt.x }, { translateY: pt.y }, { scale }],
    };
  });

  const bgColor = isLight ? "#FFFFFF" : "#0A0A0A";
  const fgBlendStyle = isLight ? undefined : styles.screenBlend;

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
            {/* BEHIND 1: Soft Gaussian ambient aura */}
            <Animated.View style={[styles.centeredNode, ambientStyle]} pointerEvents="none">
              <Image
                source={TEX_AMBIENT_AURA}
                style={styles.auraImage}
                resizeMode="contain"
                fadeDuration={0}
              />
            </Animated.View>

            {/* BEHIND 2: Rotating volumetric spotlight cone */}
            <Animated.View style={[styles.centeredNode, coneStyle]} pointerEvents="none">
              <Image
                source={TEX_VOLUMETRIC_CONE}
                style={styles.coneImage}
                resizeMode="contain"
                fadeDuration={0}
              />
            </Animated.View>

            {/* BEHIND 3: Orbiting eclipse bloom peeking behind the opaque squircle */}
            <Animated.View style={[styles.centeredNode, eclipseBloomStyle]} pointerEvents="none">
              <Image
                source={TEX_ECLIPSE_BLOOM}
                style={styles.bloomImage}
                resizeMode="contain"
                fadeDuration={0}
              />
            </Animated.View>
          </>
        ) : null}

        {/* MIDDLE: Exact transparent-corner 220x220 T4 Logo matching SplashScreen.storyboard 1:1 */}
        <Image
          source={T3_CODE_BRAND_MARK_SOURCE}
          style={styles.logoImage}
          resizeMode="contain"
          fadeDuration={0}
        />

        {!reducedMotion ? (
          <>
            {/* Subtle glass specular glaze clipped to Apple continuous squircle */}
            <View style={[styles.logoClip, fgBlendStyle]} pointerEvents="none">
              <Animated.View style={[styles.centeredNode, sheenStyle]}>
                <Image
                  source={TEX_GLASS_SHEEN}
                  style={styles.sheenImage}
                  resizeMode="contain"
                  fadeDuration={0}
                />
              </Animated.View>
            </View>

            {/* FOREGROUND 1: Exact alpha-derived squircle outer bezel rim glint */}
            <Animated.View
              style={[styles.centeredNode, fgBlendStyle, rimStyle]}
              pointerEvents="none"
            >
              <Image
                source={TEX_SQUIRCLE_RIM}
                style={styles.rimImage}
                resizeMode="contain"
                fadeDuration={0}
              />
            </Animated.View>

            {/* FOREGROUND 2: Photographic starburst + anamorphic graze strictly outside outer edge */}
            <Animated.View
              style={[styles.centeredNode, fgBlendStyle, starburstStyle]}
              pointerEvents="none"
            >
              <Image
                source={TEX_STARBURST_FLARE}
                style={styles.starburstImage}
                resizeMode="contain"
                fadeDuration={0}
              />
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
  centeredNode: {
    position: "absolute",
    alignItems: "center",
    justifyContent: "center",
  },
  screenBlend: {
    mixBlendMode: "screen",
  },
  auraImage: {
    width: 440,
    height: 440,
  },
  coneImage: {
    width: 460,
    height: 460,
  },
  bloomImage: {
    width: 220,
    height: 220,
  },
  logoImage: {
    width: LOGO_SIZE,
    height: LOGO_SIZE,
  },
  logoClip: {
    position: "absolute",
    width: LOGO_SIZE,
    height: LOGO_SIZE,
    borderRadius: LOGO_CONTINUOUS_RADIUS,
    borderCurve: "continuous",
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  sheenImage: {
    width: 320,
    height: 320,
  },
  rimImage: {
    width: 240,
    height: 240,
  },
  starburstImage: {
    width: 260,
    height: 260,
  },
});
