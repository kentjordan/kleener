import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { FolderPlus, House, X } from "lucide-react";
import { api, toAppError } from "../lib/api";
import { getHome, tilde } from "../lib/paths";
import { toast } from "../stores/toasts";
import { Button } from "./ui/controls";

interface LocationPickerProps {
  /** Folders to scan; empty means the home folder. */
  roots: string[];
  onChange: (roots: string[]) => void;
  disabled?: boolean;
}

export function LocationPicker({ roots, onChange, disabled }: LocationPickerProps) {
  const add = async () => {
    const picked = await openDialog({ directory: true, multiple: true, title: "Choose folders to scan", defaultPath: getHome() });
    const list = picked == null ? [] : Array.isArray(picked) ? picked : [picked];
    const next = [...roots];
    for (const path of list) {
      try {
        const resolved = await api.resolveFolder(path);
        if (!next.includes(resolved)) next.push(resolved);
      } catch (e) {
        toast.error("Can’t scan that folder", toAppError(e).message);
      }
    }
    if (next.length !== roots.length) onChange(next);
  };

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      {roots.length === 0 ? (
        <Chip icon={<House size={12} />} label="Home folder" />
      ) : (
        roots.map((root) => <Chip key={root} label={tilde(root)} title={root} onRemove={disabled ? undefined : () => onChange(roots.filter((r) => r !== root))} />)
      )}
      <Button size="sm" variant="ghost" icon={FolderPlus} onClick={add} disabled={disabled}>
        Add Folder…
      </Button>
    </div>
  );
}

function Chip({ label, title, icon, onRemove }: { label: string; title?: string; icon?: React.ReactNode; onRemove?: () => void }) {
  return (
    <span title={title} className="inline-flex h-6 max-w-[260px] items-center gap-1 rounded-md border border-line bg-card pl-2 pr-1 text-[12px] dark:bg-raised">
      {icon}
      <span className="truncate">{label}</span>
      {onRemove ? (
        <button type="button" aria-label={`Remove ${label}`} onClick={onRemove} className="inline-flex size-4 items-center justify-center rounded text-fg-3 hover:bg-hover hover:text-fg">
          <X size={11} />
        </button>
      ) : (
        <span className="w-1" />
      )}
    </span>
  );
}
