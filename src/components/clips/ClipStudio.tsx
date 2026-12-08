"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Crosshair,
  Download,
  Edit3,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  Merge,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Scissors,
  Smile,
  Sparkles,
  Target,
  Trash2,
  Type,
  Users,
  Volume2,
  X,
  Zap,
} from "lucide-react";
import {
  DEFAULT_CAPTION_SETTINGS,
  FONT_OPTIONS,
  OVERLAY_COLOR_THEMES,
  type AspectRatio,
  type AudioSignalsData,
  type CaptionBgStyle,
  type CaptionPosition,
  type CaptionSettings,
  type CaptionSize,
  type ClipFocusPoint,
  type ClipMetadata,
  type ClipTrackData,
  type ClipTrackingMode,
  type ClipZoomLevel,
  type FaceTrackData,
  type TranscriptSegment,
  type WatermarkPosition,
} from "@/lib/types";
import {
  downloadMediaEndpoint,
  fetchExportPreferences,
  revealPathInFinder,
  saveBlobWithMode,
} from "@/lib/client-download";
import { WaveformScrubber } from "@/components/clips/WaveformScrubber";
import { ConfirmModal } from "@/components/ui/ConfirmModal";
import { useToast } from "@/components/ui/ToastProvider";

export interface ClipItem {
  id: string;
  sermonId: string;
  title: string;
  category: string;
  startMs: number;
  endMs: number;
  transcriptExcerpt: string;
  captionSettings: CaptionSettings;
  metadata?: ClipMetadata;
  renderStatus: string;
  renderedPath?: string | null;
  renderError?: string | null;
  clipTrack?: ClipTrackData | null;
}

interface ClipStudioProps {
  sermonId: string;
  mediaUrl: string;
  isVideo: boolean;
  durationSec: number;
  segments: TranscriptSegment[];
  faceTrack: FaceTrackData | null;
  audioSignals?: AudioSignalsData | null;
  mediaMissingExternal?: boolean;
  clips: ClipItem[];
  selectedClipId: string | null;
  onSelectClip: (id: string) => void;
  onClipsChanged: () => void;
  onOpenTranscriptTab: () => void;
  onSegmentsUpdated?: (nextSegments: TranscriptSegment[], fullText: string) => void;
  onFaceTrackUpdated?: (nextFaceTrack: FaceTrackData) => void;
}

const GARDEN_SWATCHES = [
  { hex: "#1D3519", label: "Root Green" },
  { hex: "#BDD630", label: "Vine Accent" },
  { hex: "#121413", label: "Soil Black" },
  { hex: "#F4F2E6", label: "Dew Cream" },
  { hex: "#FFFFFF", label: "White" },
];

function fmtMs(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  return `${m}:${String(rem).padStart(2, "0")}`;
}

function fmtClockSec(sec: number): string {
  return fmtMs(sec * 1000);
}

function parseTimeInputToSec(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const val = Number(trimmed);
    return Number.isFinite(val) && val >= 0 ? val : null;
  }
  const parts = trimmed.split(":").map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  }
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  return null;
}

function getClipRenderBadge(clip: ClipItem): {
  label: string;
  tone: string;
  spinning?: boolean;
} | null {
  if (clip.renderStatus === "rendering") {
    return {
      label: "Rendering...",
      tone: "bg-[#EBF4F7] text-[#002A3C] border-[#D5E1E6]",
      spinning: true,
    };
  }
  if (clip.renderStatus === "queued") {
    return {
      label: "Queued",
      tone: "bg-[#EBF4F7] text-[#002A3C] border-[#D5E1E6]",
    };
  }
  if (clip.renderStatus === "completed" && clip.renderedPath) {
    return {
      label: "Rendered",
      tone: "bg-emerald-50 text-emerald-700 border-emerald-200",
    };
  }
  if (clip.renderStatus === "pending" && clip.renderedPath) {
    return {
      label: "Needs re-render",
      tone: "bg-amber-50 text-amber-800 border-amber-200",
    };
  }
  if (clip.renderStatus === "error") {
    return {
      label: "Render failed",
      tone: "bg-rose-50 text-rose-700 border-rose-200",
    };
  }
  return null;
}

function SignalIcon({ type }: { type: string }) {
  if (type === "laughter") return <Smile className="h-3 w-3 text-amber-600" aria-hidden="true" />;
  if (type === "applause" || type === "cheering") {
    return <Sparkles className="h-3 w-3 text-teal-700" aria-hidden="true" />;
  }
  if (type === "high_energy") return <Zap className="h-3 w-3 text-[#1D3519]" aria-hidden="true" />;
  if (type === "dramatic_pause") return <Volume2 className="h-3 w-3 text-[#002A3C]" aria-hidden="true" />;
  return <Sparkles className="h-3 w-3 text-[#002A3C]" aria-hidden="true" />;
}

function ToggleRow({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="flex w-full items-center justify-between gap-3 rounded-xl border border-[#EDF1F4] bg-[#FAFBFD] px-3 py-2.5 text-left transition hover:bg-[#F3F5F7]"
    >
      <div className="min-w-0">
        <p className="text-xs font-medium text-[#0D1F28]">{label}</p>
        {hint && <p className="text-[11px] text-[#4E6470]">{hint}</p>}
      </div>
      <span
        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition ${
          checked ? "bg-[#1D3519]" : "bg-[#D5E1E6]"
        }`}
      >
        <span
          className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition ${
            checked ? "translate-x-[18px]" : "translate-x-[3px]"
          }`}
        />
      </span>
    </button>
  );
}

