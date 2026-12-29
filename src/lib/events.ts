// Broadcast of paths that were removed by a cleanup, so every view can drop
// them (and anything inside them) without rescanning.

type Listener = (paths: string[]) => void;

const listeners = new Set<Listener>();

export function onRemoved(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitRemoved(paths: string[]) {
  if (paths.length === 0) return;
  for (const listener of listeners) listener(paths);
}
