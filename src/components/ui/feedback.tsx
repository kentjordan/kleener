// Status and feedback components: spinners, progress, badges, banners,
// empty states and toasts.

import {
  CircleCheck,
  CircleExclamationPoint,
  Info,
  TriangleExclamationPoint,
  X,
  type LucideIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { useToasts, type ToastTone } from "../../stores/toasts";
import { cx } from "../../lib/cx";

export function Spinner({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      className={cx("animate-spin", className)}
      aria-hidden
      fill="none"
    >
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.2" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

interface ProgressBarProps {
  /** 0–1, or null for indeterminate. */
  value: number | null;
  tone?: "accent" | "danger";
  className?: string;
  label?: string;
}

export function ProgressBar({ value, tone = "accent", className, label }: ProgressBarProps) {
  const fill = tone === "danger" ? "bg-danger" : "bg-accent";
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value == null ? undefined : Math.round(value * 100)}
      className={cx("relative h-1.5 w-full overflow-hidden rounded-full bg-track", className)}
    >
      {value == null ? (
        <div className={cx("indeterminate-bar absolute inset-y-0 left-0 w-2/5 rounded-full", fill)} />
      ) : (
        <div
          className={cx("h-full rounded-full transition-[width] duration-300 ease-out", fill)}
          style={{ width: `${Math.min(100, Math.max(0, value * 100))}%` }}
        />
      )}
    </div>
  );
}

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";

const BADGE_TONES: Record<BadgeTone, string> = {
  neutral: "bg-black/[0.06] text-fg-2 dark:bg-white/10",
  accent: "bg-accent-soft text-accent",
  success: "bg-success-soft text-success",
  warning: "bg-warning-soft text-warning",
  danger: "bg-danger-soft text-danger",
};

export function Badge({
  tone = "neutral",
  icon: Icon,
  children,
  title,
  className,
}: {
  tone?: BadgeTone;
  icon?: LucideIcon;
  children: ReactNode;
  title?: string;
  className?: string;
}) {
  return (
    <span
      title={title}
      className={cx(
        "inline-flex h-[18px] shrink-0 items-center gap-1 whitespace-nowrap rounded-[5px] px-1.5 text-[11px] font-medium",
        BADGE_TONES[tone],
        className,
      )}
    >
      {Icon && <Icon size={11} strokeWidth={2.2} />}
      {children}
    </span>
  );
}

interface EmptyStateProps {
  icon: LucideIcon;
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  className?: string;
  tone?: "neutral" | "success";
}

export function EmptyState({ icon: Icon, title, description, children, className, tone = "neutral" }: EmptyStateProps) {
  return (
    <div className={cx("stagger flex flex-col items-center justify-center px-8 py-12 text-center", className)}>
      <div
        className={cx(
          "mb-4 flex size-14 items-center justify-center rounded-2xl",
          tone === "success" ? "bg-success-soft text-success" : "bg-accent-soft text-accent",
        )}
      >
        <Icon size={26} strokeWidth={1.7} className="animate-float" />
      </div>
      <h2 className="text-[15px] font-semibold text-fg">{title}</h2>
      {description && <div className="mt-1.5 max-w-md text-[13px] leading-relaxed text-fg-2">{description}</div>}
      {children && <div className="mt-5 flex flex-wrap items-center justify-center gap-2">{children}</div>}
    </div>
  );
}

const BANNER_TONES: Record<ToastTone, { icon: LucideIcon; box: string; icon_: string }> = {
  info: { icon: Info, box: "bg-accent-soft/60 border-accent/20", icon_: "text-accent" },
  success: { icon: CircleCheck, box: "bg-success-soft border-success/20", icon_: "text-success" },
  warning: { icon: TriangleExclamationPoint, box: "bg-warning-soft border-warning/25", icon_: "text-warning" },
  error: { icon: CircleExclamationPoint, box: "bg-danger-soft border-danger/25", icon_: "text-danger" },
};

interface BannerProps {
  tone?: ToastTone;
  title: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  className?: string;
  icon?: LucideIcon;
}

export function Banner({ tone = "info", title, children, actions, className, icon }: BannerProps) {
  const t = BANNER_TONES[tone];
  const Icon = icon ?? t.icon;
  return (
    <div className={cx("flex items-start gap-3 rounded-xl border px-3.5 py-3", t.box, className)} role={tone === "error" ? "alert" : "status"}>
      <Icon size={17} className={cx("mt-px shrink-0", t.icon_)} strokeWidth={2} />
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-semibold text-fg">{title}</div>
        {children && <div className="mt-0.5 text-[12.5px] leading-relaxed text-fg-2">{children}</div>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2 self-center">{actions}</div>}
    </div>
  );
}

export function Toasts() {
  const { toasts, dismiss } = useToasts();
  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-[340px] flex-col gap-2" aria-live="polite">
      {toasts.map((t) => {
        const tone = BANNER_TONES[t.tone];
        const Icon = tone.icon;
        return (
          <div
            key={t.id}
            className={cx(
              "pointer-events-auto flex items-start gap-2.5 rounded-xl border border-line bg-raised/95 px-3.5 py-3 shadow-lg shadow-black/15 backdrop-blur-xl",
              t.leaving ? "pointer-events-none animate-toast-out" : "animate-toast-in",
            )}
          >
            <Icon size={17} className={cx("mt-px shrink-0 animate-pop [animation-delay:120ms]", tone.icon_)} />
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-semibold">{t.title}</div>
              {t.message && <div className="selectable mt-0.5 break-words text-[12px] text-fg-2">{t.message}</div>}
            </div>
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => dismiss(t.id)}
              className="-mr-1 -mt-0.5 inline-flex size-5 items-center justify-center rounded text-fg-3 hover:bg-hover hover:text-fg"
            >
              <X size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
