// Squarified treemap of a folder, two levels deep. One hue family: folders are
// blue steps, files gray, grouped small items a lighter gray. Labels appear
// only where they fit; every cell has a hover tooltip, and the list beside the
// map is its table view.
//
// Motion: opening a folder zooms into its cell (the old view zooms past and
// fades while the new one grows out of the cell), going up zooms back out,
// a fresh view cascades in, and cells glide to new sizes when data changes.

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { cx } from "../../lib/cx";
import { formatBytes, formatCount, formatPercent } from "../../lib/format";
import { prefersReducedMotion } from "../../lib/motion";
import { isWithin } from "../../lib/paths";
import { squarify, type Rect } from "../../lib/squarify";
import type { TreeEntry } from "../../lib/types";

type Fill = "frame" | "folder" | "file" | "small";

function fillFor(entry: TreeEntry): Fill {
  if (entry.kind === "directory" && !entry.isPackage) return "folder";
  if (entry.kind === "smallFiles" || entry.kind === "remainder") return "small";
  return "file";
}

const FILL_VAR: Record<Fill, string> = {
  frame: "var(--seq-frame)",
  folder: "var(--seq-fill)",
  file: "var(--seq-file)",
  small: "var(--seq-small)",
};

const HEADER = 18;
const GAP = 2;
const ZOOM_MS = 620;
const EASE = "cubic-bezier(0.22, 1, 0.36, 1)";

interface TreemapProps {
  root: TreeEntry;
  onOpen: (entry: TreeEntry) => void;
  onSelect?: (entry: TreeEntry) => void;
  selectedPath?: string | null;
  /** Hold the current view at reduced opacity while the next one loads. */
  dimmed?: boolean;
  className?: string;
}

interface Cell {
  entry: TreeEntry;
  rect: Rect;
  fill: Fill;
  depth: 1 | 2;
  parent?: TreeEntry;
  /** Show a label (name + size). */
  label: boolean;
  framed: boolean;
  /** Order of the depth-1 cell this belongs to (largest first), for the cascade. */
  order: number;
}

/** How the current view arrived; "idle" once its animation is over. */
type Mode = "enter" | "down" | "up" | "update" | "idle";

interface Shown {
  root: TreeEntry;
  /** The view being zoomed away from, drawn on top while it fades. */
  prev: TreeEntry | null;
  mode: Mode;
  id: number;
}

function layoutCells(root: TreeEntry, w: number, h: number): Cell[] {
  const out: Cell[] = [];
  if (w <= 0 || h <= 0) return out;
  const children = (root.children ?? []).filter((c) => c.size > 0);
  const placed = squarify(
    children.map((c) => ({ value: c.size, data: c })),
    { x: 0, y: 0, w, h },
  );
  placed.forEach(({ rect, data: entry }, order) => {
    const inner = inset(rect, GAP / 2);
    const grandChildren = (entry.children ?? []).filter((c) => c.size > 0);
    const canFrame = entry.kind === "directory" && !entry.isPackage && grandChildren.length > 0 && inner.w > 70 && inner.h > 46;
    if (canFrame) {
      out.push({ entry, rect: inner, fill: "frame", depth: 1, label: true, framed: true, order });
      const area = { x: inner.x + 3, y: inner.y + HEADER, w: inner.w - 6, h: inner.h - HEADER - 3 };
      // The children may not add up to the folder's size (unlisted items).
      const listed = grandChildren.reduce((s, c) => s + c.size, 0);
      const scaleArea = Math.min(1, listed / Math.max(1, entry.size));
      const sub = fitArea(area, scaleArea);
      for (const { rect: r, data: child } of squarify(
        grandChildren.map((c) => ({ value: c.size, data: c })),
        sub,
      )) {
        const cr = inset(r, GAP / 2);
        if (cr.w < 1 || cr.h < 1) continue;
        out.push({ entry: child, rect: cr, fill: fillFor(child), depth: 2, parent: entry, label: cr.w > 64 && cr.h > 30, framed: false, order });
      }
    } else {
      out.push({ entry, rect: inner, fill: fillFor(entry), depth: 1, label: inner.w > 56 && inner.h > 30, framed: false, order });
    }
  });
  return out;
}

/** The cell showing `path`, or the depth-1 cell that contains it. */
function findRect(cells: Cell[], path: string): Rect | undefined {
  return (
    cells.find((c) => c.entry.path === path && c.entry.kind === "directory")?.rect ??
    cells.find((c) => c.depth === 1 && c.entry.kind === "directory" && isWithin(path, c.entry.path))?.rect
  );
}

