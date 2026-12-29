import { CircleExclamationPoint } from "lucide-react";
import { useEffect } from "react";
import { AppShell } from "./components/AppShell";
import { EmptyState, Spinner } from "./components/ui/feedback";
import { Analyzer } from "./pages/Analyzer";
import { Applications } from "./pages/Applications";
import { Duplicates } from "./pages/Duplicates";
import { Junk } from "./pages/Junk";
import { LargeFiles } from "./pages/LargeFiles";
import { Overview } from "./pages/Overview";
import { SettingsPage } from "./pages/Settings";
import { SmartCleanup } from "./pages/SmartCleanup";
import { TrashPage } from "./pages/Trash";
import { useApp, type Section } from "./stores/app";

const PAGES: Record<Section, React.ComponentType> = {
  overview: Overview,
  smart: SmartCleanup,
  analyzer: Analyzer,
  large: LargeFiles,
  duplicates: Duplicates,
  junk: Junk,
  apps: Applications,
  trash: TrashPage,
  settings: SettingsPage,
};

export default function App() {
  const { ready, initError, section, init } = useApp();

  useEffect(() => {
    void init();
  }, [init]);

  if (initError) {
    return (
      <div data-tauri-drag-region className="flex h-full items-center justify-center bg-bg">
        <EmptyState icon={CircleExclamationPoint} title="Kleener couldn’t start" description={initError} />
      </div>
    );
  }
  if (!ready) {
    return (
      <div data-tauri-drag-region className="flex h-full items-center justify-center bg-bg text-fg-3">
        <Spinner size={20} />
      </div>
    );
  }
  const Page = PAGES[section];
  return (
    <AppShell>
      <Page />
    </AppShell>
  );
}
