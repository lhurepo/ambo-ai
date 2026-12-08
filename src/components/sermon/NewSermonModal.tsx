"use client";

import React, { useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  FileText,
  Film,
  HardDrive,
  Link2,
  Loader2,
  Upload,
  X,
} from "lucide-react";
import { useToast } from "@/components/ui/ToastProvider";
import { getDesktopApi } from "@/lib/desktop";

type UploadStage = "idle" | "picking" | "linking" | "copying" | "uploading" | "finalizing";

async function parseJsonSafe(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text().catch(() => "");
  if (!text) return {};
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Upload cancelled."));
      return;
    }
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new Error("Upload cancelled."));
      },
      { once: true }
    );
  });
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const s = Math.ceil(seconds);
  if (s < 60) return `${s}s left`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m ${rem}s left`;
}

interface NewSermonModalProps {
  open: boolean;
  onClose: () => void;
  attachToSermonId?: string | null;
  onlyKind?: "media" | "manuscript" | null;
  onCreated: (sermonId: string) => void;
}

export function NewSermonModal({
  open,
  onClose,
  attachToSermonId = null,
  onlyKind = null,
  onCreated,
}: NewSermonModalProps) {
  const { success, error: toastError } = useToast();
  const manuscriptInputRef = useRef<HTMLInputElement>(null);
  const mediaInputRef = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState("");
  const [seriesName, setSeriesName] = useState("");
  const [tagsInput, setTagsInput] = useState("");
  const [youtubeUrl, setYoutubeUrl] = useState("");
  const [uploadingKind, setUploadingKind] = useState<
    "media" | "manuscript" | "youtube" | "sample" | null
  >(null);
  const [uploadStage, setUploadStage] = useState<UploadStage>("idle");
  const [activeFileMeta, setActiveFileMeta] = useState<{ name: string; sizeBytes?: number } | null>(
    null
  );
  const [retryNotice, setRetryNotice] = useState<string | null>(null);
  const [linkInPlace, setLinkInPlace] = useState(true);
  const [dragActive, setDragActive] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{
    fileName: string;
    loadedBytes: number;
    totalBytes: number;
    mbps: number;
    etaSec: number;
    chunkIndex: number;
    totalChunks: number;
  } | null>(null);
  const activeUploadRef = useRef<{ abort: AbortController; uploadId: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const isBusy = uploadingKind !== null || uploadStage !== "idle";

  const submitLocalPathImport = async (
    localFilePath: string,
    kind: "media" | "manuscript",
    meta?: { fileName?: string; sizeBytes?: number }
  ) => {
    const useLink = kind === "media" && linkInPlace;
    setUploadStage(useLink ? "linking" : "copying");
    setActiveFileMeta({
      name: meta?.fileName || localFilePath.split(/[\\/]/).pop() || "Selected file",
      sizeBytes: meta?.sizeBytes,
    });
    const res = await fetch("/api/sermons", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        localFilePath,
        kind,
        importMode: useLink ? "link" : "copy",
        sermonId: attachToSermonId || undefined,
        title: title.trim() || undefined,
        seriesName: seriesName.trim() || undefined,
        tags: tagsInput.trim() || undefined,
      }),
    });
    const data = await parseJsonSafe(res);
    if (!res.ok) throw new Error(String(data.error || "Import failed."));
    setUploadStage("finalizing");
    success(
      data.storageMode === "linked"
        ? "Video linked from drive — processing started."
        : "Sermon imported — processing started."
    );
    onCreated(String(data.sermonId));
    onClose();
  };

  const uploadMediaInChunks = async (file: File) => {
    const abort = new AbortController();
    activeUploadRef.current = { abort, uploadId: null };
    setActiveFileMeta({ name: file.name, sizeBytes: file.size });
    setUploadStage("uploading");
    setRetryNotice(null);

    const initRes = await fetch("/api/sermons/upload-chunk", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-upload-action": "init",
      },
      signal: abort.signal,
      body: JSON.stringify({
        fileName: file.name,
        totalSize: file.size,
        mimeType: file.type,
        kind: "media",
        sermonId: attachToSermonId || undefined,
        title: title.trim() || undefined,
        seriesName: seriesName.trim() || undefined,
        tags: tagsInput.trim() || undefined,
      }),
    });
    const initData = await parseJsonSafe(initRes);
    if (!initRes.ok) throw new Error(String(initData.error || "Could not start upload."));

    const uploadId = String(initData.uploadId || "");
    const chunkSize = Number(initData.chunkSize || 16 * 1024 * 1024);
    const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));
    activeUploadRef.current.uploadId = uploadId;

    const startTime = Date.now();
    let offset = 0;
    let chunkIndex = 0;
    setUploadProgress({
      fileName: file.name,
      loadedBytes: 0,
      totalBytes: file.size,
      mbps: 0,
      etaSec: 0,
      chunkIndex: 0,
      totalChunks,
    });

    while (offset < file.size) {
      if (abort.signal.aborted) {
        throw new Error("Upload cancelled.");
      }
      const end = Math.min(file.size, offset + chunkSize);
      const slice = file.slice(offset, end);
      chunkIndex += 1;

      const maxAttempts = 4;
      let chunkDone = false;
      let lastChunkErr = "Chunk upload failed.";

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (abort.signal.aborted) {
          throw new Error("Upload cancelled.");
        }
        const chunkAbort = new AbortController();
        const onUserAbort = () => chunkAbort.abort();
        abort.signal.addEventListener("abort", onUserAbort, { once: true });
        const timeoutId = setTimeout(() => chunkAbort.abort(), 60_000);

        try {
          const chunkRes = await fetch("/api/sermons/upload-chunk", {
            method: "POST",
            headers: {
              "Content-Type": "application/octet-stream",
              "x-upload-action": "chunk",
              "x-upload-id": uploadId,
              "x-chunk-offset": String(offset),
            },
            signal: chunkAbort.signal,
            body: slice,
          });
          const chunkData = await parseJsonSafe(chunkRes);
          if (chunkRes.ok) {
            chunkDone = true;
            setRetryNotice(null);
            break;
          }
          lastChunkErr = String(chunkData.error || `Upload error (${chunkRes.status})`);
          // Do not retry deterministic 4xx client errors (400, 401, 403, 409, 413)
          if (chunkRes.status >= 400 && chunkRes.status < 500) {
            throw new Error(lastChunkErr);
          }
        } catch (err) {
          if (abort.signal.aborted) {
            throw new Error("Upload cancelled.");
          }
          const msg = err instanceof Error ? err.message : String(err);
          if (
            msg.includes("Out-of-order") ||
            msg.includes("Invalid") ||
            msg.includes("Forbidden") ||
            msg.includes("exceeds")
          ) {
            throw new Error(msg);
          }
          lastChunkErr =
            chunkAbort.signal.aborted
              ? "Chunk transfer timed out."
              : msg || "Connection interrupted.";
        } finally {
          clearTimeout(timeoutId);
          abort.signal.removeEventListener("abort", onUserAbort);
        }

        if (attempt < maxAttempts) {
          const backoffMs = 1000 * 2 ** (attempt - 1);
          setRetryNotice(
            `Chunk ${chunkIndex}/${totalChunks} interrupted — retrying (${attempt}/${maxAttempts - 1})...`
          );
          await sleepMs(backoffMs, abort.signal);
        }
      }

      if (!chunkDone) {
        throw new Error(`${lastChunkErr} Please check disk/connection and try again.`);
      }

      offset = end;
      const elapsedSec = Math.max(0.1, (Date.now() - startTime) / 1000);
      const bytesPerSec = offset / elapsedSec;
      const mbps = bytesPerSec / (1024 * 1024);
      const remaining = Math.max(0, file.size - offset);
      const etaSec = bytesPerSec > 0 ? remaining / bytesPerSec : 0;

      setUploadProgress({
        fileName: file.name,
        loadedBytes: offset,
        totalBytes: file.size,
        mbps,
        etaSec,
        chunkIndex,
        totalChunks,
      });
    }

    setUploadStage("finalizing");
    setRetryNotice(null);
    const completeRes = await fetch("/api/sermons/upload-chunk", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-upload-action": "complete",
      },
      signal: abort.signal,
      body: JSON.stringify({ uploadId }),
    });
    const completeData = await parseJsonSafe(completeRes);
    if (!completeRes.ok) throw new Error(String(completeData.error || "Could not finalize upload."));

    success("Video uploaded — processing started.");
    onCreated(String(completeData.sermonId));
    onClose();
  };

  const handleCancelUpload = async () => {
    const cur = activeUploadRef.current;
    if (!cur) return;
    cur.abort.abort();
    if (cur.uploadId) {
      await fetch(`/api/sermons/upload-chunk?uploadId=${encodeURIComponent(cur.uploadId)}`, {
        method: "DELETE",
      }).catch(() => {});
    }
    activeUploadRef.current = null;
    setUploadProgress(null);
    setActiveFileMeta(null);
    setRetryNotice(null);
    setUploadStage("idle");
    setUploadingKind(null);
  };

  const handleRequestClose = () => {
    if (activeUploadRef.current) {
      void handleCancelUpload();
      return;
    }
    if (isBusy) return;
    onClose();
  };

  const handleSelectFromDrive = async () => {
    setError(null);
    try {
      setUploadStage("picking");
      const desktop = getDesktopApi();
      if (desktop?.pickMediaFile) {
        const picked = await desktop.pickMediaFile("Choose Video or Audio File");
        if (picked.cancelled || !picked.path) return;
        setUploadingKind("media");
        await submitLocalPathImport(picked.path, "media", {
          fileName: picked.fileName,
          sizeBytes: picked.sizeBytes,
        });
        return;
      }

      const res = await fetch("/api/system/folders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "pick_media" }),
      });
      const data = await parseJsonSafe(res);
      if (data.unsupported) {
        setUploadStage("idle");
        mediaInputRef.current?.click();
        return;
      }
      if (!res.ok) throw new Error(String(data.error || "Could not open file picker."));
      if (data.cancelled || !data.path) return;

      setUploadingKind("media");
      await submitLocalPathImport(String(data.path), "media", {
        fileName: typeof data.fileName === "string" ? data.fileName : undefined,
        sizeBytes: typeof data.sizeBytes === "number" ? data.sizeBytes : undefined,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      toastError(msg);
    } finally {
      setUploadStage("idle");
      setActiveFileMeta(null);
      setUploadingKind(null);
    }
  };

  const handleUpload = async (file: File, kind: "media" | "manuscript") => {
    setError(null);
    setUploadingKind(kind);
    try {
      const localPath = getDesktopApi()?.getPathForFile(file);
      if (localPath) {
        await submitLocalPathImport(localPath, kind, {
          fileName: file.name,
          sizeBytes: file.size,
        });
        return;
      }

      if (kind === "media") {
        await uploadMediaInChunks(file);
        return;
      }

      setUploadStage("uploading");
      setActiveFileMeta({ name: file.name, sizeBytes: file.size });
      const fd = new FormData();
      fd.append("file", file);
      fd.append("kind", kind);
      if (attachToSermonId) fd.append("sermonId", attachToSermonId);
      if (title.trim()) fd.append("title", title.trim());
      if (seriesName.trim()) fd.append("seriesName", seriesName.trim());
      if (tagsInput.trim()) fd.append("tags", tagsInput.trim());

      const res = await fetch("/api/sermons", { method: "POST", body: fd });
      const data = await parseJsonSafe(res);
      if (!res.ok) throw new Error(String(data.error || "Upload failed."));
      setUploadStage("finalizing");
      success("Sermon uploaded — processing started.");
      onCreated(String(data.sermonId));
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg !== "Upload cancelled.") {
        setError(msg);
        toastError(msg);
      }
    } finally {
      activeUploadRef.current = null;
      setUploadProgress(null);
      setActiveFileMeta(null);
      setRetryNotice(null);
      setUploadStage("idle");
      setUploadingKind(null);
    }
  };

  const handleYoutubeImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!youtubeUrl.trim()) return;
    setError(null);
    setUploadingKind("youtube");
    setUploadStage("finalizing");
    try {
      const res = await fetch("/api/sermons/youtube", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          youtubeUrl: youtubeUrl.trim(),
          title: title.trim() || undefined,
          seriesName: seriesName.trim() || undefined,
          tags: tagsInput.trim() || undefined,
          sermonId: attachToSermonId || undefined,
        }),
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) throw new Error(String(data.error || "YouTube import failed."));
      success("YouTube import started — transcribing audio shortly.");
      setYoutubeUrl("");
      onCreated(String(data.sermonId));
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      toastError(msg);
    } finally {
      setUploadStage("idle");
      setUploadingKind(null);
    }
  };

  const handleSample = async () => {
    setError(null);
    setUploadingKind("sample");
    setUploadStage("finalizing");
    try {
      const res = await fetch("/api/sermons/sample", { method: "POST" });
      const data = await parseJsonSafe(res);
      if (!res.ok) throw new Error(String(data.error || "Failed to create sample sermon."));
      success("Sample sermon created.");
      onCreated(String(data.sermonId));
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      toastError(msg);
    } finally {
      setUploadStage("idle");
      setUploadingKind(null);
    }
  };

  const modalTitle = attachToSermonId
    ? onlyKind === "media"
      ? "Attach audio, video, or YouTube link"
      : "Attach manuscript"
    : "Add a sermon";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="new-sermon-modal-title"
      onClick={() => {
        if (!isBusy) onClose();
      }}
    >
      <div
        className="w-full max-w-[620px] rounded-2xl border border-[#E5EAEF] bg-white p-6 shadow-md"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-5 flex items-center justify-between gap-4">
          <h2 id="new-sermon-modal-title" className="text-lg font-semibold text-[#0D1F28]">
            {modalTitle}
          </h2>
          <button
            type="button"
            disabled={isBusy && !activeUploadRef.current}
            onClick={handleRequestClose}
            aria-label={activeUploadRef.current ? "Cancel upload and close" : "Close modal"}
            className="rounded-lg p-1.5 text-[#4E6470] transition hover:bg-[#F3F5F7] hover:text-[#0D1F28] disabled:opacity-40"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {!attachToSermonId && (
          <div className="mb-4 space-y-2.5">
            <div>
              <label htmlFor="sermon-title-input" className="mb-1 block text-xs font-medium text-[#4E6470]">
                Title (optional)
              </label>
              <input
                id="sermon-title-input"
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Defaults to YouTube or file title"
                className="w-full rounded-xl border border-transparent bg-[#F3F5F7] px-3.5 py-2 text-sm text-[#0D1F28] placeholder-[#70848F] focus:border-[#D5E1E6] focus:bg-white focus:outline-none"
              />
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div>
                <label htmlFor="sermon-series-input" className="mb-1 block text-xs font-medium text-[#4E6470]">
                  Sermon Series (optional)
                </label>
                <input
                  id="sermon-series-input"
                  type="text"
                  value={seriesName}
                  onChange={(e) => setSeriesName(e.target.value)}
                  placeholder="e.g. Gospel of John"
                  className="w-full rounded-xl border border-transparent bg-[#F3F5F7] px-3 py-1.5 text-xs text-[#0D1F28] placeholder-[#70848F] focus:border-[#D5E1E6] focus:bg-white focus:outline-none"
                />
              </div>
              <div>
                <label htmlFor="sermon-tags-input" className="mb-1 block text-xs font-medium text-[#4E6470]">
                  Tags (comma-separated)
                </label>
                <input
                  id="sermon-tags-input"
                  type="text"
                  value={tagsInput}
                  onChange={(e) => setTagsInput(e.target.value)}
                  placeholder="e.g. Grace, Romans 8, Prayer"
                  className="w-full rounded-xl border border-transparent bg-[#F3F5F7] px-3 py-1.5 text-xs text-[#0D1F28] placeholder-[#70848F] focus:border-[#D5E1E6] focus:bg-white focus:outline-none"
                />
              </div>
            </div>
          </div>
        )}

        {(!onlyKind || onlyKind === "media") && (
          <form
            onSubmit={handleYoutubeImport}
            className="mb-4 rounded-2xl border border-[#E5EAEF] bg-[#FAFBFD] p-4"
          >
            <label htmlFor="youtube-url-input" className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-[#0D1F28]">
              <Link2 className="h-3.5 w-3.5 text-[#1D3519]" aria-hidden="true" />
              Import from YouTube link
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                id="youtube-url-input"
                type="url"
                value={youtubeUrl}
                onChange={(e) => setYoutubeUrl(e.target.value)}
                placeholder="https://www.youtube.com/watch?v=..."
                className="flex-1 rounded-xl border border-[#E5EAEF] bg-white px-3.5 py-2 text-xs text-[#0D1F28] placeholder-[#70848F] focus:border-[#002A3C] focus:outline-none"
              />
              <button
                type="submit"
                disabled={uploadingKind !== null || !youtubeUrl.trim()}
                className="inline-flex items-center justify-center gap-1.5 rounded-full bg-[#002A3C] px-4 py-2 text-xs font-medium text-white transition hover:bg-[#0B435B] disabled:opacity-55"
              >
                {uploadingKind === "youtube" && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                )}
                Import YouTube
              </button>
            </div>
          </form>
        )}

        <div
          className={`grid gap-4 rounded-2xl border border-dashed border-[#D5E1E6] bg-[#FAFBFD] p-5 ${
            onlyKind ? "grid-cols-1" : "grid-cols-1 sm:grid-cols-2"
          }`}
        >
          {(!onlyKind || onlyKind === "manuscript") && (
            <div className="flex flex-col items-center rounded-xl border border-[#EDF1F4] bg-white p-5 text-center">
              <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-[#EBF4F7] text-[#002A3C]">
                <FileText className="h-5 w-5" aria-hidden="true" />
              </div>
              <p className="text-sm font-semibold text-[#0D1F28]">Text file</p>
              <p className="mt-1 text-xs text-[#4E6470]">TXT, PDF, DOCX, PPTX</p>
              <input
                ref={manuscriptInputRef}
                type="file"
                accept=".txt,.md,.pdf,.docx,.doc,.pptx"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleUpload(file, "manuscript");
                }}
              />
              <button
                type="button"
                disabled={uploadingKind !== null}
                onClick={() => manuscriptInputRef.current?.click()}
                className="mt-4 inline-flex items-center gap-1.5 rounded-full border border-[#D5E1E6] bg-white px-4 py-1.5 text-xs font-medium text-[#0D1F28] transition hover:bg-[#F3F5F7] disabled:opacity-60"
              >
                {uploadingKind === "manuscript" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                Upload manuscript
              </button>
            </div>
          )}

          {(!onlyKind || onlyKind === "media") && (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragActive(false);
                const file = e.dataTransfer.files?.[0];
                if (file && uploadingKind === null) {
                  void handleUpload(file, "media");
                }
              }}
              className={`flex flex-col items-center rounded-xl border p-5 text-center transition ${
                dragActive
                  ? "border-[#002A3C] bg-[#EBF4F7]/50"
                  : "border-[#EDF1F4] bg-white"
              }`}
            >
              <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-[#EBF4F7] text-[#002A3C]">
                <Film className="h-5 w-5" aria-hidden="true" />
              </div>
              <p className="text-sm font-semibold text-[#0D1F28]">Audio or video</p>
              <p className="mt-1 text-xs text-[#4E6470]">
                MP4, MOV, MKV, MXF, MP3, WAV · Unlimited size
              </p>

              <label className="mt-3 flex cursor-pointer items-center gap-1.5 text-[11px] text-[#4E6470]">
                <input
                  type="checkbox"
                  checked={linkInPlace}
                  onChange={(e) => setLinkInPlace(e.target.checked)}
                  className="h-3.5 w-3.5 rounded accent-[#1D3519]"
                />
                <span>Link in place (no copy — ideal for external drives)</span>
              </label>

              <input
                ref={mediaInputRef}
                type="file"
                accept="audio/*,video/*,.mp4,.mov,.m4v,.mkv,.webm,.avi,.mxf,.mts,.m2ts,.mp3,.wav,.m4a,.aac,.flac,.ogg"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) void handleUpload(file, "media");
                }}
              />

              <div className="mt-3.5 flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  disabled={uploadingKind !== null}
                  onClick={() => void handleSelectFromDrive()}
                  className="inline-flex items-center gap-1.5 rounded-full bg-[#002A3C] px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-[#0B435B] disabled:opacity-60"
                >
                  {uploadingKind === "media" && !uploadProgress ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <HardDrive className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  Select from Mac / Drive
                </button>
                <button
                  type="button"
                  disabled={uploadingKind !== null}
                  onClick={() => mediaInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[#D5E1E6] bg-white px-3.5 py-1.5 text-xs font-medium text-[#0D1F28] transition hover:bg-[#F3F5F7] disabled:opacity-60"
                >
                  {uploadingKind === "media" && uploadProgress ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  Upload file
                </button>
              </div>
              <p className="mt-2 text-[10px] text-[#70848F]">
                Or drag &amp; drop a 20+ GB file here
              </p>
            </div>
          )}
        </div>

        {uploadStage !== "idle" && (
          <div className="mt-3 rounded-xl border border-[#D5E1E6] bg-[#FAFBFD] p-3.5">
            <div className="flex items-center justify-between gap-2 text-xs">
              <div className="flex min-w-0 items-center gap-2">
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[#002A3C]" aria-hidden="true" />
                <span className="truncate font-semibold text-[#0D1F28]">
                  {uploadStage === "picking"
                    ? "Waiting for file selection..."
                    : uploadStage === "linking"
                      ? `Linking ${activeFileMeta?.name || "media"} from drive...`
                      : uploadStage === "copying"
                        ? `Copying ${activeFileMeta?.name || "media"} to Ambo AI...`
                        : uploadStage === "finalizing"
                          ? "Launching processing pipeline..."
                          : `Uploading ${uploadProgress?.fileName || activeFileMeta?.name || "file"}`}
                </span>
                {activeFileMeta?.sizeBytes ? (
                  <span className="shrink-0 rounded-full bg-[#EBF4F7] px-2 py-0.5 font-mono text-[10px] font-medium text-[#002A3C]">
                    {formatFileSize(activeFileMeta.sizeBytes)}
                  </span>
                ) : null}
              </div>

              <div className="flex shrink-0 items-center gap-2">
                {uploadProgress && (
                  <span className="font-mono text-[11px] font-semibold text-[#0D1F28]">
                    {Math.round(
                      (uploadProgress.loadedBytes / Math.max(1, uploadProgress.totalBytes)) * 100
                    )}
                    %
                  </span>
                )}
                {activeUploadRef.current && (
                  <button
                    type="button"
                    onClick={() => void handleCancelUpload()}
                    className="rounded-full border border-rose-200 bg-white px-2.5 py-0.5 text-[11px] font-medium text-rose-700 hover:bg-rose-50"
                  >
                    Cancel
                  </button>
                )}
              </div>
            </div>

            <div className="mt-2.5 flex items-center gap-2 text-[10px] font-medium text-[#4E6470]">
              {(
                [
                  { id: "select", label: "1. Select", done: uploadStage !== "picking" },
                  {
                    id: "transfer",
                    label: "2. Transfer",
                    done: uploadStage === "finalizing",
                    active: ["linking", "copying", "uploading"].includes(uploadStage),
                  },
                  {
                    id: "launch",
                    label: "3. Launch Studio",
                    done: false,
                    active: uploadStage === "finalizing",
                  },
                ] as const
              ).map((step) => (
                <span
                  key={step.id}
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 ${
                    step.done
                      ? "bg-emerald-50 text-emerald-700"
                      : "active" in step && step.active
                        ? "bg-[#EBF4F7] text-[#002A3C]"
                        : "bg-white text-[#70848F]"
                  }`}
                >
                  {step.done && <Check className="h-2.5 w-2.5" aria-hidden="true" />}
                  {step.label}
                </span>
              ))}
            </div>

            <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-[#E5EAEF]">
              {uploadProgress ? (
                <div
                  className="h-full rounded-full bg-[#1D3519] transition-all duration-200"
                  style={{
                    width: `${Math.min(
                      100,
                      Math.round((uploadProgress.loadedBytes / Math.max(1, uploadProgress.totalBytes)) * 100)
                    )}%`,
                  }}
                />
              ) : (
                <div
                  className="h-full animate-pulse rounded-full bg-[#002A3C] transition-all duration-300"
                  style={{
                    width:
                      uploadStage === "finalizing"
                        ? "92%"
                        : uploadStage === "linking" || uploadStage === "copying"
                          ? "65%"
                          : "30%",
                  }}
                />
              )}
            </div>

            {uploadProgress && (
              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-[#4E6470]">
                <span>
                  {formatFileSize(uploadProgress.loadedBytes)} /{" "}
                  {formatFileSize(uploadProgress.totalBytes)} · Chunk {uploadProgress.chunkIndex}/
                  {uploadProgress.totalChunks}
                </span>
                <span>
                  {uploadProgress.mbps > 0 ? `${uploadProgress.mbps.toFixed(1)} MB/s` : ""}
                  {uploadProgress.etaSec > 0 ? ` · ${formatEta(uploadProgress.etaSec)}` : ""}
                </span>
              </div>
            )}

            {retryNotice && (
              <p className="mt-2 rounded-lg bg-amber-50 px-2.5 py-1 text-[11px] font-medium text-amber-800">
                {retryNotice}
              </p>
            )}
          </div>
        )}

        {error && (
          <div
            className="mt-3 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs font-medium text-rose-700"
            role="alert"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        {!attachToSermonId && (
          <div className="mt-4 flex items-center justify-end">
            <button
              type="button"
              disabled={uploadingKind !== null}
              onClick={handleSample}
              className="text-xs font-medium text-[#4E6470] transition hover:text-[#002A3C] disabled:opacity-60"
            >
              {uploadingKind === "sample" ? "Creating sample sermon..." : "Try a sample sermon"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
