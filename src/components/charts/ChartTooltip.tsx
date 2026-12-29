// The one tooltip all charts share: value first (strong), label after.

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

interface ChartTooltipProps {
  /** Anchor point inside the chart's positioned container. */
  x: number;
  y: number;
  /** Size of that container, to keep the tooltip inside it. */
  width: number;
  value: ReactNode;
  label: ReactNode;
  detail?: ReactNode;
}

export function ChartTooltip({ x, y, width, value, label, detail }: ChartTooltipProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width: w, height: h } = el.getBoundingClientRect();
    if (Math.abs(w - size.w) > 0.5 || Math.abs(h - size.h) > 0.5) setSize({ w, h });
  });

  const left = Math.min(Math.max(0, x - size.w / 2), Math.max(0, width - size.w));
  const above = y - size.h - 10;
  const top = above < -4 ? y + 14 : above;

  return (
    <div
      ref={ref}
      aria-hidden
      className="pointer-events-none absolute z-20 w-max max-w-[260px] rounded-lg border border-line bg-raised px-2.5 py-1.5 text-[12px] leading-[1.35] shadow-lg shadow-black/15"
      style={{ left, top, visibility: size.w ? "visible" : "hidden", transition: "left 90ms ease-out, top 90ms ease-out" }}
    >
      <div className="tabular font-semibold text-fg">{value}</div>
      <div className="text-fg-2">{label}</div>
      {detail && <div className="text-fg-3">{detail}</div>}
    </div>
  );
}