export function ClipStudio({
  sermonId,
  mediaUrl,
  isVideo,
  durationSec,
  segments,
  faceTrack,
  audioSignals = null,
  mediaMissingExternal = false,
  clips,
  selectedClipId,
  onSelectClip,
  onClipsChanged,
  onOpenTranscriptTab,
  onSegmentsUpdated,
  onFaceTrackUpdated,
}: ClipStudioProps) {
  const { success, error: toastError } = useToast();
  const [catFilter, setCatFilter] = useState("All");
  const [sortBy, setSortBy] = useState<"timeline" | "score">("timeline");
  const [findingMore, setFindingMore] = useState(false);
  const [renderingId, setRenderingId] = useState<string | null>(null);
  const [savingStyle, setSavingStyle] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [applyToAllMsg, setApplyToAllMsg] = useState<string | null>(null);
  const [showCustomColors, setShowCustomColors] = useState(false);
  const [savedNotice, setSavedNotice] = useState<{ savedPath: string; displayPath: string } | null>(
    null
  );

  const [deleteTarget, setDeleteTarget] = useState<ClipItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [showWordEditor, setShowWordEditor] = useState(false);
  const [editingWord, setEditingWord] = useState<{
    segIdx: number;
    wordIdx: number;
    value: string;
    startSec: number;
    endSec: number;
    hasPrev: boolean;
    hasNext: boolean;
    segWordCount: number;
  } | null>(null);
  const [joinNoSpace, setJoinNoSpace] = useState(false);
  const [savingWord, setSavingWord] = useState(false);

  // Create custom clip modal, duplicate, re-track & background queue state
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [createTitle, setCreateTitle] = useState("");
  const [createStartStr, setCreateStartStr] = useState("0:00");
  const [createEndStr, setCreateEndStr] = useState("0:30");
  const [creatingCustom, setCreatingCustom] = useState(false);
  const [duplicateExisting, setDuplicateExisting] = useState<ClipItem | null>(null);
  const [duplicatingId, setDuplicatingId] = useState<string | null>(null);
  const [retracking, setRetracking] = useState(false);
  const [lastRenderError, setLastRenderError] = useState<{ error: string; detail?: string } | null>(
    null
  );
  const [trackModalOpen, setTrackModalOpen] = useState(false);
  const [trackAtSec, setTrackAtSec] = useState(0);
  const [detectingFaces, setDetectingFaces] = useState(false);
  const [detectedFrameSize, setDetectedFrameSize] = useState<{ width: number; height: number } | null>(
    null
  );
  const [detectedFaces, setDetectedFaces] = useState<
    Array<{ x: number; y: number; w: number; h: number; cx: number; cy: number; score: number }>
  >([]);
  const [trackModeDraft, setTrackModeDraft] = useState<ClipTrackingMode>("auto");
  const [trackZoomDraft, setTrackZoomDraft] = useState<ClipZoomLevel>("auto");
  const [trackFocusDraft, setTrackFocusDraft] = useState<ClipFocusPoint | null>(null);
  const [savingClipTrack, setSavingClipTrack] = useState(false);
  const trackVideoRef = useRef<HTMLVideoElement>(null);
  const [queueingIds, setQueueingIds] = useState<Set<string>>(() => new Set());
  const [queueingOutdated, setQueueingOutdated] = useState(false);

  // Batch selection & Cover JPG state
  const [batchSelectedIds, setBatchSelectedIds] = useState<string[]>([]);
  const [batchExporting, setBatchExporting] = useState(false);
  const [coverLoading, setCoverLoading] = useState(false);
  const [startDraft, setStartDraft] = useState("0");
  const [endDraft, setEndDraft] = useState("30");

  const videoRef = useRef<HTMLVideoElement>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playTimeSec, setPlayTimeSec] = useState(0);

  const activeClip = useMemo(
    () => clips.find((c) => c.id === selectedClipId) || clips[0] || null,
    [clips, selectedClipId]
  );

  const [style, setStyle] = useState<CaptionSettings>(DEFAULT_CAPTION_SETTINGS);

  useEffect(() => {
    if (activeClip) {
      setStyle({
        ...DEFAULT_CAPTION_SETTINGS,
        ...(activeClip.captionSettings || {}),
        showCaptions: activeClip.captionSettings?.showCaptions ?? true,
        uppercase: activeClip.captionSettings?.uppercase ?? false,
        showWatermark: activeClip.captionSettings?.showWatermark ?? false,
        watermarkPosition: activeClip.captionSettings?.watermarkPosition ?? "top-right",
        showOutroBumper: activeClip.captionSettings?.showOutroBumper ?? false,
        trackingMode: activeClip.captionSettings?.trackingMode ?? "auto",
        zoomLevel: activeClip.captionSettings?.zoomLevel ?? "auto",
        focusPoint: activeClip.captionSettings?.focusPoint ?? null,
      });
      setTitleDraft(activeClip.title);
      setStartDraft((activeClip.startMs / 1000).toFixed(1));
      setEndDraft((activeClip.endMs / 1000).toFixed(1));
      setPlayTimeSec(activeClip.startMs / 1000);
      setEditingWord(null);
      setSavedNotice(null);
      setLastRenderError(null);
      if (videoRef.current) {
        videoRef.current.currentTime = activeClip.startMs / 1000;
        videoRef.current.pause();
        setIsPlaying(false);
      }
    }
  }, [activeClip?.id, activeClip?.startMs, activeClip?.endMs]);

  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const el = videoRef.current;
      if (el && activeClip) {
        const t = el.currentTime;
        setPlayTimeSec(t);
        if (t >= activeClip.endMs / 1000) {
          el.currentTime = activeClip.startMs / 1000;
        }
      }
      if (isPlaying) {
        raf = requestAnimationFrame(tick);
      }
    };
    if (isPlaying) {
      raf = requestAnimationFrame(tick);
    }
    return () => cancelAnimationFrame(raf);
  }, [isPlaying, activeClip]);

  const indexedWords = useMemo(() => {
    const out: Array<{
      id: string;
      word: string;
      start: number;
      end: number;
      segIdx: number;
      wordIdx: number;
    }> = [];
    segments.forEach((seg, sIdx) => {
      (seg.words || []).forEach((w, wIdx) => {
        out.push({
          id: w.id,
          word: w.word,
          start: w.start,
          end: w.end,
          segIdx: sIdx,
          wordIdx: wIdx,
        });
      });
    });
    return out;
  }, [segments]);

  const clipWords = useMemo(() => {
    if (!activeClip) return [];
    const s0 = activeClip.startMs / 1000;
    const s1 = activeClip.endMs / 1000;
    return indexedWords.filter((w) => w.end > s0 && w.start < s1);
  }, [indexedWords, activeClip]);

  const activeChunk = useMemo(() => {
    if (clipWords.length === 0) return [];
    let idx = clipWords.findIndex((w) => playTimeSec >= w.start && playTimeSec <= w.end);
    if (idx === -1) {
      idx = clipWords.findIndex((w) => w.start > playTimeSec);
      if (idx === -1) idx = clipWords.length - 1;
      else idx = Math.max(0, idx - 1);
    }
    const chunkStart = Math.floor(idx / 4) * 4;
    return clipWords.slice(chunkStart, chunkStart + 4);
  }, [clipWords, playTimeSec]);

  const currentFrameTransform = useMemo(() => {
    const clipPts = activeClip?.clipTrack?.points;
    const useClipTrack = Boolean(style.facialTracking && clipPts?.length && activeClip);
    const pts = useClipTrack ? clipPts! : faceTrack?.points;
    if (!style.facialTracking || !pts?.length) {
      return { enabled: false as const };
    }
    const lookupSec = useClipTrack
      ? Math.max(0, playTimeSec - (activeClip?.startMs ?? 0) / 1000)
      : playTimeSec;

    let interpCx = pts[0].centerX || 0.5;
    let interpCy = pts[0].centerY || 0.4;
    let interpZoom = pts[0].zoom ?? 1.15;

    if (lookupSec <= pts[0].t) {
      interpCx = pts[0].centerX || 0.5;
      interpCy = pts[0].centerY || 0.4;
      interpZoom = pts[0].zoom ?? 1.15;
    } else if (lookupSec >= pts[pts.length - 1].t) {
      const last = pts[pts.length - 1];
      interpCx = last.centerX || 0.5;
      interpCy = last.centerY || 0.4;
      interpZoom = last.zoom ?? 1.15;
    } else {
      let lo = 0;
      let hi = pts.length - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (pts[mid].t <= lookupSec) lo = mid;
        else hi = mid;
      }
      const a = pts[lo];
      const b = pts[hi];
      const span = b.t - a.t;
      const u = span > 1e-4 ? (lookupSec - a.t) / span : 0;
      interpCx = (a.centerX || 0.5) + ((b.centerX || 0.5) - (a.centerX || 0.5)) * u;
      interpCy = (a.centerY || 0.4) + ((b.centerY || 0.4) - (a.centerY || 0.4)) * u;
      const az = a.zoom ?? 1.15;
      const bz = b.zoom ?? 1.15;
      interpZoom = az + (bz - az) * u;
    }

    const trackW = (useClipTrack ? activeClip?.clipTrack?.width : faceTrack?.width) || 16;
    const trackH = (useClipTrack ? activeClip?.clipTrack?.height : faceTrack?.height) || 9;
    const srcRatio = trackW / Math.max(1, trackH);
    const targetRatio =
      style.aspectRatio === "9:16" ? 9 / 16 : style.aspectRatio === "1:1" ? 1 : 16 / 9;
    const wRel = srcRatio >= targetRatio ? srcRatio / targetRatio : 1;
    const hRel = srcRatio >= targetRatio ? 1 : targetRatio / srcRatio;
    const zoom = Math.max(1, Math.min(1.8, interpZoom));
    const cropWFrac = 1 / (wRel * zoom);
    const cropHFrac = 1 / (hRel * zoom);
    const x0 = Math.max(0, Math.min(1 - cropWFrac, interpCx - cropWFrac / 2));
    const y0 = Math.max(0, Math.min(1 - cropHFrac, interpCy - 0.3 * cropHFrac));

    return {
      enabled: true as const,
      widthPct: Math.round(wRel * zoom * 10000) / 100,
      heightPct: Math.round(hRel * zoom * 10000) / 100,
      leftPct: Math.round(-(x0 * wRel * zoom * 100) * 100) / 100,
      topPct: Math.round(-(y0 * hRel * zoom * 100) * 100) / 100,
    };
  }, [style.facialTracking, style.aspectRatio, activeClip, faceTrack, playTimeSec]);

  const persistStyle = async (next: CaptionSettings, applyToAll = false) => {
    setStyle(next);
    if (!activeClip) return;
    setSavingStyle(true);
    try {
      const res = await fetch(`/api/clips/${activeClip.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        keepalive: true,
        body: JSON.stringify({ captionSettings: next, applyToAll }),
      });
      if (!res.ok) throw new Error("Failed to save caption style");
      if (applyToAll) {
        setApplyToAllMsg("Applied to all clips.");
        success("Caption style applied to all clips.");
        setTimeout(() => setApplyToAllMsg(null), 2000);
      }
      onClipsChanged();
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Could not save style.");
    } finally {
      setSavingStyle(false);
    }
  };

  const handleRename = async () => {
    if (!activeClip || !titleDraft.trim()) {
      setRenaming(false);
      return;
    }
    if (titleDraft.trim() === activeClip.title) {
      setRenaming(false);
      return;
    }
    await fetch(`/api/clips/${activeClip.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      keepalive: true,
      body: JSON.stringify({ title: titleDraft.trim() }),
    });
    setRenaming(false);
    success("Clip renamed.");
    onClipsChanged();
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const res = await fetch(`/api/clips/${deleteTarget.id}`, { method: "DELETE" });
      if (!res.ok) throw new Error("Failed to delete clip");
      success("Clip deleted.");
      setDeleteTarget(null);
      onClipsChanged();
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Could not delete clip.");
    } finally {
      setDeleting(false);
    }
  };

  const handleWordAction = async (
    action: "update" | "split" | "merge_next" | "merge_prev" | "delete"
  ) => {
    if (!editingWord) return;
    setSavingWord(true);
    try {
      const payload: Record<string, unknown> = {
        segmentIdx: editingWord.segIdx,
        wordIdx: editingWord.wordIdx,
        action,
      };
      if (action === "update") {
        payload.newWord = editingWord.value;
        payload.start = editingWord.startSec;
        payload.end = editingWord.endSec;
      } else if (action === "split") {
        payload.newWord = editingWord.value;
      } else if (action === "merge_next" || action === "merge_prev") {
        payload.joinWithSpace = !joinNoSpace;
      }

      const res = await fetch(`/api/sermons/${sermonId}/transcript/edit-word`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not update caption word");
      if (data.segments && onSegmentsUpdated) {
        onSegmentsUpdated(data.segments, data.transcriptText || "");
      }
      setEditingWord(null);
      const actionMsg =
        action === "split"
          ? "Word split into separate captions."
          : action === "merge_next" || action === "merge_prev"
            ? "Words merged."
            : action === "delete"
              ? "Word removed from captions."
              : "Caption word updated — ready to export.";
      success(actionMsg);
      onClipsChanged();
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Could not update word.");
    } finally {
      setSavingWord(false);
    }
  };

  const openCreateModal = () => {
    const maxDur = Math.max(10, durationSec || 180);
    const s = Math.max(0, Math.min(maxDur - 2, Math.floor(playTimeSec)));
    const e = Math.min(maxDur, Math.max(s + 1, s + 30));
    setCreateTitle("");
    setCreateStartStr(fmtClockSec(s));
    setCreateEndStr(fmtClockSec(e));
    setDuplicateExisting(null);
    setCreateModalOpen(true);
  };

  const handleSubmitCreateClip = async (allowDuplicate = false) => {
    const sSec = parseTimeInputToSec(createStartStr);
    const eSec = parseTimeInputToSec(createEndStr);
    if (sSec === null || eSec === null) {
      toastError("Enter valid timestamps like 1:25 or 85.");
      return;
    }
    const startMs = Math.max(0, Math.round(sSec * 1000));
    const endMs = Math.max(startMs + 1000, Math.round(eSec * 1000));
    if (eSec <= sSec) {
      toastError("End time must be after start time.");
      return;
    }

    setCreatingCustom(true);
    try {
      const matchingText = indexedWords
        .filter((w) => w.end > startMs / 1000 && w.start < endMs / 1000)
        .map((w) => w.word)
        .join(" ")
        .trim();

      const res = await fetch(`/api/sermons/${sermonId}/clips`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: createTitle.trim() || undefined,
          startMs,
          endMs,
          transcriptExcerpt: matchingText,
          allowDuplicate,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not create clip");
      if (data.duplicate && data.existingClip && !allowDuplicate) {
        setDuplicateExisting(data.existingClip as ClipItem);
        return;
      }
      setCreateModalOpen(false);
      setDuplicateExisting(null);
      if (data.clip?.id) {
        onSelectClip(data.clip.id);
      }
      success("Custom clip created.");
      onClipsChanged();
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Could not create clip.");
    } finally {
      setCreatingCustom(false);
    }
  };

  const handleDuplicateClip = async (clip: ClipItem) => {
    setDuplicatingId(clip.id);
    try {
      const res = await fetch(`/api/clips/${clip.id}/duplicate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not duplicate clip");
      onClipsChanged();
      if (data.clip?.id) {
        onSelectClip(data.clip.id);
      }
      success(`Duplicated "${clip.title}".`);
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Could not duplicate clip.");
    } finally {
      setDuplicatingId(null);
    }
  };

  const handleQueueRender = async (clipId: string) => {
    setQueueingIds((prev) => new Set(prev).add(clipId));
    try {
      const res = await fetch(`/api/clips/${clipId}/render`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ background: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not queue clip render");
      success("Clip queued for background rendering.");
      onClipsChanged();
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Could not queue render.");
    } finally {
      setQueueingIds((prev) => {
        const next = new Set(prev);
        next.delete(clipId);
        return next;
      });
    }
  };

  const handleQueueOutdatedRenders = async () => {
    setQueueingOutdated(true);
    try {
      const res = await fetch(`/api/sermons/${sermonId}/clips/render-queue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ onlyOutdated: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not queue outdated renders");
      const cnt = Array.isArray(data.queuedIds) ? data.queuedIds.length : 0;
      success(cnt > 0 ? `Queued ${cnt} clip${cnt === 1 ? "" : "s"} in background.` : "All clips up to date.");
      onClipsChanged();
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Could not queue renders.");
    } finally {
      setQueueingOutdated(false);
    }
  };

  const handleDownloadClipCaptions = async (format: "srt" | "vtt") => {
    if (!activeClip) return;
    setSavedNotice(null);
    try {
      await downloadMediaEndpoint({
        endpointUrl: `/api/clips/${activeClip.id}/captions?format=${format}`,
        fileName: `${activeClip.title}.${format}`,
        mimeType: format === "vtt" ? "text/vtt" : "application/x-subrip",
        onSavedToFolder: (info) => setSavedNotice(info),
      });
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Could not export clip captions.");
    }
  };

  const handleDetectFacesAt = async (sec: number, clipIdOverride?: string) => {
    const cid = clipIdOverride || activeClip?.id;
    if (!cid) return;
    setDetectingFaces(true);
    try {
      const res = await fetch(`/api/clips/${cid}/track?detectAt=${sec.toFixed(2)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not detect people on frame.");
      if (data.width && data.height) {
        setDetectedFrameSize({ width: data.width, height: data.height });
      }
      setDetectedFaces(Array.isArray(data.faces) ? data.faces : []);
    } catch (err) {
      setDetectedFaces([]);
      toastError(err instanceof Error ? err.message : "Could not detect people on frame.");
    } finally {
      setDetectingFaces(false);
    }
  };

  const openTrackModal = () => {
    if (!activeClip) return;
    const minSec = activeClip.startMs / 1000;
    const maxSec = activeClip.endMs / 1000;
    const clampedSec = Math.max(minSec, Math.min(maxSec, playTimeSec || minSec));
    setTrackAtSec(clampedSec);
    setTrackModeDraft(
      activeClip.clipTrack?.trackingMode ||
        activeClip.captionSettings?.trackingMode ||
        "auto"
    );
    setTrackZoomDraft(
      activeClip.clipTrack?.zoomLevel ||
        activeClip.captionSettings?.zoomLevel ||
        "auto"
    );
    setTrackFocusDraft(
      activeClip.clipTrack?.focusPoint ||
        activeClip.captionSettings?.focusPoint ||
        null
    );
    setDetectedFaces([]);
    setTrackModalOpen(true);
    void handleDetectFacesAt(clampedSec, activeClip.id);
  };

  const handleSaveClipTrack = async () => {
    if (!activeClip) return;
    if (trackModeDraft !== "auto" && !trackFocusDraft) {
      toastError("Click a person or spot on the video frame first.");
      return;
    }
    setSavingClipTrack(true);
    try {
      const res = await fetch(`/api/clips/${activeClip.id}/track`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          trackingMode: trackModeDraft,
          zoomLevel: trackZoomDraft,
          focusPoint: trackFocusDraft,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || "Could not update clip tracking.");
      }
      setStyle((prev) => ({
        ...prev,
        trackingMode: trackModeDraft,
        zoomLevel: trackZoomDraft,
        focusPoint: trackFocusDraft,
      }));
      setTrackModalOpen(false);
      success("Clip speaker tracking updated.");
      onClipsChanged();
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Could not update clip tracking.");
    } finally {
      setSavingClipTrack(false);
    }
  };

  const handleRetrackSpeaker = async () => {
    setRetracking(true);
    try {
      const res = await fetch(`/api/sermons/${sermonId}/retrack`, { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not re-track speaker");
      if (data.faceTrack && onFaceTrackUpdated) {
        onFaceTrackUpdated(data.faceTrack as FaceTrackData);
      }
      success("Speaker tracking updated across the video.");
      onClipsChanged();
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Could not re-track speaker.");
    } finally {
      setRetracking(false);
    }
  };

  const handleFindMore = async () => {
    setFindingMore(true);
    try {
      const res = await fetch(`/api/sermons/${sermonId}/clips`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "find_more" }),
      });
      if (!res.ok) throw new Error("Could not find additional clips");
      success("Added more curated clip moments.");
      onClipsChanged();
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Could not find clips.");
    } finally {
      setFindingMore(false);
    }
  };

  const handleRenderAndDownload = async () => {
    if (!activeClip) return;
    setRenderingId(activeClip.id);
    setSavedNotice(null);
    setLastRenderError(null);
    let attemptedRender = false;
    try {
      if (!(activeClip.renderStatus === "completed" && activeClip.renderedPath)) {
        attemptedRender = true;
        const res = await fetch(`/api/clips/${activeClip.id}/render`, { method: "POST" });
        if (!res.ok) {
          const d = await res.json().catch(() => ({}));
          const msg = d.error || "Clip rendering failed";
          setLastRenderError({
            error: msg,
            detail: typeof d.detail === "string" ? d.detail : undefined,
          });
          throw new Error(msg);
        }
        onClipsChanged();
      }
      await downloadMediaEndpoint({
        endpointUrl: `/api/clips/${activeClip.id}/download`,
        fileName: `${activeClip.title}.mp4`,
        mimeType: "video/mp4",
        onSavedToFolder: (info) => setSavedNotice(info),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Render failed.";
      setLastRenderError((prev) => prev ?? { error: msg });
      toastError(msg);
    } finally {
      setRenderingId(null);
      if (attemptedRender) {
        onClipsChanged();
      }
    }
  };

  const handleDownloadAllZip = async () => {
    setSavedNotice(null);
    try {
      await downloadMediaEndpoint({
        endpointUrl: `/api/sermons/${sermonId}/clips/download-all`,
        fileName: "sermon-clips-pack.zip",
        mimeType: "application/zip",
        onSavedToFolder: (info) => setSavedNotice(info),
      });
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Zip export failed.");
    }
  };

  const handleBatchExportSelected = async () => {
    if (batchSelectedIds.length === 0) return;
    setBatchExporting(true);
    setSavedNotice(null);
    try {
      const prefs = await fetchExportPreferences();
      const saveToDisk = prefs.exportMode === "folder" && Boolean(prefs.mediaExportDir);
      const res = await fetch(`/api/sermons/${sermonId}/clips/batch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clipIds: batchSelectedIds,
          includeThumbnails: true,
          saveToDisk,
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error || "Batch export failed.");
      }
      onClipsChanged();
      if (saveToDisk) {
        const saved = await res.json();
        setSavedNotice({ savedPath: saved.savedPath, displayPath: saved.displayPath });
        return;
      }
      const blob = await res.blob();
      await saveBlobWithMode({
        blob,
        fileName: `selected-clips-${batchSelectedIds.length}.zip`,
        mimeType: "application/zip",
        exportMode: prefs.exportMode,
      });
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Batch export failed.");
    } finally {
      setBatchExporting(false);
    }
  };

  const handleDownloadCover = async () => {
    if (!activeClip) return;
    setCoverLoading(true);
    setSavedNotice(null);
    try {
      await downloadMediaEndpoint({
        endpointUrl: `/api/clips/${activeClip.id}/thumbnail?refresh=1`,
        fileName: `${activeClip.title}-cover.jpg`,
        mimeType: "image/jpeg",
        onSavedToFolder: (info) => setSavedNotice(info),
      });
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Cover image failed.");
    } finally {
      setCoverLoading(false);
    }
  };

  const handleTrimRange = async (nextStartMs: number, nextEndMs: number) => {
    if (!activeClip) return;
    const sMs = Math.max(0, Math.round(nextStartMs));
    const eMs = Math.max(sMs + 1000, Math.round(nextEndMs));
    setStartDraft((sMs / 1000).toFixed(1));
    setEndDraft((eMs / 1000).toFixed(1));
    await fetch(`/api/clips/${activeClip.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ startMs: sMs, endMs: eMs }),
    });
    if (videoRef.current) {
      videoRef.current.currentTime = sMs / 1000;
    }
    setPlayTimeSec(sMs / 1000);
    onClipsChanged();
  };

  const toggleBatchSelect = (clipId: string) => {
    setBatchSelectedIds((prev) =>
      prev.includes(clipId) ? prev.filter((id) => id !== clipId) : [...prev, clipId]
    );
  };

  const totalTimelineSec = useMemo(() => {
    const maxClipEnd = clips.reduce((acc, c) => Math.max(acc, c.endMs / 1000), 0);
    return Math.max(1, durationSec || 0, maxClipEnd);
  }, [durationSec, clips]);

  const reactionEventCount = audioSignals?.events?.length || 0;

  const filteredClips = useMemo(() => {
    const base = clips.filter((c) => {
      if (catFilter === "All") return true;
      if (catFilter === "My Clips") return c.category === "userCreated";
      if (catFilter === "Reactions") {
        return Boolean(
          c.metadata?.signals?.some(
            (s) => s.type === "laughter" || s.type === "applause" || s.type === "cheering"
          )
        );
      }
      return c.category === catFilter;
    });
    if (sortBy === "score") {
      return [...base].sort((a, b) => (b.metadata?.score ?? 0) - (a.metadata?.score ?? 0));
    }
    return [...base].sort((a, b) => a.startMs - b.startMs);
  }, [clips, catFilter, sortBy]);

  const activeFont =
    FONT_OPTIONS.find((f) => f.id === style.typography) || FONT_OPTIONS[0];

  const queuedCount = useMemo(
    () => clips.filter((c) => c.renderStatus === "queued").length,
    [clips]
  );
  const renderingCount = useMemo(
    () => clips.filter((c) => c.renderStatus === "rendering").length,
    [clips]
  );
  const outdatedCount = useMemo(
    () =>
      clips.filter(
        (c) => (c.renderStatus === "pending" && Boolean(c.renderedPath)) || c.renderStatus === "error"
      ).length,
    [clips]
  );

  const createParsedPreview = useMemo(() => {
    const sSec = parseTimeInputToSec(createStartStr);
    const eSec = parseTimeInputToSec(createEndStr);
    if (sSec === null || eSec === null || eSec <= sSec) return { valid: false, words: "", durSec: 0 };
    const matched = indexedWords
      .filter((w) => w.end > sSec && w.start < eSec)
      .map((w) => w.word)
      .join(" ")
      .trim();
    return { valid: true, words: matched, durSec: Math.max(1, Math.round(eSec - sSec)) };
  }, [createStartStr, createEndStr, indexedWords]);

  const seekActiveClipTo = (targetSec: number) => {
    const el = videoRef.current;
    if (!el) return;
    el.currentTime = targetSec;
    setPlayTimeSec(targetSec);
    el.play().catch(() => {});
    setIsPlaying(true);
  };

  const togglePlay = () => {
    const el = videoRef.current;
    if (!el || !activeClip) return;
    if (el.paused) {
      if (el.currentTime < activeClip.startMs / 1000 || el.currentTime >= activeClip.endMs / 1000) {
        el.currentTime = activeClip.startMs / 1000;
      }
      el.play();
      setIsPlaying(true);
    } else {
      el.pause();
      setIsPlaying(false);
    }
  };

  const shortcutCtxRef = useRef({
    activeClip,
    filteredClips,
    playTimeSec,
    durationSec,
    blocked: false,
    togglePlay,
    handleTrimRange,
    onSelectClip,
    toastInfo: success,
    toastErr: toastError,
  });

  shortcutCtxRef.current = {
    activeClip,
    filteredClips,
    playTimeSec,
    durationSec,
    blocked: Boolean(deleteTarget || createModalOpen || trackModalOpen || renaming),
    togglePlay,
    handleTrimRange,
    onSelectClip,
    toastInfo: success,
    toastErr: toastError,
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const ctx = shortcutCtxRef.current;
      if (!ctx.activeClip || ctx.blocked) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const tgt = e.target as HTMLElement | null;
      if (
        tgt &&
        (tgt.tagName === "INPUT" ||
          tgt.tagName === "TEXTAREA" ||
          tgt.tagName === "SELECT" ||
          tgt.isContentEditable)
      ) {
        return;
      }

      const key = e.key;
      const el = videoRef.current;
      if (key === " " || key === "k" || key === "K") {
        e.preventDefault();
        ctx.togglePlay();
      } else if (key === "ArrowLeft" || key === "j" || key === "J") {
        e.preventDefault();
        const delta = e.shiftKey ? 0.5 : 2.0;
        const maxDur = Math.max(ctx.durationSec || 0, ctx.activeClip.endMs / 1000);
        const nextSec = Math.max(0, Math.min(maxDur, ctx.playTimeSec - delta));
        if (el) el.currentTime = nextSec;
        setPlayTimeSec(nextSec);
      } else if (key === "ArrowRight" || key === "l" || key === "L") {
        e.preventDefault();
        const delta = e.shiftKey ? 0.5 : 2.0;
        const maxDur = Math.max(ctx.durationSec || 0, ctx.activeClip.endMs / 1000);
        const nextSec = Math.max(0, Math.min(maxDur, ctx.playTimeSec + delta));
        if (el) el.currentTime = nextSec;
        setPlayTimeSec(nextSec);
      } else if (key === "i" || key === "I") {
        e.preventDefault();
        const nextStartMs = Math.max(0, Math.round(ctx.playTimeSec * 1000));
        if (nextStartMs >= ctx.activeClip.endMs - 1000) {
          ctx.toastErr("Playhead must be at least 1s before clip end.");
          return;
        }
        void ctx.handleTrimRange(nextStartMs, ctx.activeClip.endMs);
        ctx.toastInfo(`Start set to ${fmtMs(nextStartMs)}.`);
      } else if (key === "o" || key === "O") {
        e.preventDefault();
        const nextEndMs = Math.round(ctx.playTimeSec * 1000);
        if (nextEndMs <= ctx.activeClip.startMs + 1000) {
          ctx.toastErr("Playhead must be at least 1s after clip start.");
          return;
        }
        void ctx.handleTrimRange(ctx.activeClip.startMs, nextEndMs);
        ctx.toastInfo(`End set to ${fmtMs(nextEndMs)}.`);
      } else if (key === "[" || key === "]") {
        if (ctx.filteredClips.length <= 1) return;
        e.preventDefault();
        const idx = ctx.filteredClips.findIndex((c) => c.id === ctx.activeClip!.id);
        if (idx === -1) return;
        const nextIdx =
          key === "["
            ? (idx - 1 + ctx.filteredClips.length) % ctx.filteredClips.length
            : (idx + 1) % ctx.filteredClips.length;
        ctx.onSelectClip(ctx.filteredClips[nextIdx].id);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const frameAspectCls =
    style.aspectRatio === "1:1"
      ? "aspect-square w-full max-w-[260px]"
      : style.aspectRatio === "16:9"
        ? "aspect-video w-full max-w-[340px]"
        : "aspect-[9/16] w-full max-w-[235px]";

  const captionsVisible = style.showCaptions !== false;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#E5EAEF] bg-white px-4 py-3">
        <div className="flex flex-wrap items-center gap-1 rounded-full bg-[#F3F5F7] p-1 text-xs">
          {[
            "All",
            "Reactions",
            "Humor & Story",
            "Application",
            "Inspirational",
            "Pastoral",
            "Teaching",
            "My Clips",
          ].map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setCatFilter(cat)}
              className={`rounded-full px-3 py-1 font-medium transition ${
                catFilter === cat
                  ? "bg-white text-[#0D1F28] shadow-sm"
                  : "text-[#4E6470] hover:text-[#0D1F28]"
              }`}
            >
              {cat}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {clips.length > 1 && (
            <div className="flex items-center rounded-full border border-[#E5EAEF] bg-[#FAFBFD] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setSortBy("timeline")}
                className={`rounded-full px-2.5 py-1 font-medium transition ${
                  sortBy === "timeline" ? "bg-white text-[#0D1F28] shadow-sm" : "text-[#4E6470]"
                }`}
              >
                Timeline
              </button>
              <button
                type="button"
                onClick={() => setSortBy("score")}
                className={`rounded-full px-2.5 py-1 font-medium transition ${
                  sortBy === "score" ? "bg-white text-[#0D1F28] shadow-sm" : "text-[#4E6470]"
                }`}
              >
                Top scored
              </button>
            </div>
          )}
          <button
            type="button"
            onClick={openCreateModal}
            className="inline-flex items-center gap-1.5 rounded-full border border-[#D5E1E6] bg-white px-3 py-1.5 text-xs font-medium text-[#0D1F28] hover:bg-[#F3F5F7]"
          >
            <Plus className="h-3.5 w-3.5 text-[#4E6470]" aria-hidden="true" />
            Create clip
          </button>
          {outdatedCount > 0 && (
            <button
              type="button"
              disabled={queueingOutdated}
              onClick={handleQueueOutdatedRenders}
              className="inline-flex items-center gap-1.5 rounded-full border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-60"
            >
              {queueingOutdated ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              Queue outdated ({outdatedCount})
            </button>
          )}
          <button
            type="button"
            disabled={findingMore}
            onClick={handleFindMore}
            className="inline-flex items-center gap-1.5 rounded-full border border-[#D5E1E6] bg-[#EBF4F7] px-3 py-1.5 text-xs font-medium text-[#002A3C] hover:bg-[#DDECF1] disabled:opacity-60"
          >
            {findingMore ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            Find more clips
          </button>
          {clips.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => {
                  const visibleIds = filteredClips.map((c) => c.id);
                  const allVisibleSelected =
                    visibleIds.length > 0 &&
                    visibleIds.every((id) => batchSelectedIds.includes(id));
                  setBatchSelectedIds(allVisibleSelected ? [] : visibleIds);
                }}
                className="rounded-full border border-[#D5E1E6] bg-white px-3 py-1.5 text-xs font-medium text-[#4E6470] hover:bg-[#F3F5F7] hover:text-[#0D1F28]"
              >
                {filteredClips.length > 0 &&
                filteredClips.every((c) => batchSelectedIds.includes(c.id))
                  ? "Clear selection"
                  : "Select all"}
              </button>
              {batchSelectedIds.length > 0 && (
                <button
                  type="button"
                  disabled={batchExporting}
                  onClick={handleBatchExportSelected}
                  className="inline-flex items-center gap-1.5 rounded-full bg-[#1D3519] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#274622] disabled:opacity-60"
                >
                  {batchExporting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Download className="h-3.5 w-3.5 text-[#BDD630]" aria-hidden="true" />
                  )}
                  Export selected ({batchSelectedIds.length})
                </button>
              )}
              <button
                type="button"
                onClick={handleDownloadAllZip}
                className="inline-flex items-center gap-1.5 rounded-full bg-[#002A3C] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#0B435B]"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                Download all (.zip)
              </button>
            </>
          )}
        </div>
      </div>

      {savedNotice && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#D5E1E6] bg-[#F4F2E6]/70 px-4 py-2.5 text-xs text-[#1D3519]">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            Saved to <code className="font-mono">{savedNotice.displayPath}</code>
          </span>
          <button
            type="button"
            onClick={() => void revealPathInFinder(savedNotice.savedPath)}
            className="inline-flex items-center gap-1 rounded-full border border-[#D5E1E6] bg-white px-3 py-1 text-[11px] font-medium text-[#0D1F28] hover:bg-[#F3F5F7]"
          >
            <FolderOpen className="h-3 w-3" aria-hidden="true" />
            Show in Finder
          </button>
        </div>
      )}

      {(queuedCount > 0 || renderingCount > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#D5E1E6] bg-[#EBF4F7] px-4 py-2 text-xs text-[#002A3C]">
          <span className="inline-flex items-center gap-2 font-medium">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            Background render queue active: {renderingCount} rendering
            {queuedCount > 0 ? ` · ${queuedCount} queued` : ""} — you can keep editing other clips.
          </span>
        </div>
      )}

      {clips.length === 0 ? (
        <div className="rounded-2xl border border-[#E5EAEF] bg-white p-10 text-center">
          <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-[#EBF4F7] text-[#002A3C]">
            <Film className="h-5 w-5" aria-hidden="true" />
          </div>
          <h3 className="mt-3 text-base font-semibold text-[#0D1F28]">No clips yet</h3>
          <p className="mt-1 text-xs text-[#4E6470]">
            Create a custom clip by timestamp, highlight text in the Transcript tab, or click Find more clips.
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={openCreateModal}
              className="inline-flex items-center gap-1.5 rounded-full bg-[#002A3C] px-4 py-1.5 text-xs font-medium text-white hover:bg-[#0B435B]"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Create custom clip
            </button>
            <button
              type="button"
              onClick={onOpenTranscriptTab}
              className="inline-flex items-center gap-1.5 rounded-full border border-[#D5E1E6] bg-white px-4 py-1.5 text-xs font-medium text-[#0D1F28] hover:bg-[#F3F5F7]"
            >
              Open Transcript
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Full-Video Clip Map & Reaction Overview */}
          <div className="rounded-2xl border border-[#E5EAEF] bg-white p-3.5">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-[#0D1F28]">
                  {clips.length} clip{clips.length === 1 ? "" : "s"}
                </span>
                <span className="text-[#4E6470]">· {fmtClockSec(totalTimelineSec)} total</span>
                {reactionEventCount > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800">
                    <Smile className="h-3 w-3" aria-hidden="true" />
                    {reactionEventCount} audience reaction{reactionEventCount === 1 ? "" : "s"} detected
                  </span>
                )}
              </div>
              <div className="flex items-center gap-3 text-[10px] text-[#70848F]">
                <span className="inline-flex items-center gap-1">
                  <span className="h-2 w-2 rounded-full bg-[#1D3519]" /> Selected clip
                </span>
                {reactionEventCount > 0 && (
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-amber-500" /> Reaction peak
                  </span>
                )}
              </div>
            </div>
            <div className="relative h-6 w-full overflow-hidden rounded-lg border border-[#E5EAEF] bg-[#FAFBFD]">
              {clips.map((c) => {
                const leftPct = Math.max(
                  0,
                  Math.min(98, (c.startMs / (totalTimelineSec * 1000)) * 100)
                );
                const widthPct = Math.max(
                  1.5,
                  Math.min(100 - leftPct, ((c.endMs - c.startMs) / (totalTimelineSec * 1000)) * 100)
                );
                const isActive = activeClip?.id === c.id;
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => onSelectClip(c.id)}
                    title={`${c.title} (${c.metadata?.positionSection || ""} · ${fmtMs(c.startMs)}–${fmtMs(c.endMs)})`}
                    className={`absolute top-1 h-3 rounded-sm transition ${
                      isActive
                        ? "z-10 bg-[#1D3519] ring-2 ring-[#BDD630]"
                        : "bg-[#002A3C]/45 hover:bg-[#002A3C]/75"
                    }`}
                    style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                  />
                );
              })}
              {audioSignals?.events?.map((ev, idx) => {
                const leftPct = Math.max(
                  0.5,
                  Math.min(99.5, (ev.peakSec / totalTimelineSec) * 100)
                );
                return (
                  <span
                    key={`${ev.type}-${idx}`}
                    title={`${ev.type} @ ${fmtClockSec(ev.peakSec)} (${Math.round(ev.confidence * 100)}%)`}
                    className={`pointer-events-none absolute bottom-1 h-1.5 w-1.5 -translate-x-1/2 rounded-full ${
                      ev.type === "laughter" ? "bg-amber-500" : "bg-teal-600"
                    }`}
                    style={{ left: `${leftPct}%` }}
                  />
                );
              })}
            </div>
            <div className="mt-1 flex justify-between text-[10px] text-[#70848F]">
              <span>0:00 · Beginning</span>
              <span>Middle</span>
              <span>Ending · {fmtClockSec(totalTimelineSec)}</span>
            </div>
          </div>

          <div className="flex gap-3 overflow-x-auto pb-1">
            {filteredClips.map((c) => {
              const selected = activeClip?.id === c.id;
              const startRatio = Math.max(
                0,
                Math.min(97, (c.startMs / (totalTimelineSec * 1000)) * 100)
              );
              const lenRatio = Math.max(
                3,
                Math.min(100 - startRatio, ((c.endMs - c.startMs) / (totalTimelineSec * 1000)) * 100)
              );
              const meta = c.metadata;
              return (
                <div
                  key={c.id}
                  onClick={() => onSelectClip(c.id)}
                  className={`w-72 shrink-0 cursor-pointer rounded-xl border p-3.5 transition ${
                    selected
                      ? "border-[#002A3C] bg-[#EBF4F7]"
                      : "border-[#E5EAEF] bg-white hover:bg-[#FAFBFD]"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={batchSelectedIds.includes(c.id)}
                        onClick={(e) => e.stopPropagation()}
                        onChange={() => toggleBatchSelect(c.id)}
                        aria-label={`Select ${c.title} for batch export`}
                        className="h-3.5 w-3.5 rounded accent-[#1D3519]"
                      />
                      <span className="rounded-full border border-[#E5EAEF] bg-white px-2 py-0.5 text-[10px] font-medium text-[#002A3C]">
                        {c.category === "userCreated" ? "My Clip" : c.category}
                      </span>
                      {meta?.positionSection && (
                        <span className="rounded-full bg-[#F4F2E6] px-2 py-0.5 text-[10px] font-medium text-[#1D3519]">
                          {meta.positionSection} · {meta.positionPercent}%
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1">
                      {typeof meta?.score === "number" && (
                        <span
                          title="Multimodal highlight score"
                          className="rounded-full bg-[#1D3519] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#BDD630]"
                        >
                          {meta.score}
                        </span>
                      )}
                      <button
                        type="button"
                        disabled={duplicatingId === c.id}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDuplicateClip(c);
                        }}
                        title={`Duplicate ${c.title}`}
                        aria-label={`Duplicate ${c.title}`}
                        className="rounded p-1 text-[#70848F] hover:text-[#002A3C] disabled:opacity-50"
                      >
                        {duplicatingId === c.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setDeleteTarget(c);
                        }}
                        aria-label={`Delete ${c.title}`}
                        className="rounded p-1 text-[#70848F] hover:text-rose-700"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  {(() => {
                    const badge = getClipRenderBadge(c);
                    if (!badge) return null;
                    return (
                      <div className="mt-1.5 flex items-center">
                        <span
                          title={c.renderStatus === "error" && c.renderError ? c.renderError : undefined}
                          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${badge.tone}`}
                        >
                          {badge.spinning && (
                            <Loader2 className="h-2.5 w-2.5 animate-spin" aria-hidden="true" />
                          )}
                          {badge.label}
                        </span>
                      </div>
                    );
                  })()}

                  {/* Mini position bar */}
                  <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-[#E5EAEF]">
                    <div
                      className="h-full rounded-full bg-[#1D3519]"
                      style={{ marginLeft: `${startRatio}%`, width: `${lenRatio}%` }}
                    />
                  </div>

                  <div className="mt-2 flex items-center justify-between gap-2">
                    <p className="truncate text-sm font-semibold text-[#0D1F28]">{c.title}</p>
                    <span className="shrink-0 font-mono text-[10px] text-[#4E6470]">
                      {fmtMs(c.startMs)}–{fmtMs(c.endMs)} · {Math.max(1, Math.round((c.endMs - c.startMs) / 1000))}s
                    </span>
                  </div>

                  {(meta?.topic || meta?.theme) && (
                    <div className="mt-1.5 flex flex-wrap gap-1 text-[10px]">
                      {meta.topic && (
                        <span className="truncate rounded bg-white/90 px-1.5 py-0.5 font-medium text-[#0D1F28]">
                          {meta.topic}
                        </span>
                      )}
                      {meta.theme && meta.theme !== meta.topic && (
                        <span className="truncate rounded bg-white/70 px-1.5 py-0.5 text-[#4E6470]">
                          {meta.theme}
                        </span>
                      )}
                    </div>
                  )}

                  {meta?.signals && meta.signals.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {meta.signals.slice(0, 3).map((sig, idx) => (
                        <span
                          key={`${sig.type}-${idx}`}
                          className="inline-flex items-center gap-1 rounded-full border border-[#E5EAEF] bg-white px-1.5 py-0.5 text-[10px] font-medium text-[#0D1F28]"
                        >
                          <SignalIcon type={sig.type} />
                          {sig.label}
                        </span>
                      ))}
                    </div>
                  )}

                  <p className="mt-1.5 line-clamp-2 text-xs text-[#4E6470]">
                    {meta?.overview || c.transcriptExcerpt}
                  </p>
                </div>
              );
            })}
          </div>

          <div className="grid grid-cols-1 gap-5 md:grid-cols-12">
            {activeClip && (
              <div className="flex min-w-0 flex-col items-center rounded-2xl border border-[#E5EAEF] bg-white p-5 md:col-span-6">
                {mediaMissingExternal && (
                  <div className="mb-3 w-full rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                    External drive disconnected. Preview &amp; MP4 rendering require reconnecting the drive.
                  </div>
                )}
                <div className="mb-3 flex w-full items-center justify-between gap-2">
                  {renaming ? (
                    <div className="flex flex-1 items-center gap-1.5">
                      <input
                        type="text"
                        value={titleDraft}
                        onChange={(e) => setTitleDraft(e.target.value)}
                        onKeyDown={(e) => e.key === "Enter" && void handleRename()}
                        onBlur={() => void handleRename()}
                        aria-label="Clip title"
                        className="flex-1 rounded-lg border border-[#D5E1E6] bg-white px-2.5 py-1 text-xs text-[#0D1F28]"
                      />
                      <button
                        type="button"
                        onClick={handleRename}
                        className="rounded-full bg-[#002A3C] px-3 py-1 text-xs font-medium text-white"
                      >
                        Save
                      </button>
                    </div>
                  ) : (
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <h4 className="truncate text-sm font-semibold text-[#0D1F28]">{activeClip.title}</h4>
                      <button
                        type="button"
                        onClick={() => setRenaming(true)}
                        aria-label="Rename clip"
                        title="Rename clip"
                        className="text-[#70848F] hover:text-[#0D1F28]"
                      >
                        <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        disabled={duplicatingId === activeClip.id}
                        onClick={() => void handleDuplicateClip(activeClip)}
                        aria-label="Duplicate clip"
                        title="Duplicate clip (e.g. for another aspect ratio)"
                        className="text-[#70848F] hover:text-[#002A3C] disabled:opacity-50"
                      >
                        {duplicatingId === activeClip.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  )}
                  <span className="font-mono text-xs text-[#4E6470]">
                    {Math.max(1, Math.round((activeClip.endMs - activeClip.startMs) / 1000))}s
                  </span>
                </div>

                <div
                  className={`relative overflow-hidden rounded-[22px] border border-[#D5E1E6] bg-[#0B1418] ${frameAspectCls}`}
                >
                  {isVideo ? (
                    <video
                      ref={videoRef}
                      src={mediaUrl}
                      playsInline
                      onEnded={() => setIsPlaying(false)}
                      className={
                        currentFrameTransform.enabled
                          ? `absolute max-w-none max-h-none ${
                              isPlaying ? "" : "transition-[left,top,width,height] duration-150"
                            }`
                          : `h-full w-full object-cover ${
                              isPlaying ? "" : "transition-[object-position] duration-150"
                            }`
                      }
                      style={
                        currentFrameTransform.enabled
                          ? {
                              width: `${currentFrameTransform.widthPct}%`,
                              height: `${currentFrameTransform.heightPct}%`,
                              left: `${currentFrameTransform.leftPct}%`,
                              top: `${currentFrameTransform.topPct}%`,
                            }
                          : { objectPosition: "50% 45%" }
                      }
                    />
                  ) : (
                    <div className="flex h-full w-full flex-col items-center justify-center bg-[#1D3519] p-6 text-center">
                      <video ref={videoRef} src={mediaUrl} className="hidden" />
                      <img src="/brand/garden/logo-mark-vine.png" alt="Garden Church" className="h-12 w-12 object-contain" />
                      <p className="mt-3 text-xs font-medium text-white/80">Audio Preview</p>
                    </div>
                  )}

                  {style.showWatermark && (
                    <img
                      src="/brand/garden/logo-mark-light.png"
                      alt=""
                      className={`pointer-events-none absolute h-6 w-6 object-contain opacity-80 ${
                        style.watermarkPosition === "top-left"
                          ? "left-3 top-3"
                          : style.watermarkPosition === "bottom-right"
                            ? "bottom-3 right-3"
                            : "right-3 top-3"
                      }`}
                    />
                  )}

                  {captionsVisible && activeChunk.length > 0 && (
                    <div
                      className={`pointer-events-none absolute inset-x-3 flex justify-center ${
                        style.position === "top"
                          ? "top-10"
                          : style.position === "bottom"
                            ? "bottom-12"
                            : "top-1/2 -translate-y-1/2"
                      }`}
                    >
                      <div
                        className={`max-w-full rounded-xl px-3 py-1.5 text-center font-bold leading-tight ${
                          style.uppercase ? "uppercase" : ""
                        } ${
                          style.captionSize === "small"
                            ? "text-sm"
                            : style.captionSize === "large"
                              ? "text-xl"
                              : "text-base"
                        }`}
                        style={{
                          fontFamily: activeFont.fontFamilyCss,
                          backgroundColor:
                            style.backgroundStyle === "background"
                              ? style.backgroundColorHex
                              : "transparent",
                          textShadow:
                            style.backgroundStyle === "border"
                              ? `0 0 8px ${style.backgroundColorHex}, 0 2px 6px rgba(0,0,0,0.9)`
                              : style.backgroundStyle === "none"
                                ? "0 2px 8px rgba(0,0,0,0.95)"
                                : "none",
                          WebkitTextStroke:
                            style.backgroundStyle === "border"
                              ? `1px ${style.backgroundColorHex}`
                              : undefined,
                        }}
                      >
                        {activeChunk.map((w) => {
                          const activeWord =
                            style.highlights && playTimeSec >= w.start && playTimeSec <= w.end;
                          return (
                            <span
                              key={w.id}
                              className="mx-0.5 inline-block transition-colors duration-75"
                              style={{ color: activeWord ? style.highlightColorHex : style.colorHex }}
                            >
                              {w.word}
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={togglePlay}
                    aria-label={isPlaying ? "Pause clip" : "Play clip"}
                    className="absolute bottom-3 left-3 flex h-9 w-9 items-center justify-center rounded-full bg-black/60 text-white hover:bg-[#002A3C]"
                  >
                    {isPlaying ? (
                      <Pause className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <Play className="h-4 w-4" aria-hidden="true" />
                    )}
                  </button>
                </div>

                {/* High-level Clip Overview & Position Details */}
                {activeClip.metadata && (
                  <div className="mt-4 w-full rounded-xl border border-[#E5EAEF] bg-[#FAFBFD] p-3.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-[#0D1F28]">
                        {activeClip.metadata.positionSection} ({activeClip.metadata.positionPercent}% through video)
                      </span>
                      <span className="font-mono text-[11px] text-[#4E6470]">
                        {fmtMs(activeClip.startMs)} – {fmtMs(activeClip.endMs)}
                      </span>
                    </div>
                    <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[#E5EAEF]">
                      <div
                        className="h-full rounded-full bg-[#1D3519]"
                        style={{
                          marginLeft: `${Math.max(
                            0,
                            Math.min(97, (activeClip.startMs / (totalTimelineSec * 1000)) * 100)
                          )}%`,
                          width: `${Math.max(
                            3,
                            ((activeClip.endMs - activeClip.startMs) / (totalTimelineSec * 1000)) * 100
                          )}%`,
                        }}
                      />
                    </div>

                    <div className="mt-2.5 flex flex-wrap gap-1.5 text-[11px]">
                      <span className="rounded-md border border-[#E5EAEF] bg-white px-2 py-0.5 text-[#0D1F28]">
                        <strong className="font-semibold">Topic:</strong> {activeClip.metadata.topic}
                      </span>
                      <span className="rounded-md border border-[#E5EAEF] bg-white px-2 py-0.5 text-[#0D1F28]">
                        <strong className="font-semibold">Theme:</strong> {activeClip.metadata.theme}
                      </span>
                    </div>

                    <p className="mt-2 leading-relaxed text-[#0D1F28]">
                      {activeClip.metadata.overview}
                    </p>
                    {activeClip.metadata.whyClippable && (
                      <p className="mt-1 text-[11px] text-[#4E6470]">
                        <strong className="font-medium text-[#1D3519]">Why clippable:</strong>{" "}
                        {activeClip.metadata.whyClippable}
                      </p>
                    )}

                    {activeClip.metadata.signals && activeClip.metadata.signals.length > 0 && (
                      <div className="mt-2.5 flex flex-wrap gap-1.5">
                        {activeClip.metadata.signals.map((sig, idx) =>
                          typeof sig.timestampSec === "number" ? (
                            <button
                              key={`${sig.type}-${idx}`}
                              type="button"
                              onClick={() =>
                                seekActiveClipTo(
                                  Math.max(activeClip.startMs / 1000, sig.timestampSec! - 2)
                                )
                              }
                              className="inline-flex items-center gap-1 rounded-full border border-[#D5E1E6] bg-white px-2.5 py-0.5 text-[11px] font-medium text-[#0D1F28] hover:bg-[#EBF4F7]"
                            >
                              <SignalIcon type={sig.type} />
                              Jump to {sig.label} ({fmtClockSec(sig.timestampSec)})
                            </button>
                          ) : (
                            <span
                              key={`${sig.type}-${idx}`}
                              className="inline-flex items-center gap-1 rounded-full border border-[#E5EAEF] bg-white px-2.5 py-0.5 text-[11px] font-medium text-[#4E6470]"
                            >
                              <SignalIcon type={sig.type} />
                              {sig.label}
                            </span>
                          )
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* Inline Caption Word Editor */}
                <div className="mt-4 w-full">
                  <button
                    type="button"
                    onClick={() => setShowWordEditor((v) => !v)}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-full border border-[#D5E1E6] bg-[#FAFBFD] py-1.5 text-xs font-medium text-[#0D1F28] hover:bg-[#F3F5F7]"
                  >
                    <Type className="h-3.5 w-3.5 text-[#4E6470]" aria-hidden="true" />
                    {showWordEditor ? "Hide caption text editor" : "Edit caption words"}
                  </button>

                  {showWordEditor && (
                    <div className="mt-2.5 rounded-xl border border-[#E5EAEF] bg-[#FAFBFD] p-3">
                      <p className="mb-2 text-[11px] text-[#4E6470]">
                        Click any word to fix spelling before exporting your MP4:
                      </p>
                      <div className="flex max-h-28 flex-wrap gap-1 overflow-y-auto text-xs">
                        {clipWords.map((w, idxInClip) => {
                          const segWords = segments[w.segIdx]?.words || [];
                          const isSelected =
                            editingWord?.segIdx === w.segIdx && editingWord?.wordIdx === w.wordIdx;
                          return (
                            <button
                              key={`${w.id}-${idxInClip}`}
                              type="button"
                              onClick={() =>
                                setEditingWord({
                                  segIdx: w.segIdx,
                                  wordIdx: w.wordIdx,
                                  value: w.word,
                                  startSec: w.start,
                                  endSec: w.end,
                                  hasPrev: w.wordIdx > 0,
                                  hasNext: w.wordIdx < segWords.length - 1,
                                  segWordCount: segWords.length,
                                })
                              }
                              className={`rounded border px-1.5 py-0.5 text-[#0D1F28] transition ${
                                isSelected
                                  ? "border-[#002A3C] bg-[#EBF4F7] font-semibold"
                                  : "border-[#E5EAEF] bg-white hover:border-[#002A3C]"
                              }`}
                            >
                              {w.word}
                            </button>
                          );
                        })}
                      </div>
                      {editingWord && (
                        <div className="mt-2.5 space-y-2 rounded-xl border border-[#D5E1E6] bg-white p-2.5 text-xs">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <input
                              type="text"
                              value={editingWord.value}
                              onChange={(e) =>
                                setEditingWord({ ...editingWord, value: e.target.value })
                              }
                              onKeyDown={(e) => {
                                if (e.key === "Enter") void handleWordAction("update");
                                if (e.key === "Escape") setEditingWord(null);
                              }}
                              aria-label="Edit caption word"
                              className="min-w-[140px] flex-1 rounded-lg border border-[#D5E1E6] bg-[#FAFBFD] px-2.5 py-1 text-xs text-[#0D1F28] focus:bg-white focus:outline-none"
                            />
                            <button
                              type="button"
                              onClick={() =>
                                seekActiveClipTo(
                                  Math.max(activeClip.startMs / 1000, editingWord.startSec - 0.15)
                                )
                              }
                              title="Preview word in video"
                              className="inline-flex items-center gap-1 rounded-full border border-[#D5E1E6] bg-white px-2.5 py-1 text-[11px] font-medium text-[#0D1F28] hover:bg-[#F3F5F7]"
                            >
                              <Play className="h-3 w-3" aria-hidden="true" />
                              Preview
                            </button>
                            <button
                              type="button"
                              disabled={savingWord}
                              onClick={() => void handleWordAction("update")}
                              className="rounded-full bg-[#002A3C] px-3 py-1 text-[11px] font-medium text-white hover:bg-[#0B435B] disabled:opacity-60"
                            >
                              {savingWord ? "..." : "Save"}
                            </button>
                          </div>

                          <div className="grid grid-cols-2 gap-2">
                            <div className="flex items-center gap-1">
                              <span className="text-[10px] font-medium text-[#4E6470]">Start</span>
                              <button
                                type="button"
                                onClick={() =>
                                  setEditingWord({
                                    ...editingWord,
                                    startSec: Math.max(0, Number((editingWord.startSec - 0.1).toFixed(2))),
                                  })
                                }
                                className="rounded border border-[#E5EAEF] bg-[#FAFBFD] px-1.5 py-0.5 text-[10px] hover:bg-[#F3F5F7]"
                              >
                                -0.1
                              </button>
                              <input
                                type="number"
                                step={0.05}
                                min={0}
                                value={editingWord.startSec}
                                onChange={(e) => {
                                  const v = Number(e.target.value);
                                  if (Number.isFinite(v) && v >= 0) {
                                    setEditingWord({ ...editingWord, startSec: v });
                                  }
                                }}
                                aria-label="Word start time in seconds"
                                className="w-16 rounded border border-[#E5EAEF] bg-[#FAFBFD] px-1.5 py-0.5 font-mono text-[11px] text-[#0D1F28]"
                              />
                              <button
                                type="button"
                                onClick={() =>
                                  setEditingWord({
                                    ...editingWord,
                                    startSec: Number(
                                      Math.min(
                                        editingWord.endSec - 0.05,
                                        editingWord.startSec + 0.1
                                      ).toFixed(2)
                                    ),
                                  })
                                }
                                className="rounded border border-[#E5EAEF] bg-[#FAFBFD] px-1.5 py-0.5 text-[10px] hover:bg-[#F3F5F7]"
                              >
                                +0.1
                              </button>
                            </div>

                            <div className="flex items-center gap-1">
                              <span className="text-[10px] font-medium text-[#4E6470]">End</span>
                              <button
                                type="button"
                                onClick={() =>
                                  setEditingWord({
                                    ...editingWord,
                                    endSec: Number(
                                      Math.max(
                                        editingWord.startSec + 0.05,
                                        editingWord.endSec - 0.1
                                      ).toFixed(2)
                                    ),
                                  })
                                }
                                className="rounded border border-[#E5EAEF] bg-[#FAFBFD] px-1.5 py-0.5 text-[10px] hover:bg-[#F3F5F7]"
                              >
                                -0.1
                              </button>
                              <input
                                type="number"
                                step={0.05}
                                min={0.05}
                                value={editingWord.endSec}
                                onChange={(e) => {
                                  const v = Number(e.target.value);
                                  if (Number.isFinite(v) && v > editingWord.startSec) {
                                    setEditingWord({ ...editingWord, endSec: v });
                                  }
                                }}
                                aria-label="Word end time in seconds"
                                className="w-16 rounded border border-[#E5EAEF] bg-[#FAFBFD] px-1.5 py-0.5 font-mono text-[11px] text-[#0D1F28]"
                              />
                              <button
                                type="button"
                                onClick={() =>
                                  setEditingWord({
                                    ...editingWord,
                                    endSec: Number((editingWord.endSec + 0.1).toFixed(2)),
                                  })
                                }
                                className="rounded border border-[#E5EAEF] bg-[#FAFBFD] px-1.5 py-0.5 text-[10px] hover:bg-[#F3F5F7]"
                              >
                                +0.1
                              </button>
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#EDF1F4] pt-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <button
                                type="button"
                                disabled={
                                  savingWord || editingWord.value.trim().split(/\s+/).filter(Boolean).length < 2
                                }
                                onClick={() => void handleWordAction("split")}
                                title="Type a space between words above, then click Split"
                                className="inline-flex items-center gap-1 rounded-full border border-[#D5E1E6] bg-[#FAFBFD] px-2.5 py-1 text-[10px] font-medium text-[#0D1F28] hover:bg-[#F3F5F7] disabled:opacity-45"
                              >
                                <Scissors className="h-3 w-3" aria-hidden="true" />
                                Split
                              </button>
                              {editingWord.hasPrev && (
                                <button
                                  type="button"
                                  disabled={savingWord}
                                  onClick={() => void handleWordAction("merge_prev")}
                                  className="inline-flex items-center gap-1 rounded-full border border-[#D5E1E6] bg-[#FAFBFD] px-2.5 py-1 text-[10px] font-medium text-[#0D1F28] hover:bg-[#F3F5F7] disabled:opacity-45"
                                >
                                  <Merge className="h-3 w-3" aria-hidden="true" />
                                  Merge Prev
                                </button>
                              )}
                              {editingWord.hasNext && (
                                <button
                                  type="button"
                                  disabled={savingWord}
                                  onClick={() => void handleWordAction("merge_next")}
                                  className="inline-flex items-center gap-1 rounded-full border border-[#D5E1E6] bg-[#FAFBFD] px-2.5 py-1 text-[10px] font-medium text-[#0D1F28] hover:bg-[#F3F5F7] disabled:opacity-45"
                                >
                                  <Merge className="h-3 w-3" aria-hidden="true" />
                                  Merge Next
                                </button>
                              )}
                              {(editingWord.hasPrev || editingWord.hasNext) && (
                                <label className="inline-flex cursor-pointer items-center gap-1 text-[10px] text-[#4E6470]">
                                  <input
                                    type="checkbox"
                                    checked={joinNoSpace}
                                    onChange={(e) => setJoinNoSpace(e.target.checked)}
                                    className="accent-[#1D3519]"
                                  />
                                  No space
                                </label>
                              )}
                            </div>
                            <div className="flex items-center gap-1.5">
                              {editingWord.segWordCount > 1 && (
                                <button
                                  type="button"
                                  disabled={savingWord}
                                  onClick={() => void handleWordAction("delete")}
                                  className="rounded-full border border-rose-200 bg-rose-50 px-2.5 py-1 text-[10px] font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                                >
                                  Delete
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => setEditingWord(null)}
                                className="rounded-full px-2 py-1 text-[10px] text-[#4E6470] hover:text-[#0D1F28]"
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <WaveformScrubber
                  sermonId={sermonId}
                  durationSec={durationSec}
                  startMs={activeClip.startMs}
                  endMs={activeClip.endMs}
                  playTimeSec={playTimeSec}
                  segments={segments}
                  onSeek={(sec) => {
                    if (videoRef.current) videoRef.current.currentTime = sec;
                    setPlayTimeSec(sec);
                  }}
                  onChangeRange={(sMs, eMs) => void handleTrimRange(sMs, eMs)}
                />

                <div className="mt-3 grid w-full grid-cols-2 gap-2.5 text-xs">
                  <div>
                    <label htmlFor="clip-start-sec" className="block text-[11px] font-medium text-[#4E6470]">
                      Start (sec)
                    </label>
                    <input
                      id="clip-start-sec"
                      type="number"
                      min={0}
                      max={Math.max(0, durationSec - 1)}
                      step={0.5}
                      value={startDraft}
                      onChange={(e) => setStartDraft(e.target.value)}
                      onBlur={async () => {
                        const nextMs = Math.max(0, Math.round(Number(startDraft) * 1000));
                        if (!Number.isNaN(nextMs) && nextMs < activeClip.endMs - 1000) {
                          await handleTrimRange(nextMs, activeClip.endMs);
                        }
                      }}
                      className="mt-1 w-full rounded-xl border border-transparent bg-[#F3F5F7] px-2.5 py-1.5 text-[#0D1F28] focus:border-[#D5E1E6] focus:bg-white focus:outline-none"
                    />
                  </div>
                  <div>
                    <label htmlFor="clip-end-sec" className="block text-[11px] font-medium text-[#4E6470]">
                      End (sec)
                    </label>
                    <input
                      id="clip-end-sec"
                      type="number"
                      min={1}
                      max={Math.max(10, durationSec)}
                      step={0.5}
                      value={endDraft}
                      onChange={(e) => setEndDraft(e.target.value)}
                      onBlur={async () => {
                        const nextMs = Math.max(
                          activeClip.startMs + 1000,
                          Math.round(Number(endDraft) * 1000)
                        );
                        if (!Number.isNaN(nextMs)) {
                          await handleTrimRange(activeClip.startMs, nextMs);
                        }
                      }}
                      className="mt-1 w-full rounded-xl border border-transparent bg-[#F3F5F7] px-2.5 py-1.5 text-[#0D1F28] focus:border-[#D5E1E6] focus:bg-white focus:outline-none"
                    />
                  </div>
                </div>

                <div className="mt-4 grid w-full grid-cols-1 gap-2 sm:grid-cols-3">
                  <button
                    type="button"
                    disabled={
                      renderingId === activeClip.id ||
                      activeClip.renderStatus === "rendering" ||
                      activeClip.renderStatus === "queued"
                    }
                    onClick={handleRenderAndDownload}
                    className="flex items-center justify-center gap-2 rounded-full bg-[#002A3C] py-2.5 text-xs font-medium text-white transition hover:bg-[#0B435B] disabled:opacity-60"
                  >
                    {renderingId === activeClip.id || activeClip.renderStatus === "rendering" ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                        Rendering...
                      </>
                    ) : activeClip.renderStatus === "completed" && activeClip.renderedPath ? (
                      <>
                        <Download className="h-4 w-4" aria-hidden="true" />
                        Download MP4
                      </>
                    ) : (
                      <>
                        <Download className="h-4 w-4" aria-hidden="true" />
                        Export MP4
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    disabled={
                      queueingIds.has(activeClip.id) ||
                      activeClip.renderStatus === "rendering" ||
                      activeClip.renderStatus === "queued" ||
                      (activeClip.renderStatus === "completed" && Boolean(activeClip.renderedPath))
                    }
                    onClick={() => void handleQueueRender(activeClip.id)}
                    title="Render in background while you continue editing other clips"
                    className="flex items-center justify-center gap-1.5 rounded-full border border-[#D5E1E6] bg-[#EBF4F7] py-2.5 text-xs font-medium text-[#002A3C] transition hover:bg-[#DDECF1] disabled:opacity-50"
                  >
                    {queueingIds.has(activeClip.id) || activeClip.renderStatus === "queued" ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                        Queued
                      </>
                    ) : (
                      <>
                        <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                        Queue Render
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    disabled={coverLoading}
                    onClick={handleDownloadCover}
                    className="flex items-center justify-center gap-2 rounded-full border border-[#D5E1E6] bg-white py-2.5 text-xs font-medium text-[#0D1F28] transition hover:bg-[#F3F5F7] disabled:opacity-60"
                  >
                    {coverLoading ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                        Building cover...
                      </>
                    ) : (
                      <>
                        <ImageIcon className="h-4 w-4 text-[#1D3519]" aria-hidden="true" />
                        Cover JPG
                      </>
                    )}
                  </button>
                </div>

                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    {(() => {
                      const badge = getClipRenderBadge(activeClip);
                      if (!badge) return null;
                      return (
                        <span
                          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${badge.tone}`}
                        >
                          {badge.spinning ? (
                            <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                          ) : activeClip.renderStatus === "completed" ? (
                            <Check className="h-3 w-3" aria-hidden="true" />
                          ) : activeClip.renderStatus === "error" ||
                            (activeClip.renderStatus === "pending" && activeClip.renderedPath) ? (
                            <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                          ) : null}
                          {activeClip.renderStatus === "completed" ? "MP4 saved locally" : badge.label}
                        </span>
                      );
                    })()}
                    {activeClip.renderStatus === "completed" && activeClip.renderedPath && (
                      <button
                        type="button"
                        onClick={() => void revealPathInFinder(activeClip.renderedPath!)}
                        className="inline-flex items-center gap-1 text-xs font-medium text-[#002A3C] hover:underline"
                      >
                        <FolderOpen className="h-3 w-3" aria-hidden="true" />
                        Reveal MP4
                      </button>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <span className="text-[11px] text-[#70848F]">Clip captions:</span>
                    <button
                      type="button"
                      disabled={clipWords.length === 0 && !activeClip.transcriptExcerpt.trim()}
                      onClick={() => void handleDownloadClipCaptions("srt")}
                      title="Export clip .SRT shifted to 00:00"
                      className="inline-flex items-center gap-1 rounded-full border border-[#D5E1E6] bg-white px-2.5 py-0.5 text-[11px] font-medium text-[#0D1F28] hover:bg-[#F3F5F7] disabled:opacity-45"
                    >
                      <Download className="h-3 w-3 text-[#4E6470]" aria-hidden="true" />
                      .SRT
                    </button>
                    <button
                      type="button"
                      disabled={clipWords.length === 0 && !activeClip.transcriptExcerpt.trim()}
                      onClick={() => void handleDownloadClipCaptions("vtt")}
                      title="Export clip .VTT shifted to 00:00"
                      className="inline-flex items-center gap-1 rounded-full border border-[#D5E1E6] bg-white px-2.5 py-0.5 text-[11px] font-medium text-[#0D1F28] hover:bg-[#F3F5F7] disabled:opacity-45"
                    >
                      <Download className="h-3 w-3 text-[#4E6470]" aria-hidden="true" />
                      .VTT
                    </button>
                  </div>
                </div>

                {(lastRenderError || (activeClip.renderStatus === "error" && activeClip.renderError)) && (
                  <div
                    role="alert"
                    className="mt-2.5 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
                  >
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600" aria-hidden="true" />
                      <div className="min-w-0 flex-1 space-y-1">
                        <p className="font-medium leading-snug">
                          {lastRenderError?.error || activeClip.renderError}
                        </p>
                        {lastRenderError?.detail &&
                          lastRenderError.detail !== lastRenderError.error && (
                            <p className="break-words font-mono text-[10px] leading-relaxed text-rose-700/90">
                              {lastRenderError.detail}
                            </p>
                          )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            {activeClip && (
              <div className="min-w-0 space-y-4 rounded-2xl border border-[#E5EAEF] bg-white p-5 md:col-span-6">
                <div className="flex items-center justify-between">
                  <h4 className="text-sm font-semibold text-[#0D1F28]">Overlay &amp; Caption Studio</h4>
                  {savingStyle && <span className="text-xs text-[#4E6470]">Saving...</span>}
                </div>

                {/* Overlay Color Theme (Garden Church default first, decoupled from font) */}
                <div>
                  <p className="mb-2 text-xs font-medium text-[#4E6470]">
                    Overlay Color Theme (Garden Church default)
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {OVERLAY_COLOR_THEMES.map((theme) => {
                      const active =
                        style.backgroundColorHex.toLowerCase() ===
                          theme.backgroundColorHex.toLowerCase() &&
                        style.highlightColorHex.toLowerCase() ===
                          theme.highlightColorHex.toLowerCase() &&
                        style.backgroundStyle === theme.backgroundStyle;
                      return (
                        <button
                          key={theme.id}
                          type="button"
                          onClick={() =>
                            persistStyle({
                              ...style,
                              colorHex: theme.colorHex,
                              backgroundStyle: theme.backgroundStyle,
                              backgroundColorHex: theme.backgroundColorHex,
                              highlights: theme.highlights,
                              highlightColorHex: theme.highlightColorHex,
                            })
                          }
                          className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium transition ${
                            active
                              ? "border-[#1D3519] bg-[#F4F2E6] text-[#1D3519]"
                              : "border-[#E5EAEF] bg-[#FAFBFD] text-[#0D1F28] hover:bg-[#F3F5F7]"
                          }`}
                        >
                          <span className="flex items-center gap-0.5">
                            <span
                              className="h-3 w-3 rounded-full border border-black/15"
                              style={{ backgroundColor: theme.backgroundColorHex }}
                            />
                            <span
                              className="h-3 w-3 rounded-full border border-black/15"
                              style={{ backgroundColor: theme.highlightColorHex }}
                            />
                          </span>
                          {theme.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Distinct Working Font Picker (decoupled from colors!) */}
                <div>
                  <p className="mb-2 text-xs font-medium text-[#4E6470]">
                    Caption Font (each preview uses its real typeface)
                  </p>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                    {FONT_OPTIONS.map((fontOpt) => {
                      const selected = style.typography === fontOpt.id;
                      return (
                        <button
                          key={fontOpt.id}
                          type="button"
                          onClick={() =>
                            persistStyle({
                              ...style,
                              typography: fontOpt.id,
                            })
                          }
                          className={`rounded-xl border px-2.5 py-2 text-left transition ${
                            selected
                              ? "border-[#1D3519] bg-[#F4F2E6]/70 text-[#1D3519]"
                              : "border-[#E5EAEF] bg-[#FAFBFD] text-[#0D1F28] hover:bg-[#F3F5F7]"
                          }`}
                        >
                          <span
                            className="block truncate text-sm font-bold leading-snug"
                            style={{ fontFamily: fontOpt.fontFamilyCss }}
                          >
                            {fontOpt.label}
                          </span>
                          <span className="block text-[10px] text-[#70848F]">
                            {fontOpt.category}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Aspect, Position & Size */}
                <div className="grid grid-cols-3 gap-2 text-xs">
                  <div>
                    <label htmlFor="clip-aspect" className="block text-[11px] font-medium text-[#4E6470]">
                      Aspect
                    </label>
                    <select
                      id="clip-aspect"
                      value={style.aspectRatio}
                      onChange={(e) =>
                        persistStyle({ ...style, aspectRatio: e.target.value as AspectRatio })
                      }
                      className="mt-1 w-full rounded-xl border border-transparent bg-[#F3F5F7] px-2.5 py-2 text-[#0D1F28]"
                    >
                      <option value="9:16">9:16 Reel</option>
                      <option value="1:1">1:1 Square</option>
                      <option value="16:9">16:9 Wide</option>
                    </select>
                  </div>
                  <div>
                    <label htmlFor="clip-position" className="block text-[11px] font-medium text-[#4E6470]">
                      Position
                    </label>
                    <select
                      id="clip-position"
                      value={style.position}
                      onChange={(e) =>
                        persistStyle({ ...style, position: e.target.value as CaptionPosition })
                      }
                      className="mt-1 w-full rounded-xl border border-transparent bg-[#F3F5F7] px-2.5 py-2 text-[#0D1F28]"
                    >
                      <option value="top">Top</option>
                      <option value="mid">Middle</option>
                      <option value="bottom">Bottom</option>
                    </select>
                  </div>
                  <div>
                    <label htmlFor="clip-size" className="block text-[11px] font-medium text-[#4E6470]">
                      Size
                    </label>
                    <select
                      id="clip-size"
                      value={style.captionSize}
                      onChange={(e) =>
                        persistStyle({ ...style, captionSize: e.target.value as CaptionSize })
                      }
                      className="mt-1 w-full rounded-xl border border-transparent bg-[#F3F5F7] px-2.5 py-2 text-[#0D1F28]"
                    >
                      <option value="small">Small</option>
                      <option value="medium">Medium</option>
                      <option value="large">Large</option>
                    </select>
                  </div>
                </div>

                {/* Intuitive Switches */}
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <ToggleRow
                    label="Show Captions"
                    hint="Overlay text on clip"
                    checked={captionsVisible}
                    onChange={(v) => persistStyle({ ...style, showCaptions: v })}
                  />
                  <ToggleRow
                    label="ALL CAPS"
                    hint="Uppercase text"
                    checked={Boolean(style.uppercase)}
                    onChange={(v) => persistStyle({ ...style, uppercase: v })}
                  />
                  <ToggleRow
                    label="Word Highlight"
                    hint="Karaoke word sweep"
                    checked={style.highlights}
                    onChange={(v) => persistStyle({ ...style, highlights: v })}
                  />
                  <ToggleRow
                    label="Face Framing"
                    hint="Follow speaker & natural zoom"
                    checked={style.facialTracking}
                    onChange={(v) => persistStyle({ ...style, facialTracking: v })}
                  />
                  <ToggleRow
                    label="Church Watermark"
                    hint="Subtle corner Garden mark"
                    checked={Boolean(style.showWatermark)}
                    onChange={(v) => persistStyle({ ...style, showWatermark: v })}
                  />
                  <ToggleRow
                    label="2s Garden Outro"
                    hint="Append church bumper card"
                    checked={Boolean(style.showOutroBumper)}
                    onChange={(v) => persistStyle({ ...style, showOutroBumper: v })}
                  />
                </div>

                {style.facialTracking && isVideo && !mediaMissingExternal && activeClip && (
                  <div className="space-y-2 rounded-xl border border-[#EDF1F4] bg-[#FAFBFD] p-3 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-medium text-[#0D1F28]">
                          Fixed-camera speaker tracking
                        </p>
                        <p className="text-[11px] text-[#4E6470]">
                          {(() => {
                            const mode =
                              activeClip.clipTrack?.trackingMode ||
                              style.trackingMode ||
                              "auto";
                            const zoom =
                              activeClip.clipTrack?.zoomLevel || style.zoomLevel || "auto";
                            const modeLabel =
                              mode === "target"
                                ? "Following selected speaker"
                                : mode === "fixed"
                                ? "Locked on chosen spot"
                                : "Auto active speaker";
                            const zoomLabel =
                              zoom === "closer"
                                ? "Closer zoom"
                                : zoom === "off"
                                ? "Zoom off (1.0x)"
                                : "Natural dynamic zoom";
                            return `${modeLabel} · ${zoomLabel}`;
                          })()}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={openTrackModal}
                          className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[#1D3519] px-3 py-1 text-[11px] font-medium text-white hover:bg-[#274622]"
                        >
                          <Crosshair className="h-3 w-3" aria-hidden="true" />
                          Pick speaker / Adjust tracking
                        </button>
                        <button
                          type="button"
                          disabled={retracking}
                          onClick={() => void handleRetrackSpeaker()}
                          title="Re-scan entire video with multi-person auto speaker tracking"
                          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[#D5E1E6] bg-white px-2.5 py-1 text-[11px] font-medium text-[#002A3C] hover:bg-[#F3F5F7] disabled:opacity-60"
                        >
                          {retracking ? (
                            <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                          ) : (
                            <RefreshCw className="h-3 w-3" aria-hidden="true" />
                          )}
                          {retracking ? "Tracking..." : "Re-scan all"}
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {style.showWatermark && (
                  <div className="flex items-center justify-between gap-2 rounded-xl border border-[#EDF1F4] bg-[#FAFBFD] px-3 py-2 text-xs">
                    <span className="font-medium text-[#4E6470]">Watermark corner</span>
                    <select
                      aria-label="Watermark corner"
                      value={style.watermarkPosition || "top-right"}
                      onChange={(e) =>
                        persistStyle({
                          ...style,
                          watermarkPosition: e.target.value as WatermarkPosition,
                        })
                      }
                      className="rounded-lg border border-[#E5EAEF] bg-white px-2.5 py-1 text-xs text-[#0D1F28]"
                    >
                      <option value="top-right">Top Right</option>
                      <option value="top-left">Top Left</option>
                      <option value="bottom-right">Bottom Right</option>
                    </select>
                  </div>
                )}

                {/* Collapsible Custom Colors & Box Style */}
                <div className="rounded-xl border border-[#EDF1F4] bg-[#FAFBFD]">
                  <button
                    type="button"
                    onClick={() => setShowCustomColors((v) => !v)}
                    className="flex w-full items-center justify-between px-3.5 py-2.5 text-xs font-medium text-[#0D1F28]"
                  >
                    <span>Custom colors &amp; box style</span>
                    {showCustomColors ? (
                      <ChevronUp className="h-3.5 w-3.5 text-[#4E6470]" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="h-3.5 w-3.5 text-[#4E6470]" aria-hidden="true" />
                    )}
                  </button>

                  {showCustomColors && (
                    <div className="space-y-3 border-t border-[#EDF1F4] px-3.5 py-3">
                      <div className="grid grid-cols-2 gap-2.5 text-xs sm:grid-cols-4">
                        <div>
                          <label htmlFor="clip-text-color" className="block text-[11px] font-medium text-[#4E6470]">
                            Text
                          </label>
                          <input
                            id="clip-text-color"
                            type="color"
                            value={style.colorHex}
                            onChange={(e) => persistStyle({ ...style, colorHex: e.target.value })}
                            className="mt-1 h-8 w-full cursor-pointer rounded-lg border border-[#E5EAEF] bg-white p-0.5"
                          />
                        </div>
                        <div>
                          <label htmlFor="clip-bg-style" className="block truncate text-[11px] font-medium text-[#4E6470]">
                            Box style
                          </label>
                          <select
                            id="clip-bg-style"
                            value={style.backgroundStyle}
                            onChange={(e) =>
                              persistStyle({ ...style, backgroundStyle: e.target.value as CaptionBgStyle })
                            }
                            className="mt-1 h-8 w-full rounded-lg border border-[#E5EAEF] bg-white px-2 text-[#0D1F28]"
                          >
                            <option value="background">Fill Box</option>
                            <option value="border">Outline</option>
                            <option value="none">Shadow Only</option>
                          </select>
                        </div>
                        <div>
                          <label htmlFor="clip-bg-color" className="block text-[11px] font-medium text-[#4E6470]">
                            Box / Edge
                          </label>
                          <input
                            id="clip-bg-color"
                            type="color"
                            value={style.backgroundColorHex}
                            onChange={(e) =>
                              persistStyle({ ...style, backgroundColorHex: e.target.value })
                            }
                            className="mt-1 h-8 w-full cursor-pointer rounded-lg border border-[#E5EAEF] bg-white p-0.5"
                          />
                        </div>
                        <div>
                          <label htmlFor="clip-highlight-color" className="block text-[11px] font-medium text-[#4E6470]">
                            Highlight
                          </label>
                          <input
                            id="clip-highlight-color"
                            type="color"
                            value={style.highlightColorHex}
                            onChange={(e) =>
                              persistStyle({ ...style, highlightColorHex: e.target.value })
                            }
                            className="mt-1 h-8 w-full cursor-pointer rounded-lg border border-[#E5EAEF] bg-white p-0.5"
                          />
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[11px] font-medium text-[#4E6470]">
                          Garden swatches (highlight)
                        </span>
                        <div className="flex items-center gap-1.5">
                          {GARDEN_SWATCHES.map((sw) => (
                            <button
                              key={sw.hex}
                              type="button"
                              title={sw.label}
                              aria-label={`Set highlight color ${sw.label}`}
                              onClick={() => persistStyle({ ...style, highlightColorHex: sw.hex })}
                              className="h-5 w-5 rounded-full border border-[#D5E1E6]"
                              style={{ backgroundColor: sw.hex }}
                            />
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => persistStyle(style, true)}
                  className="w-full rounded-full border border-[#D5E1E6] bg-white py-2 text-xs font-medium text-[#0D1F28] hover:bg-[#F3F5F7]"
                >
                  Apply style to all clips
                </button>
                {applyToAllMsg && (
                  <p className="text-center text-xs font-medium text-[#002A3C]">{applyToAllMsg}</p>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {createModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="create-custom-clip-title"
        >
          <div className="w-full max-w-md rounded-2xl border border-[#E5EAEF] bg-white p-5 shadow-xl">
            <div className="flex items-center justify-between gap-2 border-b border-[#EDF1F4] pb-3">
              <h3 id="create-custom-clip-title" className="text-base font-semibold text-[#0D1F28]">
                Create Custom Clip
              </h3>
              <button
                type="button"
                onClick={() => setCreateModalOpen(false)}
                aria-label="Close modal"
                className="rounded-full p-1 text-[#70848F] hover:bg-[#F3F5F7] hover:text-[#0D1F28]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="mt-4 space-y-3 text-xs">
              <div>
                <label htmlFor="custom-clip-title" className="block font-medium text-[#4E6470]">
                  Clip Title (optional)
                </label>
                <input
                  id="custom-clip-title"
                  type="text"
                  value={createTitle}
                  onChange={(e) => setCreateTitle(e.target.value)}
                  placeholder="e.g. Opening Illustration or Worship Moment"
                  className="mt-1 w-full rounded-xl border border-[#D5E1E6] bg-[#FAFBFD] px-3 py-2 text-[#0D1F28] focus:border-[#002A3C] focus:bg-white focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <div className="flex items-center justify-between">
                    <label htmlFor="custom-clip-start" className="font-medium text-[#4E6470]">
                      Start (MM:SS or sec)
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        setCreateStartStr(fmtClockSec(Math.floor(playTimeSec)));
                        setDuplicateExisting(null);
                      }}
                      className="text-[11px] font-medium text-[#002A3C] hover:underline"
                    >
                      Use playhead
                    </button>
                  </div>
                  <input
                    id="custom-clip-start"
                    type="text"
                    value={createStartStr}
                    onChange={(e) => {
                      setCreateStartStr(e.target.value);
                      setDuplicateExisting(null);
                    }}
                    className="mt-1 w-full rounded-xl border border-[#D5E1E6] bg-[#FAFBFD] px-3 py-2 font-mono text-[#0D1F28] focus:border-[#002A3C] focus:bg-white focus:outline-none"
                  />
                </div>
                <div>
                  <div className="flex items-center justify-between">
                    <label htmlFor="custom-clip-end" className="font-medium text-[#4E6470]">
                      End (MM:SS or sec)
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        setCreateEndStr(fmtClockSec(Math.ceil(playTimeSec)));
                        setDuplicateExisting(null);
                      }}
                      className="text-[11px] font-medium text-[#002A3C] hover:underline"
                    >
                      Use playhead
                    </button>
                  </div>
                  <input
                    id="custom-clip-end"
                    type="text"
                    value={createEndStr}
                    onChange={(e) => {
                      setCreateEndStr(e.target.value);
                      setDuplicateExisting(null);
                    }}
                    className="mt-1 w-full rounded-xl border border-[#D5E1E6] bg-[#FAFBFD] px-3 py-2 font-mono text-[#0D1F28] focus:border-[#002A3C] focus:bg-white focus:outline-none"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-[#70848F]">Quick length:</span>
                  {[15, 30, 45, 60].map((sec) => (
                    <button
                      key={sec}
                      type="button"
                      onClick={() => {
                        const s = parseTimeInputToSec(createStartStr) ?? 0;
                        const maxDur = Math.max(s + 1, durationSec || s + 60);
                        setCreateEndStr(fmtClockSec(Math.min(maxDur, Math.round(s + sec))));
                        setDuplicateExisting(null);
                      }}
                      className="rounded-full border border-[#D5E1E6] bg-white px-2.5 py-0.5 text-[11px] font-medium text-[#0D1F28] hover:bg-[#F3F5F7]"
                    >
                      +{sec}s
                    </button>
                  ))}
                </div>
                {createParsedPreview.valid && (
                  <span className="font-mono text-[11px] text-[#4E6470]">
                    {createParsedPreview.durSec}s clip
                  </span>
                )}
              </div>

              <div className="rounded-xl border border-[#EDF1F4] bg-[#FAFBFD] p-3">
                <p className="text-[11px] font-medium text-[#4E6470]">
                  Matched captions in range:
                </p>
                {createParsedPreview.valid ? (
                  createParsedPreview.words ? (
                    <p className="mt-1 line-clamp-3 text-xs leading-relaxed text-[#0D1F28]">
                      {createParsedPreview.words}
                    </p>
                  ) : (
                    <p className="mt-1 text-[11px] text-[#4E6470]">
                      No spoken words in this range — clip will render cleanly without captions (great for music or reaction moments).
                    </p>
                  )
                ) : (
                  <p className="mt-1 text-[11px] text-rose-700">
                    Enter a valid end time after the start time.
                  </p>
                )}
              </div>

              {duplicateExisting && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
                  <p className="font-medium">
                    A clip (&ldquo;{duplicateExisting.title}&rdquo;) already covers this timeframe.
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        onSelectClip(duplicateExisting.id);
                        setCreateModalOpen(false);
                        setDuplicateExisting(null);
                      }}
                      className="rounded-full bg-[#002A3C] px-3 py-1 text-[11px] font-medium text-white"
                    >
                      Open existing
                    </button>
                    <button
                      type="button"
                      disabled={creatingCustom}
                      onClick={() => void handleSubmitCreateClip(true)}
                      className="rounded-full border border-amber-300 bg-white px-3 py-1 text-[11px] font-medium text-amber-900"
                    >
                      Create anyway
                    </button>
                  </div>
                </div>
              )}

              <div className="flex items-center justify-between border-t border-[#EDF1F4] pt-3">
                <button
                  type="button"
                  onClick={() => {
                    setCreateModalOpen(false);
                    onOpenTranscriptTab();
                  }}
                  className="text-[11px] font-medium text-[#002A3C] hover:underline"
                >
                  Or highlight words in Transcript tab
                </button>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setCreateModalOpen(false)}
                    className="rounded-full border border-[#D5E1E6] bg-white px-3.5 py-1.5 text-xs font-medium text-[#0D1F28] hover:bg-[#F3F5F7]"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={creatingCustom || !createParsedPreview.valid}
                    onClick={() => void handleSubmitCreateClip(false)}
                    className="inline-flex items-center gap-1.5 rounded-full bg-[#1D3519] px-4 py-1.5 text-xs font-medium text-white hover:bg-[#274622] disabled:opacity-50"
                  >
                    {creatingCustom && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                    Create clip
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {trackModalOpen && activeClip && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="track-picker-title"
          onClick={() => !savingClipTrack && setTrackModalOpen(false)}
        >
          <div
            className="w-full max-w-3xl overflow-hidden rounded-2xl border border-[#E5EAEF] bg-white shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[#EDF1F4] px-5 py-3.5">
              <div>
                <h4 id="track-picker-title" className="text-sm font-semibold text-[#0D1F28]">
                  Adjust Speaker Tracking &amp; Zoom — {activeClip.title}
                </h4>
                <p className="text-[11px] text-[#4E6470]">
                  Click a detected person or anywhere on the video to tell Ambo who to keep centered in this clip.
                </p>
              </div>
              <button
                type="button"
                disabled={savingClipTrack}
                onClick={() => setTrackModalOpen(false)}
                className="rounded-lg p-1 text-[#70848F] hover:bg-[#F3F5F7] hover:text-[#0D1F28]"
                aria-label="Close speaker picker"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="space-y-4 p-5">
              {/* Full landscape video + interactive click & face overlay */}
              <div className="relative mx-auto aspect-video w-full overflow-hidden rounded-xl border border-[#D5E1E6] bg-black">
                <video
                  ref={trackVideoRef}
                  src={mediaUrl}
                  muted
                  playsInline
                  preload="metadata"
                  onLoadedMetadata={() => {
                    if (trackVideoRef.current) {
                      trackVideoRef.current.currentTime = trackAtSec;
                    }
                  }}
                  className="h-full w-full object-contain"
                />

                {/* Click-anywhere target + visual guides overlay */}
                <div
                  role="button"
                  tabIndex={0}
                  aria-label="Click anywhere on the frame to select tracking target"
                  onClick={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    const x = Math.max(0.02, Math.min(0.98, (e.clientX - rect.left) / rect.width));
                    const y = Math.max(0.02, Math.min(0.98, (e.clientY - rect.top) / rect.height));
                    setTrackFocusDraft({ x, y, tSec: trackAtSec });
                    if (trackModeDraft === "auto") {
                      setTrackModeDraft("target");
                    }
                  }}
                  className="absolute inset-0 cursor-crosshair"
                >
                  {/* Translucent crop framing preview box around selected focus point */}
                  {trackFocusDraft && (() => {
                    const srcRatio =
                      (detectedFrameSize?.width || faceTrack?.width || 16) /
                      Math.max(1, detectedFrameSize?.height || faceTrack?.height || 9);
                    const tgtRatio =
                      style.aspectRatio === "9:16"
                        ? 9 / 16
                        : style.aspectRatio === "1:1"
                        ? 1
                        : 16 / 9;
                    const zoomMul =
                      trackZoomDraft === "closer"
                        ? 1.38
                        : trackZoomDraft === "off"
                        ? 1.0
                        : 1.15;
                    const boxW = Math.min(
                      1,
                      (srcRatio >= tgtRatio ? tgtRatio / srcRatio : 1) / zoomMul
                    );
                    const boxH = Math.min(
                      1,
                      (srcRatio >= tgtRatio ? 1 : srcRatio / tgtRatio) / zoomMul
                    );
                    const leftFrac = Math.max(0, Math.min(1 - boxW, trackFocusDraft.x - boxW / 2));
                    const topFrac = Math.max(0, Math.min(1 - boxH, trackFocusDraft.y - 0.34 * boxH));
                    return (
                      <div
                        className="pointer-events-none absolute rounded-lg border-2 border-dashed border-[#BDD630] bg-[#BDD630]/10 shadow-[0_0_0_9999px_rgba(0,0,0,0.28)] transition-all duration-150"
                        style={{
                          left: `${leftFrac * 100}%`,
                          top: `${topFrac * 100}%`,
                          width: `${boxW * 100}%`,
                          height: `${boxH * 100}%`,
                        }}
                      />
                    );
                  })()}

                  {/* Detected faces */}
                  {detectedFaces.map((face, idx) => {
                    const isSelected =
                      trackFocusDraft &&
                      Math.abs(trackFocusDraft.x - face.cx) < Math.max(face.w * 0.7, 0.06) &&
                      Math.abs(trackFocusDraft.y - face.cy) < Math.max(face.h * 0.7, 0.08);
                    return (
                      <button
                        key={`${idx}-${face.cx.toFixed(3)}`}
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setTrackFocusDraft({ x: face.cx, y: face.cy, tSec: trackAtSec });
                          if (trackModeDraft === "auto") {
                            setTrackModeDraft("target");
                          }
                        }}
                        style={{
                          left: `${face.x * 100}%`,
                          top: `${face.y * 100}%`,
                          width: `${face.w * 100}%`,
                          height: `${face.h * 100}%`,
                        }}
                        className={`absolute rounded-lg border-2 transition ${
                          isSelected
                            ? "border-[#BDD630] bg-[#BDD630]/20 ring-2 ring-[#BDD630]/70"
                            : "border-white/85 bg-white/10 hover:border-[#BDD630]"
                        }`}
                      >
                        <span
                          className={`-top-5 left-0 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold shadow-sm ${
                            isSelected
                              ? "bg-[#BDD630] text-[#1D3519]"
                              : "bg-black/75 text-white"
                          }`}
                          style={{ position: "absolute" }}
                        >
                          Person {idx + 1}
                        </span>
                      </button>
                    );
                  })}

                  {/* Active crosshair pin */}
                  {trackFocusDraft && (
                    <div
                      className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2"
                      style={{
                        left: `${trackFocusDraft.x * 100}%`,
                        top: `${trackFocusDraft.y * 100}%`,
                      }}
                    >
                      <div className="flex h-7 w-7 items-center justify-center rounded-full border-2 border-white bg-[#1D3519] text-[#BDD630] shadow-md">
                        <Target className="h-3.5 w-3.5" aria-hidden="true" />
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Scrubber inside clip range + Detect faces */}
              <div className="flex flex-wrap items-center gap-3 rounded-xl border border-[#EDF1F4] bg-[#FAFBFD] px-3 py-2">
                <label htmlFor="track-frame-scrub" className="text-[11px] font-medium text-[#4E6470]">
                  Frame time ({fmtMs(Math.round(trackAtSec * 1000))})
                </label>
                <input
                  id="track-frame-scrub"
                  type="range"
                  min={activeClip.startMs / 1000}
                  max={Math.max(activeClip.startMs / 1000 + 0.2, activeClip.endMs / 1000)}
                  step={0.1}
                  value={trackAtSec}
                  onChange={(e) => {
                    const nextSec = Number(e.target.value);
                    setTrackAtSec(nextSec);
                    if (trackVideoRef.current) {
                      trackVideoRef.current.currentTime = nextSec;
                    }
                  }}
                  className="min-w-[140px] flex-1 accent-[#1D3519]"
                />
                <button
                  type="button"
                  disabled={detectingFaces}
                  onClick={() => void handleDetectFacesAt(trackAtSec)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[#D5E1E6] bg-white px-3 py-1 text-[11px] font-medium text-[#002A3C] hover:bg-[#F3F5F7] disabled:opacity-60"
                >
                  {detectingFaces ? (
                    <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                  ) : (
                    <Users className="h-3 w-3" aria-hidden="true" />
                  )}
                  {detectingFaces ? "Scanning..." : "Detect people on frame"}
                </button>
              </div>

              {/* Mode & Zoom controls */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <p className="text-xs font-medium text-[#4E6470]">Tracking mode</p>
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        { id: "auto", label: "Auto active speaker" },
                        { id: "target", label: "Follow selected person" },
                        { id: "fixed", label: "Lock spot" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setTrackModeDraft(opt.id)}
                        className={`rounded-full px-3 py-1 text-xs font-medium transition ${
                          trackModeDraft === opt.id
                            ? "bg-[#1D3519] text-white"
                            : "bg-[#F3F5F7] text-[#0D1F28] hover:bg-[#E5EAEF]"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <p className="text-xs font-medium text-[#4E6470]">Dynamic close-up zoom</p>
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        { id: "auto", label: "Natural (Auto)" },
                        { id: "closer", label: "Closer crop" },
                        { id: "off", label: "Off (1.0x)" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setTrackZoomDraft(opt.id)}
                        className={`rounded-full px-3 py-1 text-xs font-medium transition ${
                          trackZoomDraft === opt.id
                            ? "bg-[#002A3C] text-white"
                            : "bg-[#F3F5F7] text-[#0D1F28] hover:bg-[#E5EAEF]"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#EDF1F4] pt-3">
                <p className="text-[11px] text-[#70848F]">
                  {trackModeDraft === "auto"
                    ? "Scores mouth activity & torso persistence to focus on the active speaker."
                    : trackModeDraft === "target"
                    ? trackFocusDraft
                      ? `Locked onto person near (${Math.round(trackFocusDraft.x * 100)}%, ${Math.round(trackFocusDraft.y * 100)}%) at ${fmtMs(Math.round(trackFocusDraft.tSec * 1000))}.`
                      : "Click the person you want to track on the video frame."
                    : trackFocusDraft
                    ? `Camera fixed at (${Math.round(trackFocusDraft.x * 100)}%, ${Math.round(trackFocusDraft.y * 100)}%).`
                    : "Click anywhere on the video frame to lock the crop."}
                </p>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={savingClipTrack}
                    onClick={() => setTrackModalOpen(false)}
                    className="rounded-full border border-[#D5E1E6] bg-white px-3.5 py-1.5 text-xs font-medium text-[#0D1F28] hover:bg-[#F3F5F7]"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={savingClipTrack || (trackModeDraft !== "auto" && !trackFocusDraft)}
                    onClick={() => void handleSaveClipTrack()}
                    className="inline-flex items-center gap-1.5 rounded-full bg-[#1D3519] px-4 py-1.5 text-xs font-medium text-white hover:bg-[#274622] disabled:opacity-50"
                  >
                    {savingClipTrack && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                    {savingClipTrack ? "Re-tracking..." : "Apply & Re-track Clip"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      <ConfirmModal
        open={Boolean(deleteTarget)}
        title="Delete video clip?"
        description={
          deleteTarget
            ? `Delete "${deleteTarget.title}" and any rendered MP4? This cannot be undone.`
            : ""
        }
        confirmLabel="Delete clip"
        variant="danger"
        loading={deleting}
        onConfirm={handleConfirmDelete}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}
