import { memo, useEffect, useState } from "react";
import * as RN from "react-native";
import Svg, { Circle } from "react-native-svg";

/**
 * React Native port of desktop's 4-dot StatusPinwheel (`src/components/ui/StatusPinwheel.tsx`).
 * Four dots around a centre: turning + pulsing means actively processing (`working`/`retrying`),
 * still means waiting on the reader or finished. Keeps a fixed square box in every state.
 */
export type PinwheelState =
  | "working"
  | "thinking"
  | "subagent"
  | "retrying"
  | "needs-you"
  | "done"
  | "stopped"
  | "failed";

export interface StatusPinwheelProps {
  state?: PinwheelState;
  size?: number;
  color: string;
  /** Hold the still frame when false (e.g. inactive filter chip or paused state). */
  active?: boolean;
  testID?: string;
}

const ARMS: readonly { dx: number; dy: number }[] = [
  { dx: 0, dy: -1 },
  { dx: 1, dy: 0 },
  { dx: 0, dy: 1 },
  { dx: -1, dy: 0 },
];

function safeRnProp<K extends keyof typeof RN>(key: K): (typeof RN)[K] | undefined {
  try {
    return RN[key];
  } catch {
    return undefined;
  }
}

function usePinwheelReduceMotion(): boolean {
  const [reduce, setReduce] = useState(false);
  useEffect(() => {
    let mounted = true;
    const a11y = safeRnProp("AccessibilityInfo");
    const query = a11y?.isReduceMotionEnabled;
    if (typeof query === "function") {
      void query().then((value) => {
        if (mounted) setReduce(Boolean(value));
      }).catch(() => undefined);
    }
    const sub =
      typeof a11y?.addEventListener === "function"
        ? a11y.addEventListener("reduceMotionChanged", (value) => {
            if (mounted) setReduce(Boolean(value));
          })
        : null;
    return () => {
      mounted = false;
      sub?.remove();
    };
  }, []);
  return reduce;
}

function getAnimated(): typeof RN.Animated | null {
  const anim = safeRnProp("Animated");
  if (
    anim &&
    typeof anim.Value === "function" &&
    typeof anim.loop === "function" &&
    typeof anim.timing === "function" &&
    typeof anim.sequence === "function" &&
    typeof anim.View !== "undefined"
  ) {
    return anim;
  }
  return null;
}

function getEaseInOut(): ((value: number) => number) | undefined {
  const easing = safeRnProp("Easing");
  if (typeof easing?.inOut === "function" && typeof easing?.ease === "function") {
    return easing.inOut(easing.ease);
  }
  if (typeof easing?.linear === "function") return easing.linear;
  return undefined;
}

function getLinear(): ((value: number) => number) | undefined {
  const easing = safeRnProp("Easing");
  return typeof easing?.linear === "function" ? easing.linear : undefined;
}

export const StatusPinwheel = memo(function StatusPinwheel({
  state = "working",
  size = 18,
  color,
  active = true,
  testID,
}: StatusPinwheelProps) {
  const reduce = usePinwheelReduceMotion();
  const Animated = getAnimated();
  const canAnimate = Animated !== null;
  const [spin] = useState(() => (Animated ? new Animated.Value(0) : null));
  const [pulse] = useState(() => (Animated ? new Animated.Value(0) : null));

  const animateSpin = canAnimate && active && !reduce && (state === "working" || state === "retrying" || state === "subagent");
  const animatePulse = canAnimate && active && !reduce && (state === "working" || state === "retrying" || state === "thinking");

  useEffect(() => {
    if (!Animated || !spin) return;
    if (!animateSpin) {
      spin.setValue(0);
      return;
    }
    const duration = state === "retrying" ? 1280 : 1840;
    const easing = state === "subagent" ? getLinear() : getEaseInOut();
    const loop = Animated.loop(
      Animated.timing(spin, {
        toValue: 1,
        duration,
        ...(easing ? { easing } : {}),
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [Animated, animateSpin, spin, state]);

  useEffect(() => {
    if (!Animated || !pulse) return;
    if (!animatePulse) {
      pulse.setValue(0);
      return;
    }
    const half = state === "retrying" ? 160 : state === "thinking" ? 700 : 230;
    const easing = getEaseInOut();
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, {
          toValue: 1,
          duration: half,
          ...(easing ? { easing } : {}),
          useNativeDriver: true,
        }),
        Animated.timing(pulse, {
          toValue: 0,
          duration: half,
          ...(easing ? { easing } : {}),
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [Animated, animatePulse, pulse, state]);

  const center = size / 2;
  const dotRadius = Math.max(1.5, size * 0.125);
  const spread =
    state === "done"
      ? 0
      : state === "stopped"
        ? size * 0.22
        : state === "failed"
          ? size * 0.34
          : size * 0.31;

  const svg = (
    <Svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
      {state === "done" ? (
        <Circle cx={center} cy={center} r={dotRadius * 1.65} fill={color} />
      ) : (
        ARMS.map(({ dx, dy }, index) => {
          const innerSubagent = state === "subagent" && index % 2 === 1;
          const offset = innerSubagent ? 0 : spread;
          const r = innerSubagent ? dotRadius * 0.84 : dotRadius;
          const opacity = innerSubagent ? 0.55 : state === "stopped" ? 0.85 : 1;
          return (
            <Circle
              key={index}
              cx={center + dx * offset}
              cy={center + dy * offset}
              r={r}
              fill={color}
              fillOpacity={opacity}
            />
          );
        })
      )}
    </Svg>
  );

  const View = RN.View;

  if (!Animated || !spin || !pulse) {
    return (
      <View
        testID={testID ?? "status-pinwheel"}
        style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}
      >
        {svg}
      </View>
    );
  }

  const reverse = state === "retrying";
  const staticAngle = state === "stopped" || state === "failed" ? "45deg" : "0deg";
  const rotate = animateSpin
    ? spin.interpolate({
        inputRange: [0, 1],
        outputRange: reverse ? ["360deg", "0deg"] : ["0deg", "360deg"],
      })
    : staticAngle;
  const scale = animatePulse
    ? pulse.interpolate({
        inputRange: [0, 1],
        outputRange: [1, 0.78],
      })
    : 1;

  return (
    <View
      testID={testID ?? "status-pinwheel"}
      style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}
    >
      <Animated.View
        style={{
          width: size,
          height: size,
          transform: [{ rotate }, { scale }],
        }}
      >
        {svg}
      </Animated.View>
    </View>
  );
});
