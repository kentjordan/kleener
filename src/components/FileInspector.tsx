import { Cloud, ExternalLink, Eye, FolderSearch, Lock, TriangleExclamationPoint, X } from "lucide-react";
import { useEffect, useState } from "react";
import { api, toAppError } from "../lib/api";
import { formatBytes, formatCount, formatDateTime } from "../lib/format";
import { kindLabel } from "../lib/meta";
import type { FileInfo } from "../lib/types";
import { toast } from "../stores/toasts";
import { FileGlyph } from "./common";
import { Button, IconButton } from "./ui/controls";
import { Spinner } from "./ui/feedback";

/** Side panel with details about one file or folder. */
export function FileInspector({ path, onClose }: { path: string; onClose: () => void }) {
  const [info, setInfo] = useState<FileInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setInfo(null);
    setError(null);
    api.fileInfo(path).then(
      (i) => alive && setInfo(i),
      (e) => alive && setError(toAppError(e).message),
    );
    return () => {
      alive = false;
    };
  }, [path]);

  const act = (fn: () => Promise<void>, failure: string) => fn().catch((e) => toast.error(failure, toAppError(e).message));

  return (
    <aside className="flex w-[300px] shrink-0 flex-col border-l border-line bg-card animate-slide-in" aria-label="Details">
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-line pl-4 pr-2">
        <span className="text-[12px] font-semibold text-fg-2">Details</span>
        <IconButton icon={X} label="Close details" onClick={onClose} />
      </div>
      <div className="scroll-area flex-1 p-4">
        {error ? (
          <div className="text-[12.5px] text-danger">{error}</div>
        ) : !info ? (
          <div className="flex justify-center py-8 text-fg-3">
            <Spinner />
          </div>
        ) : (
          <>
            <div className="flex flex-col items-center text-center">
              <div className="flex size-14 items-center justify-center rounded-2xl bg-bg">
                <FileGlyph kind={info.kind} isDir={info.isDir && !info.isPackage} size={28} />
              </div>
              <div className="selectable mt-2.5 break-all text-[13.5px] font-semibold">{info.name}</div>
              <div className="text-[12px] text-fg-2">
                {kindLabel(info.kind, info.isDir)} · {formatBytes(info.size)}
              </div>
            </div>
            <div className="mt-4 flex justify-center gap-1.5">
              {!info.isDir && (
                <Button size="sm" icon={Eye} onClick={() => act(() => api.quickLook(info.path), "Quick Look failed")}>
                  Quick Look
                </Button>
              )}
              <Button size="sm" icon={FolderSearch} onClick={() => act(() => api.revealInFinder([info.path]), "Couldn’t show in Finder")}>
                Show
              </Button>
              <Button size="sm" icon={ExternalLink} onClick={() => act(() => api.openPath(info.path), "Couldn’t open it")}>
                Open
              </Button>
            </div>
            <dl className="mt-5 space-y-2.5 text-[12px]">
              <Field label="Where">
                <span className="selectable break-all">{info.path}</span>
              </Field>
              <Field label="Size on disk">{formatBytes(info.size)}</Field>
              {info.logicalSize !== info.size && <Field label="File size">{formatBytes(info.logicalSize)}</Field>}
              {info.isDir && <Field label="Contains">{formatCount(info.fileCount)} files</Field>}
              <Field label="Created">{formatDateTime(info.created)}</Field>
              <Field label="Modified">{formatDateTime(info.modified)}</Field>
              {info.added && <Field label="Added">{formatDateTime(info.added)}</Field>}
              <Field label="Owner">{info.ownedByYou ? "You" : "Another user or the system"}</Field>
            </dl>
            <div className="mt-4 space-y-2 text-[12px]">
              {info.cloud && (
                <Note icon={<Cloud size={13} />}>Stored in iCloud. Removing it here removes it from iCloud and your other devices too.</Note>
              )}
              {info.locked && <Note icon={<Lock size={13} />}>This item is locked in Finder.</Note>}
              {info.protectedReason && <Note icon={<Lock size={13} />}>{info.protectedReason}</Note>}
              {info.warnings.map((w) => (
                <Note key={w} icon={<TriangleExclamationPoint size={13} className="text-warning" />}>
                  {w}
                </Note>
              ))}
            </div>
          </>
        )}
      </div>
    </aside>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[84px_1fr] gap-2">
      <dt className="text-fg-3">{label}</dt>
      <dd className="min-w-0 text-fg">{children}</dd>
    </div>
  );
}

function Note({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex gap-2 rounded-lg bg-bg px-2.5 py-2 text-fg-2">
      <span className="mt-px shrink-0">{icon}</span>
      <span>{children}</span>
    </div>
  );
}
