import { AppWindowMac, type LucideIcon } from "lucide-react";
import { useAppIcon } from "../lib/appIcons";
import { cx } from "../lib/cx";

interface AppIconProps {
  /** The app bundle. Without one, the fallback glyph is shown. */
  path: string | null | undefined;
  size?: number;
  /** Shown when there is no app, or macOS has no icon for it. */
  fallback?: LucideIcon;
  className?: string;
}

/** An app's own icon, as Finder shows it. */
export function AppIcon({ path, size = 32, fallback: Fallback = AppWindowMac, className }: AppIconProps) {
  const url = useAppIcon(path, size);
  if (url) {
    return <img src={url} alt="" width={size} height={size} draggable={false} className={cx("shrink-0 animate-fade-in", className)} />;
  }
  if (url === undefined) {
    // Loading: keep the space so the row doesn't shift when the icon arrives.
    return <span aria-hidden className={cx("shrink-0", className)} style={{ width: size, height: size }} />;
  }
  return (
    <span
      aria-hidden
      className={cx("flex shrink-0 items-center justify-center rounded-[24%] bg-black/[0.05] text-fg-3 dark:bg-white/[0.08]", className)}
      style={{ width: size, height: size }}
    >
      <Fallback size={Math.round(size * 0.6)} strokeWidth={1.7} />
    </span>
  );
}
