import { contextBridge, ipcRenderer, webUtils } from "electron";

export interface DesktopUpdateStatusEvent {
  state:
    | "idle"
    | "checking"
    | "available"
    | "up-to-date"
    | "downloading"
    | "downloaded"
    | "installing"
    | "error";
  version?: string;
  latestVersion?: string;
  releaseNotes?: string;
  releaseUrl?: string;
  percent?: number;
  message?: string;
  error?: string;
  canAutoInstall?: boolean;
}

contextBridge.exposeInMainWorld("amboDesktop", {
  isDesktop: true,
  platform: process.platform,
  getAppVersion: (): Promise<string> => ipcRenderer.invoke("ambo:get-version"),
  getPathForFile: (file: File): string | null => {
    try {
      const p = webUtils.getPathForFile(file);
      return p || null;
    } catch {
      return null;
    }
  },
  pickFolder: (title?: string): Promise<{ cancelled: boolean; path?: string }> =>
    ipcRenderer.invoke("ambo:pick-folder", title),
  pickMediaFile: (
    title?: string
  ): Promise<{ cancelled: boolean; path?: string; fileName?: string; sizeBytes?: number }> =>
    ipcRenderer.invoke("ambo:pick-media-file", title),
  revealInFolder: (targetPath: string): Promise<boolean> =>
    ipcRenderer.invoke("ambo:reveal-in-folder", targetPath),
  openDataFolder: (): Promise<boolean> => ipcRenderer.invoke("ambo:open-data-folder"),
  checkForUpdates: (): Promise<DesktopUpdateStatusEvent> =>
    ipcRenderer.invoke("ambo:check-for-updates"),
  downloadAndInstallUpdate: (): Promise<{ ok: boolean; error?: string; openedExternal?: boolean }> =>
    ipcRenderer.invoke("ambo:download-and-install-update"),
  onUpdateState: (cb: (ev: DesktopUpdateStatusEvent) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: DesktopUpdateStatusEvent) => {
      cb(payload);
    };
    ipcRenderer.on("ambo:update-state", listener);
    return () => ipcRenderer.removeListener("ambo:update-state", listener);
  },
  onDownloadCompleted: (
    cb: (ev: { fileName: string; savedPath: string }) => void
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: { fileName: string; savedPath: string }
    ) => {
      cb(payload);
    };
    ipcRenderer.on("ambo:download-completed", listener);
    return () => ipcRenderer.removeListener("ambo:download-completed", listener);
  },
  onMenuAction: (cb: (action: string) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, action: string) => {
      cb(action);
    };
    ipcRenderer.on("ambo:menu-action", listener);
    return () => ipcRenderer.removeListener("ambo:menu-action", listener);
  },
  quitApp: (): Promise<void> => ipcRenderer.invoke("ambo:quit-app"),
});
