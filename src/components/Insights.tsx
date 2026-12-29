// Building blocks for the chart strips on result pages: a collapsible panel
// that remembers whether it was open, cards for individual charts, and chips
// that show (and clear) the filters charts have applied.

import { ChevronRight, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import { cx } from "../lib/cx";

interface InsightsPanelProps {
  /** Remembers the open state per page. */
  id: string;
  title?: string;
  summary?: ReactNode;
  children: ReactNode;
  className?: string;
  /** Grid columns; container-query variants (@xl:…) respond to the panel's own width. */
  gridClassName?: string;
}

export function InsightsPanel({
  id,
  title = "Insights",
  summary,
  children,
  className,
  gridClassName = "grid-cols-[repeat(auto-fit,minmax(250px,1fr))]",
}: InsightsPanelProps) {
  const storageKey = `kleener.insights.${id}`;
  const [open, setOpen] = useState(() => localStorage.getItem(storageKey) !== "0");
  const toggle = () => {
    setOpen((o) => {
      localStorage.setItem(storageKey, o ? "0" : "1");
      return !o;
    });
  };
  return (
    <section className={cx("shrink-0 border-b border-line", className)}>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className="flex h-8 w-full items-center gap-1.5 px-6 text-left text-[12px] font-medium text-fg-2 hover:text-fg"
      >
        <ChevronRight size={13} strokeWidth={2.2} className={cx("transition-transform duration-300", open && "rotate-90")} />
        {title}
        {summary && <span className="ml-1 truncate font-normal text-fg-3">{summary}</span>}
      </button>
      <div className="collapsible" data-open={open}>
        <div className="@container">
          <div className={cx("stagger grid gap-3 px-6 pb-4 pt-0.5", gridClassName)}>{children}</div>
        </div>
      </div>
    </section>
  );
}

interface ChartCardProps {
  title: string;
  subtitle?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function ChartCard({ title, subtitle, action, children, className }: ChartCardProps) {
  return (
    <div className={cx("min-w-0 rounded-xl border border-line bg-card px-3 pb-3 pt-2.5 shadow-[0_1px_2px_rgba(0,0,0,0.04)]", className)}>
      <div className="mb-2 flex min-h-6 items-center gap-2 px-1">
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[12.5px] font-semibold text-fg">{title}</h3>
          {subtitle && <p className="truncate text-[11.5px] text-fg-3">{subtitle}</p>}
        </div>
        {action}
      </div>
      {children}
    </div>
  );
}

export interface FilterChip {
  key: string;
  label: string;
  onRemove: () => void;
}

/** The filters in effect, each removable, with a way to clear them all. */
export function FilterChips({ chips, onClear, className }: { chips: FilterChip[]; onClear: () => void; className?: string }) {
  if (chips.length === 0) return null;
  return (
    <div className={cx("flex flex-wrap items-center gap-1.5", className)}>
      {chips.map((chip) => (
        <span
          key={chip.key}
          className="inline-flex h-6 animate-pop-in items-center gap-1 rounded-full bg-accent-soft pl-2.5 pr-1 text-[12px] font-medium text-accent"
        >
          {chip.label}
          <button
            type="button"
            onClick={chip.onRemove}
            aria-label={`Remove filter ${chip.label}`}
            className="inline-flex size-4 items-center justify-center rounded-full hover:bg-accent/15"
          >
            <X size={11} strokeWidth={2.6} />
          </button>
        </span>
      ))}
      {chips.length > 1 && (
        <button type="button" onClick={onClear} className="h-6 rounded-full px-2 text-[12px] text-fg-2 hover:bg-hover hover:text-fg">
          Clear all
        </button>
      )}
    </div>
  );
}
