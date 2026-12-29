// Motion helpers shared by components: reduced-motion detection, animated
// numbers and enter/exit presence. CSS keyframes live in styles.css.

import { useEffect, useRef, useState } from "react";

const reducedQuery = typeof window !== "undefined" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;

export function prefersReducedMotion(): boolean {
  return reducedQuery?.matches ?? false;
}

export const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
export const easeInOutCubic = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/**
 * Animate a number toward `target`. Starts from `from` on mount, then tweens
 * from the currently shown value whenever the target changes. Returns the
 * value to show and the value the current tween started from.
 */
export function useCountUp(target: number, { duration = 850, from = 0 }: { duration?: number; from?: number } = {}) {
  const safeTarget = Number.isFinite(target) ? target : 0;
  const [state, setState] = useState(() => {
    const start = prefersReducedMotion() ? safeTarget : from;
    return { value: start, start };
  });
  const shown = useRef(state.value);

  useEffect(() => {
    if (prefersReducedMotion() || shown.current === safeTarget) {
      shown.current = safeTarget;
      setState({ value: safeTarget, start: safeTarget });
      return;
    }
    const startValue = shown.current;
    const began = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const t = Math.min(1, (now - began) / duration);
      const value = t >= 1 ? safeTarget : startValue + (safeTarget - startValue) * easeOutCubic(t);
      shown.current = value;
      setState({ value, start: startValue });
      if (t < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [safeTarget, duration]);

  return state;
}

/**
 * Keep an element mounted while its exit animation plays. `closing` is true
 * from the moment `open` turns false until `exitMs` later.
 */
export function usePresence(open: boolean, exitMs = 180): { mounted: boolean; closing: boolean } {
  const [mounted, setMounted] = useState(open);

  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    if (prefersReducedMotion()) {
      setMounted(false);
      return;
    }
    const timer = window.setTimeout(() => setMounted(false), exitMs);
    return () => window.clearTimeout(timer);
  }, [open, exitMs]);

  return { mounted: open || mounted, closing: !open && mounted };
}

/**
 * True for a moment after `key` changes, so freshly shown rows can animate in
 * without rows that mount later (while scrolling) animating too.
 */
export function useFresh(key: unknown, ms = 900): boolean {
  const [fresh, setFresh] = useState(true);
  useEffect(() => {
    setFresh(true);
    const timer = window.setTimeout(() => setFresh(false), ms);
    return () => window.clearTimeout(timer);
  }, [key, ms]);
  return fresh && !prefersReducedMotion();
}

/** Delay for the n-th item of a staggered entrance, capped so long lists don't lag. */
export function staggerDelay(index: number, step = 40, max = 480): string {
  return `${Math.min(index * step, max)}ms`;
}
