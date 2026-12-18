import { useEffect, useRef, useState } from "react";

/**
 * True once `active` has stayed true for `delayMs`. Once true it stays true for at least
 * `holdMs`, even if `active` ends sooner. Use it for a busy look that is usually over before
 * anyone could read it: showing it at once, or for a moment, makes the control blink.
 *
 *   const busyShown = useDelayedFlag(isBusy, 500, 300);
 */
export function useDelayedFlag(active: boolean, delayMs: number, holdMs = 0): boolean {
  const [shown, setShown] = useState(false);
  const shownAtRef = useRef(0);
  useEffect(() => {
    if (active === shown) return;
    // Showing waits out the delay. Hiding waits out whatever is left of the hold.
    const wait = active ? delayMs : shownAtRef.current + holdMs - performance.now();
    const timer = window.setTimeout(
      () => {
        if (active) shownAtRef.current = performance.now();
        setShown(active);
      },
      Math.max(0, wait),
    );
    return () => window.clearTimeout(timer);
  }, [active, delayMs, holdMs, shown]);
  return shown;
}
