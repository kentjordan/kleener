// Squarified treemap layout (Bruls, Huizing & van Wijk).

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Lay out values (any order) in `rect` with the squarified algorithm. */
export function squarify<T>(items: { value: number; data: T }[], rect: Rect): { rect: Rect; data: T }[] {
  const positive = items.filter((i) => i.value > 0).sort((a, b) => b.value - a.value);
  const total = positive.reduce((s, i) => s + i.value, 0);
  if (total <= 0 || rect.w <= 0 || rect.h <= 0) return [];
  const scale = (rect.w * rect.h) / total;
  const nodes = positive.map((i) => ({ area: i.value * scale, data: i.data }));
  const out: { rect: Rect; data: T }[] = [];
  let free = { ...rect };
  let row: typeof nodes = [];

  const worst = (r: typeof nodes, side: number) => {
    if (r.length === 0) return Infinity;
    let s = 0;
    let max = 0;
    let min = Infinity;
    for (const n of r) {
      s += n.area;
      max = Math.max(max, n.area);
      min = Math.min(min, n.area);
    }
    const side2 = side * side;
    return Math.max((side2 * max) / (s * s), (s * s) / (side2 * min));
  };

  const layoutRow = (r: typeof nodes) => {
    const s = r.reduce((acc, n) => acc + n.area, 0);
    if (free.w >= free.h) {
      // Column along the left edge.
      const width = free.h > 0 ? s / free.h : 0;
      let y = free.y;
      for (const n of r) {
        const h = width > 0 ? n.area / width : 0;
        out.push({ rect: { x: free.x, y, w: width, h }, data: n.data });
        y += h;
      }
      free = { x: free.x + width, y: free.y, w: Math.max(0, free.w - width), h: free.h };
    } else {
      // Row along the top edge.
      const height = free.w > 0 ? s / free.w : 0;
      let x = free.x;
      for (const n of r) {
        const w = height > 0 ? n.area / height : 0;
        out.push({ rect: { x, y: free.y, w, h: height }, data: n.data });
        x += w;
      }
      free = { x: free.x, y: free.y + height, w: free.w, h: Math.max(0, free.h - height) };
    }
  };

  for (const node of nodes) {
    const side = Math.min(free.w, free.h);
    if (row.length === 0 || worst([...row, node], side) <= worst(row, side)) {
      row.push(node);
    } else {
      layoutRow(row);
      row = [node];
    }
  }
  if (row.length) layoutRow(row);
  return out;
}
