// Path display helpers. Paths are always shown in full somewhere before
// anything is removed; these only shorten them for dense lists.

let home = "";

export function setHome(path: string) {
  home = path.replace(/\/+$/, "");
}

export function getHome(): string {
  return home;
}

/** `/Users/alex/Documents/x` → `~/Documents/x`. */
export function tilde(path: string): string {
  if (!home) return path;
  if (path === home) return "~";
  if (path.startsWith(`${home}/`)) return `~${path.slice(home.length)}`;
  return path;
}

export function basename(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const i = trimmed.lastIndexOf("/");
  return i >= 0 ? trimmed.slice(i + 1) || "/" : trimmed;
}

export function dirname(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const i = trimmed.lastIndexOf("/");
  if (i <= 0) return "/";
  return trimmed.slice(0, i);
}

/** Whether `path` is `parent` or inside it. */
export function isWithin(path: string, parent: string): boolean {
  return path === parent || path.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
}

/** Matcher for a set of removed paths: true for the paths and anything inside them. */
export function removalMatcher(removed: Iterable<string>): (path: string) => boolean {
  const set = new Set(removed);
  if (set.size === 0) return () => false;
  return (path: string) => {
    if (set.has(path)) return true;
    let i = path.lastIndexOf("/");
    while (i > 0) {
      if (set.has(path.slice(0, i))) return true;
      i = path.lastIndexOf("/", i - 1);
    }
    return false;
  };
}

/** Folder components for breadcrumbs, from `root` down to `path`. */
export function breadcrumbs(root: string, path: string): { name: string; path: string }[] {
  const crumbs = [{ name: root === "/" ? "Macintosh HD" : basename(root) || root, path: root }];
  if (path === root || !isWithin(path, root)) return crumbs;
  const rest = path.slice(root === "/" ? 1 : root.length + 1).split("/");
  let current = root === "/" ? "" : root;
  for (const part of rest) {
    current = `${current}/${part}`;
    crumbs.push({ name: part, path: current });
  }
  return crumbs;
}
