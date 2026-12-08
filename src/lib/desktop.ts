export interface DesktopUpdateStatusEvent {
  state: "idle" | "checking" | "available" | "up-to-date" | "downloading" | "downloaded" | "installing" | "error";
  version?: string;
  latestVersion?: string;
  releaseNotes?: string;
  releaseUrl?: string;
  percent?: number;
  message?: string;
  error?: string;
  canAutoInstall?: boolean;
}

export interface AmboDesktopApi {
  isDesktop: boolean;
  platform: string;
  getAppVersion: () => Promise<string>;
  getPathForFile: (file: File) => string | null;
  pickFolder: (title?: string) => Promise<{ cancelled: boolean; path?: string }>;
  pickMediaFile: (title?: string) => Promise<{
    cancelled: boolean;
    path?: string;
    fileName?: string;
    sizeBytes?: number;
  }>;
  revealInFolder: (targetPath: string) => Promise<boolean>;
  openDataFolder: () => Promise<boolean>;
  checkForUpdates: () => Promise<DesktopUpdateStatusEvent>;
  downloadAndInstallUpdate: () => Promise<{ ok: boolean; error?: string; openedExternal?: boolean }>;
  onUpdateState: (cb: (ev: DesktopUpdateStatusEvent) => void) => () => void;
  onDownloadCompleted: (cb: (ev: { fileName: string; savedPath: string }) => void) => () => void;
  onMenuAction: (cb: (action: string) => void) => () => void;
  quitApp: () => Promise<void>;
}

declare global {
  interface Window {
    amboDesktop?: AmboDesktopApi;
  }
}

export function getDesktopApi(): AmboDesktopApi | null {
  if (typeof window === "undefined") return null;
  return window.amboDesktop && window.amboDesktop.isDesktop ? window.amboDesktop : null;
}

export function isDesktopApp(): boolean {
  return Boolean(getDesktopApi());
}

export function countWords(text: string): number {
  const trimmed = (text || "").trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}
