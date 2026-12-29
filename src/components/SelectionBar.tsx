import type { ReactNode } from "react";
import { plural } from "../lib/format";
import { AnimatedBytes } from "./ui/AnimatedNumber";

interface SelectionBarProps {
  count: number;
  bytes: number;
  children: ReactNode;
  /** Shown on the left when nothing is selected. */
  hint?: ReactNode;
  extra?: ReactNode;
}

/** Bottom bar with the selection summary and the actions that apply to it. */
export function SelectionBar({ count, bytes, children, hint, extra }: SelectionBarProps) {
  return (
    <div className="flex h-[52px] shrink-0 items-center gap-3 border-t border-line bg-card/80 px-6 backdrop-blur-xl dark:bg-card/60">
      <div className="min-w-0 flex-1 text-[12.5px]">
        {count > 0 ? (
          <span key="selection" className="inline-block animate-slide-in">
            <span className="font-semibold text-fg">{plural(count, "item")}</span>
            <span className="text-fg-2"> selected · </span>
            <AnimatedBytes value={bytes} duration={450} className="tabular font-semibold text-fg" />
          </span>
        ) : (
          <span key="hint" className="inline-block animate-fade-in text-fg-3">
            {hint ?? "Select items to remove them."}
          </span>
        )}
        {extra}
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}
