import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cx } from "../../lib/cx";
import { usePresence } from "../../lib/motion";

interface ModalProps {
  open: boolean;
  onClose: () => void;
  /** Prevent closing with Escape or a click outside (e.g. while working). */
  locked?: boolean;
  width?: number;
  labelledBy?: string;
  children: ReactNode;
  className?: string;
}

export function Modal({ open, onClose, locked, width = 560, labelledBy, children, className }: ModalProps) {
  const panel = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  const { mounted, closing } = usePresence(open, 170);
  // Keep showing the last content while the dialog animates away.
  const [content, setContent] = useState<ReactNode>(children);
  if (open && content !== children) setContent(children);

  useEffect(() => {
    if (!open) return;
    restoreFocus.current = document.activeElement as HTMLElement | null;
    const timer = window.setTimeout(() => {
      const target = panel.current?.querySelector<HTMLElement>("[data-autofocus]") ?? panel.current;
      target?.focus();
    }, 0);
    return () => {
      window.clearTimeout(timer);
      restoreFocus.current?.focus?.();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !locked) {
        e.preventDefault();
        onClose();
      }
      if (e.key === "Tab" && panel.current) {
        // Keep focus inside the dialog.
        const focusable = panel.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, locked, onClose]);

  if (!mounted) return null;
  return createPortal(
    <div
      className={cx(
        "fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-6 dark:bg-black/45",
        closing ? "pointer-events-none animate-fade-out" : "animate-fade-in",
      )}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !locked && open) onClose();
      }}
    >
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        tabIndex={-1}
        style={{ width }}
        className={cx(
          "flex max-h-full max-w-full flex-col overflow-hidden rounded-2xl border border-line bg-card shadow-2xl shadow-black/30 outline-none dark:bg-raised",
          closing ? "animate-sheet-out" : "animate-sheet-in",
          className,
        )}
      >
        {open ? children : content}
      </div>
    </div>,
    document.body,
  );
}
