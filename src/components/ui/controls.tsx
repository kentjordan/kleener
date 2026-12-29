// Basic controls styled after macOS.

import { Check, Minus, Search, X, type LucideIcon } from "lucide-react";
import { forwardRef, useId, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode } from "react";
import { cx } from "../../lib/cx";
import { Spinner } from "./feedback";

// ----------------------------------------------------------------- button

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "danger-soft";
type ButtonSize = "sm" | "md" | "lg";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: LucideIcon;
  loading?: boolean;
}

const VARIANTS: Record<ButtonVariant, string> = {
  primary: "bg-accent text-white hover:bg-accent-hover shadow-sm shadow-black/10",
  secondary: "bg-card text-fg border border-line-strong hover:bg-hover shadow-sm shadow-black/5 dark:bg-raised",
  ghost: "text-fg-2 hover:bg-hover hover:text-fg",
  danger: "bg-danger text-white hover:brightness-110 shadow-sm shadow-black/10",
  "danger-soft": "bg-danger-soft text-danger hover:brightness-95 dark:hover:brightness-125",
};

const SIZES: Record<ButtonSize, string> = {
  sm: "h-6 px-2 text-[12px] gap-1 rounded-md",
  md: "h-7 px-3 text-[13px] gap-1.5 rounded-md",
  lg: "h-9 px-4 text-[14px] gap-2 rounded-lg font-medium",
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "secondary", size = "md", icon: Icon, loading, className, children, disabled, type = "button", ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      className={cx(
        "inline-flex shrink-0 select-none items-center justify-center whitespace-nowrap font-medium transition-[background-color,color,filter,opacity] duration-150 active:brightness-95 disabled:pointer-events-none disabled:opacity-45",
        VARIANTS[variant],
        SIZES[size],
        className,
      )}
      {...rest}
    >
      {loading ? <Spinner size={size === "lg" ? 15 : 13} /> : Icon ? <Icon size={size === "lg" ? 16 : 14} strokeWidth={2} /> : null}
      {children}
    </button>
  );
});

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: LucideIcon;
  label: string;
  size?: number;
  tone?: "default" | "danger";
}

export function IconButton({ icon: Icon, label, size = 15, tone = "default", className, type = "button", ...rest }: IconButtonProps) {
  return (
    <button
      type={type}
      aria-label={label}
      title={label}
      className={cx(
        "inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors disabled:pointer-events-none disabled:opacity-40",
        tone === "danger" ? "text-danger hover:bg-danger-soft" : "text-fg-2 hover:bg-hover hover:text-fg",
        className,
      )}
      {...rest}
    >
      <Icon size={size} strokeWidth={1.9} />
    </button>
  );
}

// --------------------------------------------------------------- checkbox

interface CheckboxProps {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  className?: string;
}

export function Checkbox({ checked, indeterminate, disabled, onChange, label, className }: CheckboxProps) {
  const on = checked || indeterminate;
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={indeterminate ? "mixed" : checked}
      aria-label={label}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onChange(indeterminate ? true : !checked);
      }}
      className={cx(
        "inline-flex size-[15px] shrink-0 items-center justify-center rounded-[4px] border transition-colors disabled:opacity-40",
        on
          ? "border-accent bg-accent text-white"
          : "border-line-strong bg-card hover:border-fg-3 dark:bg-white/5",
        className,
      )}
    >
      {indeterminate ? <Minus size={11} strokeWidth={3} /> : checked ? <Check size={11} strokeWidth={3} /> : null}
    </button>
  );
}

// ----------------------------------------------------------------- switch

interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  label: string;
}

export function Switch({ checked, onChange, disabled, label }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        "relative inline-flex h-[22px] w-[38px] shrink-0 items-center rounded-full transition-colors duration-200 disabled:opacity-40",
        checked ? "bg-accent" : "bg-black/15 dark:bg-white/20",
      )}
    >
      <span
        className={cx(
          "absolute left-[2px] size-[18px] rounded-full bg-white shadow-sm shadow-black/30 transition-transform duration-200",
          checked && "translate-x-4",
        )}
      />
    </button>
  );
}

// ------------------------------------------------------ segmented control

interface SegmentedProps<T extends string> {
  value: T;
  options: { value: T; label: ReactNode; title?: string }[];
  onChange: (value: T) => void;
  size?: "sm" | "md";
  label?: string;
}

export function SegmentedControl<T extends string>({ value, options, onChange, size = "md", label }: SegmentedProps<T>) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="inline-flex shrink-0 items-center rounded-lg bg-black/[0.06] p-0.5 dark:bg-white/[0.08]"
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            title={option.title}
            onClick={() => onChange(option.value)}
            className={cx(
              "inline-flex items-center gap-1.5 whitespace-nowrap rounded-md font-medium transition-all duration-150",
              size === "sm" ? "h-5 px-2 text-[11.5px]" : "h-6 px-2.5 text-[12.5px]",
              active ? "bg-card text-fg shadow-sm shadow-black/15 dark:bg-white/20" : "text-fg-2 hover:text-fg",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

// ----------------------------------------------------------------- select

interface SelectProps<T extends string | number> {
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  label: string;
  className?: string;
  disabled?: boolean;
}

export function Select<T extends string | number>({ value, options, onChange, label, className, disabled }: SelectProps<T>) {
  const id = useId();
  return (
    <span className={cx("relative inline-flex", className)}>
      <label htmlFor={id} className="sr-only">
        {label}
      </label>
      <select
        id={id}
        value={String(value)}
        disabled={disabled}
        onChange={(e) => {
          const found = options.find((o) => String(o.value) === e.target.value);
          if (found) onChange(found.value);
        }}
        className="h-7 w-full appearance-none rounded-md border border-line-strong bg-card pl-2.5 pr-7 text-[13px] shadow-sm shadow-black/5 outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-45 dark:bg-raised"
      >
        {options.map((o) => (
          <option key={String(o.value)} value={String(o.value)}>
            {o.label}
          </option>
        ))}
      </select>
      <svg
        aria-hidden
        viewBox="0 0 10 14"
        className="pointer-events-none absolute right-2 top-1/2 h-3 w-2 -translate-y-1/2 text-fg-2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M2 5l3-3 3 3M2 9l3 3 3-3" />
      </svg>
    </span>
  );
}

// ------------------------------------------------------------ search field

interface SearchFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "onChange"> {
  value: string;
  onChange: (value: string) => void;
}

export function SearchField({ value, onChange, className, placeholder = "Search", ...rest }: SearchFieldProps) {
  return (
    <span className={cx("relative inline-flex items-center", className)}>
      <Search size={13} className="pointer-events-none absolute left-2 text-fg-3" />
      <input
        type="search"
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        autoCorrect="off"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && value) {
            e.stopPropagation();
            onChange("");
          }
        }}
        className="selectable h-7 w-full rounded-md border border-line-strong bg-card pl-7 pr-7 text-[13px] shadow-sm shadow-black/5 outline-none placeholder:text-fg-3 focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-accent/40 dark:bg-raised [&::-webkit-search-cancel-button]:hidden"
        {...rest}
      />
      {value && (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => onChange("")}
          className="absolute right-1.5 inline-flex size-4 items-center justify-center rounded-full bg-fg-3/60 text-white hover:bg-fg-3"
        >
          <X size={10} strokeWidth={3} />
        </button>
      )}
    </span>
  );
}

// ------------------------------------------------------------------- card

export function Card({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div className={cx("rounded-xl border border-line bg-card shadow-[0_1px_2px_rgba(0,0,0,0.04)]", className)}>
      {children}
    </div>
  );
}
