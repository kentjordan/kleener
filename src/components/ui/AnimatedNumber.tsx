// Figures that count toward their value. They stay in the target's unit
// while counting, so "11.7 GB" never flickers through KB and MB.

import { formatBytes, formatBytesLike, formatCount } from "../../lib/format";
import { useCountUp } from "../../lib/motion";

interface AnimatedBytesProps {
  value: number;
  /** Render the number and the unit separately (hero figures). */
  split?: { valueClass?: string; unitClass?: string };
  className?: string;
  duration?: number;
}

export function AnimatedBytes({ value, split, className, duration }: AnimatedBytesProps) {
  const { value: shown, start } = useCountUp(value, { duration });
  const reference = Math.max(Math.abs(value), Math.abs(start));
  const text = shown === value ? formatBytes(value) : formatBytesLike(shown, reference);
  if (split) {
    const [number, unit] = text.split(" ");
    return (
      <span className={className} aria-label={formatBytes(value)}>
        <span className={split.valueClass} aria-hidden>
          {number}
        </span>
        <span className={split.unitClass} aria-hidden>
          {unit}
        </span>
      </span>
    );
  }
  return (
    <span className={className} aria-label={formatBytes(value)}>
      <span aria-hidden>{text}</span>
    </span>
  );
}

export function AnimatedCount({ value, className, duration }: { value: number; className?: string; duration?: number }) {
  const { value: shown } = useCountUp(value, { duration });
  return (
    <span className={className} aria-label={formatCount(value)}>
      <span aria-hidden>{formatCount(Math.round(shown))}</span>
    </span>
  );
}
