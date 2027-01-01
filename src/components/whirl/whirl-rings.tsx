"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  AnimatePresence,
  animate,
  motion,
  useMotionValue,
  useTransform,
  type MotionValue,
} from "framer-motion";

import { pinRasterPath } from "@/lib/motion";

const OUTER_MASK: CSSProperties = maskStyle("/whirl-ring-outer.svg");
const INNER_MASK: CSSProperties = maskStyle("/whirl-ring-inner.svg");

const SPIN_SECONDS = 1.8;
const SPIN_PAUSE_SECONDS = 0.1;
const SPIN_EASE = [0.65, 0, 0.35, 1] as const;
const BREATHE_DEPTH = 0.15;

const parkedPoses = new Map<string, { pose: number; at: number }>();
const PARKED_POSE_TTL_MS = 1000;

function resumePose(id: string | undefined) {
  if (!id) return 0;
  const parked = parkedPoses.get(id);
  if (!parked || performance.now() - parked.at > PARKED_POSE_TTL_MS) return 0;
  return parked.pose;
}

function maskStyle(url: string): CSSProperties {
  return {
    WebkitMaskImage: `url(${url})`,
    maskImage: `url(${url})`,
    WebkitMaskRepeat: "no-repeat",
    maskRepeat: "no-repeat",
    WebkitMaskPosition: "center",
    maskPosition: "center",
    WebkitMaskSize: "contain",
    maskSize: "contain",
  };
}

export type RingLayer = {
  className?: string;
  style?: CSSProperties;
};

export const TWIRL_MS = 2840;
const TWIRL_FADE_SECONDS = 0.16;

export function useTwirl() {
  const [twirling, setTwirling] = useState(false);
  const busyRef = useRef(false);
  const timersRef = useRef<ReturnType<typeof setTimeout>[]>([]);

  useEffect(
    () => () => timersRef.current.forEach((t) => clearTimeout(t)),
    [],
  );

  const twirl = () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setTwirling(true);
    timersRef.current = [
      setTimeout(() => setTwirling(false), TWIRL_MS),
      setTimeout(() => {
        busyRef.current = false;
      }, TWIRL_MS + TWIRL_FADE_SECONDS * 1000),
    ];
  };

  return { twirling, twirl };
}

const ANIMATED_MARK_WIDTH_PCT = (240 / 182) * 100;
const ANIMATED_MARK_HEIGHT_PCT = (242 / 182) * 100;

export function WhirlAnimatedMark({
  className = "",
}: {
  className?: string;
}) {
  return (
    <motion.img
      src="/whirl-animate.svg"
      alt=""
      aria-hidden
      draggable={false}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{
        duration: TWIRL_FADE_SECONDS,
        ease: [0.22, 1, 0.36, 1],
      }}
      style={{
        width: `${ANIMATED_MARK_WIDTH_PCT}%`,
        height: `${ANIMATED_MARK_HEIGHT_PCT}%`,
      }}
      className={`pointer-events-none absolute top-1/2 left-1/2 max-w-none -translate-x-1/2 -translate-y-1/2 dark:invert ${className}`}
    />
  );
}

export function WhirlHoverMark({
  twirling,
  layers,
}: {
  twirling: boolean;
  layers: RingLayer[];
}) {
  return (
    <>
      <WhirlRings
        layers={layers}
        className={`transition-opacity duration-150 ease-out ${
          twirling ? "opacity-0" : "opacity-100"
        }`}
      />
      <AnimatePresence>
        {twirling && <WhirlAnimatedMark key="animated-whirl" />}
      </AnimatePresence>
    </>
  );
}

export function WhirlRings({
  spin = false,
  breathe = false,
  layers,
  className = "",
  continuityId,
}: {
  spin?: boolean;
  breathe?: boolean;
  layers: RingLayer[];
  className?: string;
  continuityId?: string;
}) {
  const [initialPose] = useState(() => resumePose(continuityId));
  const rotation = useMotionValue(initialPose);
  const counterRotation = useTransform(rotation, (r) => -r);
  const scale = useTransform(rotation, (r) =>
    breathe
      ? 1 - BREATHE_DEPTH * Math.sin(Math.PI * ((((r % 360) + 360) % 360) / 360))
      : 1,
  );

  useEffect(() => {
    if (!continuityId) return;
    return () => {
      parkedPoses.set(continuityId, {
        pose: rotation.get(),
        at: performance.now(),
      });
    };
  }, [continuityId, rotation]);

  useEffect(() => {
    if (spin) {
      const from = rotation.get();
      const controls = animate(rotation, [from, from + 360], {
        duration: SPIN_SECONDS,
        ease: SPIN_EASE,
        repeat: Infinity,
        repeatDelay: SPIN_PAUSE_SECONDS,
      });
      return () => controls.stop();
    }

    const current = rotation.get();
    const rest = Math.ceil(current / 360) * 360;
    if (rest === current) {
      rotation.set(0);
      return;
    }
    const controls = animate(rotation, rest, {
      duration: 0.25 + ((rest - current) / 360) * 0.5,
      ease: "easeOut",
      onComplete: () => rotation.set(0),
    });
    return () => controls.stop();
  }, [spin, rotation]);

  const ring = (
    mask: CSSProperties,
    rotate: MotionValue<number>,
    counter: MotionValue<number>,
  ) => (
    <motion.span
      className="absolute inset-0"
      style={{ ...mask, rotate, willChange: "auto" }}
      transformTemplate={pinRasterPath}
    >
      <motion.span
        className="absolute -inset-1/4"
        style={{ rotate: counter, willChange: "auto" }}
        transformTemplate={pinRasterPath}
      >
        {layers.map((layer, i) => (
          <span
            key={i}
            className={`absolute inset-0 ${layer.className ?? ""}`}
            style={layer.style}
          />
        ))}
      </motion.span>
    </motion.span>
  );

  return (
    <motion.span
      aria-hidden
      className={`pointer-events-none absolute inset-0 ${className}`}
      style={{ scale, willChange: "auto" }}
      transformTemplate={pinRasterPath}
    >
      {ring(OUTER_MASK, rotation, counterRotation)}
      {ring(INNER_MASK, counterRotation, rotation)}
    </motion.span>
  );
}