export function Treemap({ root, onOpen, onSelect, selectedPath, dimmed, className }: TreemapProps) {
  const box = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const ghostLayer = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [hover, setHover] = useState<{ cell: Cell; x: number; y: number } | null>(null);
  const [shown, setShown] = useState<Shown>({ root, prev: null, mode: "enter", id: 0 });

  // A new root arrived: decide how to move to it (derived during render).
  if (shown.root !== root) {
    const from = shown.root.path;
    const mode: Mode = root.path === from ? "update" : isWithin(root.path, from) ? "down" : isWithin(from, root.path) ? "up" : "enter";
    setShown({ root, prev: mode === "down" || mode === "up" ? shown.root : null, mode, id: shown.id + 1 });
  }

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setSize({ w: Math.floor(width), h: Math.floor(height) });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const cells = useMemo(() => layoutCells(shown.root, size.w, size.h), [shown.root, size.w, size.h]);
  const ghostCells = useMemo(() => (shown.prev ? layoutCells(shown.prev, size.w, size.h) : []), [shown.prev, size.w, size.h]);

  // The cascade and the glide end on their own; settle to idle afterwards so
  // later resizes don't animate every cell.
  useLayoutEffect(() => {
    if (shown.mode !== "enter" && shown.mode !== "update") return;
    const id = shown.id;
    const timer = window.setTimeout(() => setShown((s) => (s.id === id ? { ...s, mode: "idle" } : s)), shown.mode === "enter" ? 1200 : 450);
    return () => window.clearTimeout(timer);
  }, [shown.id, shown.mode]);

  // Zoom between a folder and its parent or child.
  const ready = size.w > 0 && size.h > 0;
  useLayoutEffect(() => {
    if (shown.mode !== "down" && shown.mode !== "up") return;
    const id = shown.id;
    const clearGhost = () => setShown((s) => (s.id === id ? { ...s, prev: null, mode: "idle" } : s));
    const content = layer.current;
    const ghost = ghostLayer.current;
    if (!ready || !content || !shown.prev) return;
    const r = shown.mode === "down" ? findRect(ghostCells, shown.root.path) : findRect(cells, shown.prev.path);
    if (prefersReducedMotion() || !r || r.w < 2 || r.h < 2) {
      clearGhost();
      return;
    }
    const { w: W, h: H } = size;
    const sx = W / r.w;
    const sy = H / r.h;
    // Full view → the cell's rectangle, and the cell's rectangle → full view.
    const into = `translate(${r.x}px, ${r.y}px) scale(${r.w / W}, ${r.h / H})`;
    const outOf = `translate(${-r.x * sx}px, ${-r.y * sy}px) scale(${sx}, ${sy})`;
    const timing: KeyframeAnimationOptions = { duration: ZOOM_MS, easing: EASE, fill: "both" };
    const incoming = content.animate(
      [
        { transform: shown.mode === "down" ? into : outOf, opacity: 0.25 },
        { opacity: 1, offset: 0.45 },
        { transform: "none", opacity: 1 },
      ],
      timing,
    );
    const outgoing = ghost?.animate(
      [
        { transform: "none", opacity: 1 },
        { opacity: 0, offset: 0.6 },
        { transform: shown.mode === "down" ? outOf : into, opacity: 0 },
      ],
      timing,
    );
    let alive = true;
    (outgoing ?? incoming).finished.then(
      () => alive && clearGhost(),
      () => undefined,
    );
    return () => {
      alive = false;
      incoming.cancel();
      outgoing?.cancel();
    };
    // Runs once per transition, as soon as the view has a size.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown.id, ready]);

  const total = shown.root.size;
  const zooming = !!shown.prev;
  const cascade = shown.mode === "enter";

  return (
    <div
      ref={box}
      className={cx("relative overflow-hidden transition-opacity duration-300", dimmed && "opacity-60", className)}
      onMouseLeave={() => setHover(null)}
    >
      <div ref={layer} className="absolute inset-0" style={{ transformOrigin: "0 0" }}>
        {cells.map((cell) => (
          <CellView
            key={`${cell.depth}:${cell.entry.path}:${cell.entry.kind}`}
            cell={cell}
            selected={selectedPath === cell.entry.path}
            cascade={cascade}
            glide={shown.mode === "update"}
            labelDelay={shown.mode === "down" || shown.mode === "up" ? ZOOM_MS * 0.45 : null}
            onHover={(e) => {
              const bounds = box.current?.getBoundingClientRect();
              if (bounds) setHover({ cell, x: e.clientX - bounds.left, y: e.clientY - bounds.top });
            }}
            onActivate={() => {
              const { entry } = cell;
              if (entry.kind === "smallFiles" || entry.kind === "remainder") return;
              setHover(null);
              if (entry.kind === "directory" && !entry.isPackage) onOpen(entry);
              else onSelect?.(entry);
            }}
          />
        ))}
      </div>
      {zooming && ghostCells.length > 0 && (
        <div ref={ghostLayer} aria-hidden className="pointer-events-none absolute inset-0" style={{ transformOrigin: "0 0" }}>
          {ghostCells.map((cell) => (
            <CellView key={`${cell.depth}:${cell.entry.path}:${cell.entry.kind}`} cell={cell} ghost />
          ))}
        </div>
      )}
      {hover && !zooming && <TreemapTooltip cell={hover.cell} total={total} x={hover.x} y={hover.y} width={size.w} height={size.h} />}
    </div>
  );
}

interface CellViewProps {
  cell: Cell;
  selected?: boolean;
  /** Part of a fresh view: grow in, largest cells first. */
  cascade?: boolean;
  /** The data just changed: move and resize smoothly to the new layout. */
  glide?: boolean;
  /** Fade labels in after a zoom (ms), so they don't smear while scaling. */
  labelDelay?: number | null;
  ghost?: boolean;
  onHover?: (e: React.MouseEvent) => void;
  onActivate?: () => void;
}

function CellView({ cell, selected, cascade, glide, labelDelay, ghost, onHover, onActivate }: CellViewProps) {
  const { entry, rect, fill } = cell;
  const interactive = !ghost && entry.kind !== "smallFiles" && entry.kind !== "remainder";
  const delay = Math.min(cell.order * 32, 420) + (cell.depth === 2 ? 110 : 0);
  const style: React.CSSProperties = {
    left: rect.x,
    top: rect.y,
    width: Math.max(0, rect.w),
    height: Math.max(0, rect.h),
    background: FILL_VAR[fill],
    color: "var(--seq-ink)",
    ...(cascade && !ghost ? { animation: `tm-in 520ms ${EASE} ${delay}ms both` } : null),
  };
  const content = cell.label && (
    <div
      className={cx("pointer-events-none absolute inset-x-1.5 truncate text-[11px] leading-[15px]", cell.framed ? "top-[2px] font-semibold" : "top-1")}
      style={labelDelay != null ? { animation: `fade-in 260ms ease-out ${labelDelay}ms both` } : undefined}
    >
      <span>{entry.name}</span>
      {!cell.framed && rect.h > 44 && <div className="truncate opacity-75">{formatBytes(entry.size)}</div>}
      {cell.framed && <span className="ml-1.5 font-normal opacity-75">{formatBytes(entry.size)}</span>}
    </div>
  );
  const className = cx(
    "absolute overflow-hidden rounded-[3px] text-left",
    // Glide to new sizes when the data changes; hover and press respond quickly.
    !ghost && (glide ? "transition-[left,top,width,height,filter,box-shadow] duration-300 ease-out" : "transition-[filter,box-shadow] duration-150"),
    interactive &&
      "cursor-pointer hover:brightness-[1.06] hover:shadow-[inset_0_0_0_1.5px_rgba(255,255,255,0.7)] active:brightness-95 dark:hover:brightness-125 dark:hover:shadow-[inset_0_0_0_1.5px_rgba(255,255,255,0.35)]",
    selected && "outline outline-2 -outline-offset-2 outline-accent",
  );
  if (ghost) {
    return (
      <div style={style} className={className}>
        {content}
      </div>
    );
  }
  const handlers = {
    onMouseMove: (e: React.MouseEvent) => {
      e.stopPropagation();
      onHover?.(e);
    },
    onClick: (e: React.MouseEvent) => {
      e.stopPropagation();
      if (interactive) onActivate?.();
    },
  };
  return cell.depth === 1 && interactive ? (
    <button type="button" aria-label={`${entry.name}, ${formatBytes(entry.size)}`} style={style} className={className} {...handlers}>
      {content}
    </button>
  ) : (
    <div aria-hidden style={style} className={className} {...handlers}>
      {content}
    </div>
  );
}

function TreemapTooltip({ cell, total, x, y, width, height }: { cell: Cell; total: number; x: number; y: number; width: number; height: number }) {
  const { entry } = cell;
  const left = Math.min(Math.max(8, x + 14), Math.max(8, width - 240));
  const top = y + 70 > height ? y - 64 : y + 16;
  const detail =
    entry.kind === "directory"
      ? `${formatCount(entry.fileCount)} files`
      : entry.kind === "smallFiles"
        ? "Small items grouped together"
        : entry.kind === "remainder"
          ? "Other items in this folder"
          : null;
  return (
    <div
      className="pointer-events-none absolute z-10 w-max max-w-[240px] rounded-lg border border-line bg-raised px-2.5 py-1.5 text-[12px] shadow-lg shadow-black/20 animate-fade-in"
      style={{ left, top, transition: "left 70ms ease-out, top 70ms ease-out" }}
    >
      <div className="tabular font-semibold text-fg">{formatBytes(entry.size)}</div>
      <div className="truncate text-fg-2">
        {entry.name} · {formatPercent(entry.size, total)} of this folder
      </div>
      {detail && <div className="text-fg-3">{detail}</div>}
    </div>
  );
}

function inset(r: Rect, by: number): Rect {
  return { x: r.x + by, y: r.y + by, w: Math.max(0, r.w - by * 2), h: Math.max(0, r.h - by * 2) };
}

/** Shrink `area` to `fraction` of its size, keeping its aspect ratio and top-left corner. */
function fitArea(area: Rect, fraction: number): Rect {
  if (fraction >= 0.999) return area;
  const k = Math.sqrt(Math.max(0, fraction));
  return { x: area.x, y: area.y, w: area.w * k, h: area.h * k };
}
