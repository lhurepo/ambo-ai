"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import {
  ArrowLeft,
  BookOpen,
  Check,
  CheckCircle2,
  Download,
  Edit3,
  FileDown,
  FileText,
  Film,
  FolderOpen,
  HardDrive,
  Headphones,
  Loader2,
  Mail,
  MessageSquareText,
  Mic,
  Package,
  Plus,
  Share2,
} from "lucide-react";
import { AuthenticatedShell } from "@/components/layout/AuthenticatedShell";
import { AssetPanel } from "@/components/sermon/AssetPanel";
import { InteractiveTranscript } from "@/components/sermon/InteractiveTranscript";
import { SermonChatPanel } from "@/components/sermon/SermonChatPanel";
import { ClipStudio, type ClipItem } from "@/components/clips/ClipStudio";
import { NewSermonModal } from "@/components/sermon/NewSermonModal";
import { ProcessingStatusCard } from "@/components/sermon/ProcessingStatusCard";
import { GardenPdfModal } from "@/components/sermon/GardenPdfModal";
import {
  downloadMediaEndpoint,
  fetchExportPreferences,
  revealPathInFinder,
  saveBlobWithMode,
} from "@/lib/client-download";
import { useToast } from "@/components/ui/ToastProvider";
import { getDesktopApi } from "@/lib/desktop";
import type {
  AssetType,
  AudioSignalsData,
  FaceTrackData,
  MediaStorageMode,
  SermonPdfState,
  SermonWorkspaceState,
  TranscriptSegment,
} from "@/lib/types";

interface SermonDetail {
  id: string;
  title: string;
  speaker: string;
  topic: string;
  seriesName?: string;
  tags?: string[];
  youtubeUrl?: string | null;
  sourceType: "media" | "manuscript" | "both";
  status: string;
  progress: number;
  progressMessage: string;
  errorMessage: string | null;
  hasMedia: boolean;
  mediaStorageMode?: MediaStorageMode;
  mediaSizeBytes?: number;
  mediaLinkedPath?: string | null;
  mediaMissingExternal?: boolean;
  audioSignals?: AudioSignalsData | null;
  hasManuscript: boolean;
  mediaFileName: string | null;
  manuscriptFileName: string | null;
  manuscriptText: string | null;
  transcriptText: string | null;
  isVideo: boolean;
  durationSec: number;
  clipsUnseen: boolean;
  segments: TranscriptSegment[];
  faceTrack: FaceTrackData | null;
  pdfState?: SermonPdfState;
  workspaceState?: SermonWorkspaceState;
  createdAt: number;
}

type TopTab = "sermon" | "feedback" | "discipleship" | "socials" | "clips" | "comms";

export default function SermonWorkspacePage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const { success, error: toastError, info } = useToast();
  const sermonId = params.id;

  const [sermon, setSermon] = useState<SermonDetail | null>(null);
  const [assets, setAssets] = useState<Record<string, string>>({});
  const [clips, setClips] = useState<ClipItem[]>([]);
  const [chatMessages, setChatMessages] = useState<Array<{ id: string; role: string; content: string }>>([]);
  const [loading, setLoading] = useState(true);

  const [topTab, setTopTab] = useState<TopTab>("sermon");
  const [sermonSubTab, setSermonSubTab] = useState<
    "summary" | "points" | "scripture" | "quotes" | "transcript"
  >("summary");
  const [feedbackSubTab, setFeedbackSubTab] = useState<
    "coach_structure" | "coach_illustrations" | "coach_application"
  >("coach_structure");
  const [discSubTab, setDiscSubTab] = useState<
    "discussion_questions" | "small_group_guide" | "devotional"
  >("discussion_questions");
  const [socialSubTab, setSocialSubTab] = useState<
    "social_instagram" | "social_facebook" | "social_twitter" | "social_captions"
  >("social_instagram");
  const [commSubTab, setCommSubTab] = useState<
    "podcast_show_notes" | "email_recap" | "blog_post"
  >("podcast_show_notes");

  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [speakerDraft, setSpeakerDraft] = useState("");
  const [topicDraft, setTopicDraft] = useState("");
  const [seriesDraft, setSeriesDraft] = useState("");
  const [tagsDraft, setTagsDraft] = useState("");
  const [attachModal, setAttachModal] = useState<"media" | "manuscript" | null>(null);
  const [pdfModalOpen, setPdfModalOpen] = useState(false);
  const [packingLaunch, setPackingLaunch] = useState(false);
  const [savedNotice, setSavedNotice] = useState<{ savedPath: string; displayPath: string } | null>(
    null
  );
  const [retrying, setRetrying] = useState(false);
  const [streamConnected, setStreamConnected] = useState(false);
  const appliedDeepLinkRef = useRef(false);
  const restoredWorkspaceRef = useRef(false);
  const editingDirtyRef = useRef(false);
  const titleDraftRef = useRef(titleDraft);
  titleDraftRef.current = titleDraft;
  const speakerDraftRef = useRef(speakerDraft);
  speakerDraftRef.current = speakerDraft;
  const topicDraftRef = useRef(topicDraft);
  topicDraftRef.current = topicDraft;
  const seriesDraftRef = useRef(seriesDraft);
  seriesDraftRef.current = seriesDraft;
  const tagsDraftRef = useRef(tagsDraft);
  tagsDraftRef.current = tagsDraft;

  const mediaRef = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const [currentTimeSec, setCurrentTimeSec] = useState(0);

  const loadSermon = useCallback(async () => {
    const res = await fetch(`/api/sermons/${sermonId}`);
    if (res.status === 401) {
      router.push("/signin");
      return;
    }
    if (!res.ok) {
      setLoading(false);
      return;
    }
    const data = await res.json();
    setSermon(data.sermon);
    if (!editingDirtyRef.current) {
      setTitleDraft(data.sermon.title);
      setSpeakerDraft(data.sermon.speaker || "");
      setTopicDraft(data.sermon.topic || "");
      setSeriesDraft(data.sermon.seriesName || "");
      setTagsDraft(Array.isArray(data.sermon.tags) ? data.sermon.tags.join(", ") : "");
    }
    setAssets(data.assets || {});
    setClips(data.clips || []);
    setChatMessages(data.chatMessages || []);
    setLoading(false);

    if (!restoredWorkspaceRef.current) {
      restoredWorkspaceRef.current = true;
      let ws: SermonWorkspaceState = data.sermon.workspaceState || {};
      try {
        const localRaw = localStorage.getItem(`ambo:ws:${sermonId}`);
        if (localRaw) ws = { ...ws, ...JSON.parse(localRaw) };
      } catch {}
      if (ws.topTab && ["sermon", "feedback", "discipleship", "socials", "clips", "comms"].includes(ws.topTab)) {
        const canOpenClips =
          data.sermon.hasMedia ||
          data.sermon.mediaMissingExternal ||
          (Array.isArray(data.clips) && data.clips.length > 0);
        if (!(ws.topTab === "clips" && !canOpenClips)) {
          setTopTab(ws.topTab as TopTab);
        }
      } else if (data.sermon.sourceType === "manuscript" && !data.sermon.hasMedia && !data.sermon.mediaMissingExternal) {
        setTopTab("feedback");
      }
      if (ws.sermonSubTab) setSermonSubTab(ws.sermonSubTab as typeof sermonSubTab);
      if (ws.feedbackSubTab) setFeedbackSubTab(ws.feedbackSubTab as typeof feedbackSubTab);
      if (ws.discSubTab) setDiscSubTab(ws.discSubTab as typeof discSubTab);
      if (ws.socialSubTab) setSocialSubTab(ws.socialSubTab as typeof socialSubTab);
      if (ws.commSubTab) setCommSubTab(ws.commSubTab as typeof commSubTab);
      if (ws.selectedClipId) setSelectedClipId(ws.selectedClipId);
    }
  }, [router, sermonId]);

  useEffect(() => {
    loadSermon();
  }, [loadSermon]);

  const hasActiveClipRender = clips.some(
    (c) => c.renderStatus === "queued" || c.renderStatus === "rendering"
  );
  const sermonStatus = sermon?.status;

  useEffect(() => {
    const isSermonActive = Boolean(
      sermonStatus && sermonStatus !== "completed" && sermonStatus !== "error"
    );
    if (!sermonStatus || (!isSermonActive && !hasActiveClipRender)) {
      setStreamConnected(false);
      return;
    }
    const es = new EventSource(`/api/sermons/${sermonId}/events`);
    es.onopen = () => setStreamConnected(true);
    es.onerror = () => setStreamConnected(false);
    es.onmessage = (ev) => {
      setStreamConnected(true);
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "status") {
          setSermon((prev) =>
            prev
              ? {
                  ...prev,
                  status: msg.status || prev.status,
                  progress: typeof msg.progress === "number" ? msg.progress : prev.progress,
                  progressMessage: msg.progressMessage || prev.progressMessage,
                  errorMessage: msg.errorMessage ?? prev.errorMessage,
                }
              : prev
          );
          if (msg.status === "completed" || msg.status === "error") {
            loadSermon();
          }
        } else if (msg.type === "clip") {
          if (msg.clipId && msg.renderStatus) {
            setClips((prev) =>
              prev.map((c) =>
                c.id === msg.clipId
                  ? {
                      ...c,
                      renderStatus: msg.renderStatus,
                      renderError: msg.error ?? (msg.renderStatus === "error" ? c.renderError : null),
                    }
                  : c
              )
            );
          }
          if (msg.renderStatus === "completed" || msg.renderStatus === "error" || !msg.renderStatus) {
            loadSermon();
          }
        } else if (msg.type === "face_track") {
          loadSermon();
        }
      } catch {}
    };
    const fallbackPoll = setInterval(loadSermon, 3000);
    return () => {
      setStreamConnected(false);
      es.close();
      clearInterval(fallbackPoll);
    };
  }, [sermonStatus, hasActiveClipRender, sermonId, loadSermon]);

  const seekTo = useCallback((seconds: number) => {
    const el = mediaRef.current;
    if (el) {
      el.currentTime = seconds;
      el.play().catch(() => {});
    }
  }, []);

  // Honor deep links like /sermon/<id>?t=84 or /sermon/<id>?tab=scripture cleanly after mount
  useEffect(() => {
    if (!sermon || appliedDeepLinkRef.current) return;
    appliedDeepLinkRef.current = true;
    const sp = new URLSearchParams(window.location.search);
    const tabParam = sp.get("tab");
    if (tabParam === "scripture" || tabParam === "quotes") {
      setTopTab("sermon");
      setSermonSubTab(tabParam);
    }
    const rawT = sp.get("t");
    if (rawT !== null) {
      const sec = Number(rawT);
      if (!Number.isNaN(sec) && sec >= 0) {
        if (sermon.hasMedia) {
          setTopTab("sermon");
          setSermonSubTab("transcript");
        }
        setCurrentTimeSec(sec);
        const trySeek = () => {
          const el = mediaRef.current;
          if (!el) return;
          if (el.readyState >= 1) {
            el.currentTime = sec;
          } else {
            const onReady = () => {
              el.currentTime = sec;
              el.removeEventListener("loadedmetadata", onReady);
            };
            el.addEventListener("loadedmetadata", onReady);
          }
        };
        setTimeout(trySeek, 100);
      }
    }
  }, [sermon]);

  const persistMetadata = useCallback(
    async (keepalive = false, closeEditor = false) => {
      if (!titleDraftRef.current.trim()) return;
      const cleanTags = tagsDraftRef.current
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 12);
      await fetch(`/api/sermons/${sermonId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        keepalive,
        body: JSON.stringify({
          title: titleDraftRef.current.trim(),
          speaker: speakerDraftRef.current.trim(),
          topic: topicDraftRef.current.trim() || undefined,
          seriesName: seriesDraftRef.current.trim(),
          tags: cleanTags,
        }),
      });
      editingDirtyRef.current = false;
      setSermon((prev) =>
        prev
          ? {
              ...prev,
              title: titleDraftRef.current.trim(),
              speaker: speakerDraftRef.current.trim(),
              topic: topicDraftRef.current.trim() || prev.topic,
              seriesName: seriesDraftRef.current.trim(),
              tags: cleanTags,
            }
          : prev
      );
      if (closeEditor) {
        setEditingTitle(false);
        success("Sermon details updated.");
      }
    },
    [sermonId, success]
  );

  // Auto-save workspace navigation state locally + to SQLite
  useEffect(() => {
    if (!restoredWorkspaceRef.current || !sermon) return;
    const ws: SermonWorkspaceState = {
      topTab,
      sermonSubTab,
      feedbackSubTab,
      discSubTab,
      socialSubTab,
      commSubTab,
      selectedClipId,
    };
    try {
      localStorage.setItem(`ambo:ws:${sermonId}`, JSON.stringify(ws));
    } catch {}
    const timer = setTimeout(() => {
      fetch(`/api/sermons/${sermonId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceState: ws }),
      }).catch(() => {});
    }, 500);
    return () => clearTimeout(timer);
  }, [
    sermonId,
    sermon,
    topTab,
    sermonSubTab,
    feedbackSubTab,
    discSubTab,
    socialSubTab,
    commSubTab,
    selectedClipId,
  ]);

  // Auto-save sermon metadata drafts while editing + flush on close
  useEffect(() => {
    if (!editingTitle || !editingDirtyRef.current) return;
    const timer = setTimeout(() => {
      void persistMetadata(false, false);
    }, 650);
    return () => clearTimeout(timer);
  }, [editingTitle, titleDraft, speakerDraft, topicDraft, seriesDraft, tagsDraft, persistMetadata]);

  useEffect(() => {
    const flushMeta = () => {
      if (editingDirtyRef.current) {
        void persistMetadata(true, false);
      }
    };
    window.addEventListener("beforeunload", flushMeta);
    return () => {
      window.removeEventListener("beforeunload", flushMeta);
      flushMeta();
    };
  }, [persistMetadata]);

  const handleSaveTitle = async () => {
    await persistMetadata(false, true);
  };

  const handleRetryProcessing = async () => {
    setRetrying(true);
    try {
      const res = await fetch(`/api/sermons/${sermonId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "retry" }),
      });
      if (!res.ok) throw new Error("Could not restart processing");
      await loadSermon();
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Retry failed.");
    } finally {
      setRetrying(false);
    }
  };

  const handleRelinkMedia = async () => {
    try {
      let chosenPath = "";
      const desktop = getDesktopApi();
      if (desktop?.pickMediaFile) {
        const picked = await desktop.pickMediaFile("Locate Linked Video or Audio File");
        if (picked.cancelled || !picked.path) return;
        chosenPath = picked.path;
      } else {
        const res = await fetch("/api/system/folders", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "pick_media" }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Could not open file picker.");
        if (data.cancelled || !data.path) return;
        chosenPath = data.path;
      }

      const patchRes = await fetch(`/api/sermons/${sermonId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ relinkMediaPath: chosenPath }),
      });
      const patchData = await patchRes.json();
      if (!patchRes.ok) throw new Error(patchData.error || "Could not re-link media.");
      success("Media file re-linked.");
      await loadSermon();
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Re-link failed.");
    }
  };

  const handleSundayLaunchPack = async () => {
    setPackingLaunch(true);
    setSavedNotice(null);
    try {
      const prefs = await fetchExportPreferences();
      const saveToDisk =
        prefs.exportMode === "folder" && Boolean(prefs.mediaExportDir || prefs.pdfExportDir);

      const res = await fetch(`/api/sermons/${sermonId}/launch-pack`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ saveToDisk }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error || "Could not create Sunday Launch Pack.");
      }

      if (saveToDisk) {
        const saved = await res.json();
        setSavedNotice({ savedPath: saved.savedPath, displayPath: saved.displayPath });
        return;
      }

      const blob = await res.blob();
      const slug =
        sermon?.title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/(^-|-$)/g, "") || "sermon";

      await saveBlobWithMode({
        blob,
        fileName: `${slug}-sunday-launch-pack.zip`,
        mimeType: "application/zip",
        exportMode: prefs.exportMode,
      });
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Could not export Launch Pack.");
    } finally {
      setPackingLaunch(false);
    }
  };

  const handleDownloadMp3 = async () => {
    setSavedNotice(null);
    try {
      await downloadMediaEndpoint({
        endpointUrl: `/api/sermons/${sermonId}/audio-mp3`,
        fileName: `${sermon?.title || "sermon"}-audio.mp3`,
        mimeType: "audio/mpeg",
        onSavedToFolder: (saved) => setSavedNotice(saved),
      });
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Could not export MP3.");
    }
  };

  const handleDownloadPack = async () => {
    setSavedNotice(null);
    try {
      await downloadMediaEndpoint({
        endpointUrl: `/api/sermons/${sermonId}/clips/download-all`,
        fileName: `${sermon?.title || "sermon"}-ambo-pack.zip`,
        mimeType: "application/zip",
        onSavedToFolder: (saved) => setSavedNotice(saved),
      });
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Could not export pack.");
    }
  };

  const handleCreateCustomClip = async (startMs: number, endMs: number, excerpt: string) => {
    const res = await fetch(`/api/sermons/${sermonId}/clips`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ startMs, endMs, transcriptExcerpt: excerpt }),
    });
    const data = await res.json();
    if (data.duplicate && data.existingClip) {
      info(data.message || "This clip already exists.");
      setSelectedClipId(data.existingClip.id);
      setTopTab("clips");
    } else if (data.clip) {
      await loadSermon();
      setSelectedClipId(data.clip.id);
      setTopTab("clips");
      success("Custom clip created.");
    }
  };

  const handleAssetUpdated = (assetType: AssetType, content: string) => {
    setAssets((prev) => ({ ...prev, [assetType]: content }));
  };

  if (loading) {
    return (
      <AuthenticatedShell>
        <div className="mx-auto max-w-6xl p-8">
          <div className="h-10 w-64 animate-pulse rounded-xl border border-[#E5EAEF] bg-white" />
          <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-12">
            <div className="h-[460px] animate-pulse rounded-2xl border border-[#E5EAEF] bg-white lg:col-span-5" />
            <div className="h-[460px] animate-pulse rounded-2xl border border-[#E5EAEF] bg-white lg:col-span-7" />
          </div>
        </div>
      </AuthenticatedShell>
    );
  }

  if (!sermon) {
    return (
      <AuthenticatedShell>
        <div className="p-10 text-center">
          <p className="text-lg font-semibold text-[#0D1F28]">Sermon not found</p>
          <Link href="/dashboard" className="mt-4 inline-block text-sm text-[#002A3C] underline">
            Back to Dashboard
          </Link>
        </div>
      </AuthenticatedShell>
    );
  }

  const mediaUrl = `/api/sermons/${sermonId}/media`;

  return (
    <AuthenticatedShell>
      <div className="mx-auto flex min-h-full max-w-7xl flex-col px-5 py-6 md:px-8">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E5EAEF] pb-4">
          <div className="flex min-w-0 items-center gap-3">
            <Link
              href="/dashboard"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[#E5EAEF] bg-white text-[#4E6470] hover:bg-[#F3F5F7] hover:text-[#0D1F28]"
              aria-label="Back to dashboard"
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            </Link>
            <div className="min-w-0">
              {editingTitle ? (
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={titleDraft}
                    onChange={(e) => {
                      editingDirtyRef.current = true;
                      setTitleDraft(e.target.value);
                    }}
                    onKeyDown={(e) => e.key === "Enter" && handleSaveTitle()}
                    aria-label="Sermon title"
                    placeholder="Sermon title"
                    className="rounded-lg border border-[#D5E1E6] bg-white px-3 py-1 text-sm font-semibold text-[#0D1F28] focus:outline-none"
                  />
                  <input
                    type="text"
                    value={speakerDraft}
                    onChange={(e) => {
                      editingDirtyRef.current = true;
                      setSpeakerDraft(e.target.value);
                    }}
                    onKeyDown={(e) => e.key === "Enter" && handleSaveTitle()}
                    aria-label="Speaker name"
                    placeholder="Speaker"
                    className="w-36 rounded-lg border border-[#D5E1E6] bg-white px-2.5 py-1 text-xs text-[#0D1F28] focus:outline-none"
                  />
                  <input
                    type="text"
                    value={topicDraft}
                    onChange={(e) => {
                      editingDirtyRef.current = true;
                      setTopicDraft(e.target.value);
                    }}
                    onKeyDown={(e) => e.key === "Enter" && handleSaveTitle()}
                    aria-label="Topic"
                    placeholder="Topic"
                    className="w-32 rounded-lg border border-[#D5E1E6] bg-white px-2.5 py-1 text-xs text-[#0D1F28] focus:outline-none"
                  />
                  <input
                    type="text"
                    value={seriesDraft}
                    onChange={(e) => {
                      editingDirtyRef.current = true;
                      setSeriesDraft(e.target.value);
                    }}
                    onKeyDown={(e) => e.key === "Enter" && handleSaveTitle()}
                    aria-label="Sermon series"
                    placeholder="Series"
                    className="w-36 rounded-lg border border-[#D5E1E6] bg-white px-2.5 py-1 text-xs text-[#0D1F28] focus:outline-none"
                  />
                  <input
                    type="text"
                    value={tagsDraft}
                    onChange={(e) => {
                      editingDirtyRef.current = true;
                      setTagsDraft(e.target.value);
                    }}
                    onKeyDown={(e) => e.key === "Enter" && handleSaveTitle()}
                    aria-label="Tags comma separated"
                    placeholder="Tags (comma-separated)"
                    className="w-44 rounded-lg border border-[#D5E1E6] bg-white px-2.5 py-1 text-xs text-[#0D1F28] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={handleSaveTitle}
                    className="rounded-full bg-[#002A3C] px-3 py-1 text-xs font-medium text-white"
                  >
                    Save
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <h1 className="truncate text-lg font-semibold text-[#0D1F28] md:text-xl">
                    {sermon.title}
                  </h1>
                  <button
                    type="button"
                    onClick={() => setEditingTitle(true)}
                    aria-label="Edit sermon details"
                    className="text-[#70848F] hover:text-[#0D1F28]"
                  >
                    <Edit3 className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
              )}
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[#4E6470]">
                {sermon.seriesName && (
                  <span className="rounded-full bg-[#F4F2E6] px-2.5 py-0.5 text-[11px] font-medium text-[#1D3519]">
                    Series: {sermon.seriesName}
                  </span>
                )}
                {sermon.topic && (
                  <span className="rounded-full bg-[#EBF4F7] px-2.5 py-0.5 text-[11px] font-medium text-[#002A3C]">
                    {sermon.topic}
                  </span>
                )}
                {sermon.tags?.map((tag) => (
                  <span
                    key={tag}
                    className="rounded-full border border-[#E5EAEF] bg-white px-2 py-0.5 text-[10px] text-[#4E6470]"
                  >
                    #{tag}
                  </span>
                ))}
                {sermon.speaker && <span>{sermon.speaker} ·</span>}
                <span>
                  {new Date(sermon.createdAt).toLocaleDateString("en-US", {
                    month: "short",
                    day: "numeric",
                    year: "numeric",
                  })}
                </span>
                {sermon.mediaFileName && <span>· {sermon.mediaFileName}</span>}
                {sermon.mediaStorageMode === "linked" && (
                  <span
                    title={sermon.mediaLinkedPath || undefined}
                    className="inline-flex items-center gap-1 rounded-full bg-[#F4F2E6] px-2 py-0.5 text-[10px] font-medium text-[#1D3519]"
                  >
                    <HardDrive className="h-3 w-3" aria-hidden="true" />
                    {sermon.mediaSizeBytes && sermon.mediaSizeBytes > 0
                      ? `${(sermon.mediaSizeBytes / 1024 ** 3).toFixed(1)} GB · `
                      : ""}
                    Linked from drive
                  </span>
                )}
                {sermon.manuscriptFileName && <span>· {sermon.manuscriptFileName}</span>}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!sermon.hasManuscript && (
              <button
                type="button"
                onClick={() => setAttachModal("manuscript")}
                className="inline-flex items-center gap-1.5 rounded-full border border-[#D5E1E6] bg-white px-3.5 py-1.5 text-xs font-medium text-[#0D1F28] hover:bg-[#F3F5F7]"
              >
                <Plus className="h-3.5 w-3.5 text-[#4E6470]" aria-hidden="true" />
                Add manuscript
              </button>
            )}
            {!sermon.hasMedia && !sermon.mediaMissingExternal && (
              <button
                type="button"
                onClick={() => setAttachModal("media")}
                className="inline-flex items-center gap-1.5 rounded-full border border-[#D5E1E6] bg-white px-3.5 py-1.5 text-xs font-medium text-[#0D1F28] hover:bg-[#F3F5F7]"
              >
                <Plus className="h-3.5 w-3.5 text-[#4E6470]" aria-hidden="true" />
                Add media / YouTube
              </button>
            )}
            {sermon.hasMedia && (
              <button
                type="button"
                onClick={handleDownloadMp3}
                className="inline-flex items-center gap-1.5 rounded-full border border-[#D5E1E6] bg-white px-3.5 py-1.5 text-xs font-medium text-[#0D1F28] hover:bg-[#F3F5F7]"
              >
                <Headphones className="h-3.5 w-3.5 text-[#4E6470]" aria-hidden="true" />
                Download MP3
              </button>
            )}
            <button
              type="button"
              onClick={() => setPdfModalOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-full bg-[#1D3519] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#274622]"
            >
              <FileDown className="h-3.5 w-3.5 text-[#BDD630]" aria-hidden="true" />
              Garden PDF Packet
            </button>
            <button
              type="button"
              disabled={packingLaunch}
              onClick={handleSundayLaunchPack}
              title="Creates dated Sunday Launch folder (or .zip) with PDFs, Bulletin + Key, Podcast Show Notes, MP3, Captions & Top 3 Clips"
              className="inline-flex items-center gap-1.5 rounded-full border border-[#1D3519] bg-[#F4F2E6] px-3.5 py-1.5 text-xs font-medium text-[#1D3519] hover:bg-[#EAE6D3] disabled:opacity-60"
            >
              {packingLaunch ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Package className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {packingLaunch ? "Building Pack..." : "Sunday Launch Pack"}
            </button>
            <button
              type="button"
              onClick={handleDownloadPack}
              className="inline-flex items-center gap-1.5 rounded-full bg-[#002A3C] px-4 py-1.5 text-xs font-medium text-white hover:bg-[#0B435B]"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              Export all (.zip)
            </button>
          </div>
        </div>

        {savedNotice && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#D5E1E6] bg-[#F4F2E6]/70 px-4 py-2.5 text-xs text-[#1D3519]">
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

        <ProcessingStatusCard
          status={sermon.status}
          progress={sermon.progress}
          progressMessage={sermon.progressMessage}
          errorMessage={sermon.errorMessage}
          createdAt={sermon.createdAt}
          streamConnected={streamConnected}
          retrying={retrying}
          isLinkedExternal={sermon.mediaStorageMode === "linked"}
          onRetry={() => void handleRetryProcessing()}
          onRelinkMedia={() => void handleRelinkMedia()}
        />

        <div className="mt-5 grid flex-1 grid-cols-1 gap-6 lg:grid-cols-12">
          <div className="flex flex-col gap-4 lg:col-span-5 xl:col-span-4">
            {sermon.mediaMissingExternal ? (
              <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-xs text-amber-900">
                <div className="flex items-center gap-2 font-semibold">
                  <HardDrive className="h-4 w-4 shrink-0" aria-hidden="true" />
                  External drive disconnected
                </div>
                <p className="mt-1.5 leading-relaxed text-amber-800">
                  Expected file:{" "}
                  <code className="break-all font-mono text-[11px]">
                    {sermon.mediaLinkedPath || sermon.mediaFileName}
                  </code>
                </p>
                <p className="mt-1 text-[11px] text-amber-700">
                  Reconnect the drive to play video or export MP4 clips. Your transcript and clip ideas remain safe.
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void handleRelinkMedia()}
                    className="rounded-full bg-[#002A3C] px-3.5 py-1.5 text-[11px] font-medium text-white hover:bg-[#0B435B]"
                  >
                    Re-link video file
                  </button>
                  <button
                    type="button"
                    onClick={() => void loadSermon()}
                    className="rounded-full border border-amber-300 bg-white px-3.5 py-1.5 text-[11px] font-medium text-amber-900 hover:bg-amber-100"
                  >
                    Check drive
                  </button>
                </div>
              </div>
            ) : sermon.hasMedia ? (
              <div className="overflow-hidden rounded-2xl border border-[#E5EAEF] bg-white">
                {sermon.isVideo ? (
                  <video
                    ref={mediaRef}
                    src={mediaUrl}
                    controls
                    onTimeUpdate={(e) => setCurrentTimeSec(e.currentTarget.currentTime)}
                    className="aspect-video w-full bg-black"
                  />
                ) : (
                  <div className="p-5">
                    <div className="mb-3 flex items-center gap-2 text-xs font-medium text-[#4E6470]">
                      <Mic className="h-4 w-4 text-[#002A3C]" aria-hidden="true" />
                      Audio player
                    </div>
                    <audio
                      ref={mediaRef}
                      src={mediaUrl}
                      controls
                      onTimeUpdate={(e) => setCurrentTimeSec(e.currentTarget.currentTime)}
                      className="w-full"
                    />
                  </div>
                )}
              </div>
            ) : (
              <div className="max-h-64 overflow-y-auto rounded-2xl border border-[#E5EAEF] bg-white p-4">
                <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-[#0D1F28]">
                  <FileText className="h-4 w-4 text-[#002A3C]" aria-hidden="true" />
                  Manuscript
                </div>
                <p className="whitespace-pre-wrap text-xs leading-relaxed text-[#4E6470]">
                  {sermon.manuscriptText || "Extracting manuscript text..."}
                </p>
              </div>
            )}

            <SermonChatPanel sermonId={sermonId} initialMessages={chatMessages} />
          </div>

          <div className="flex flex-col gap-4 lg:col-span-7 xl:col-span-8">
            <div className="flex items-center gap-2 overflow-x-auto pb-1 scrollbar-hide">
              {(
                [
                  ...(sermon.hasMedia || sermon.mediaMissingExternal || Boolean(sermon.transcriptText)
                    ? [{ id: "sermon", label: "Sermon", icon: Mic }]
                    : []),
                  {
                    id: "feedback",
                    label: sermon.hasMedia || sermon.mediaMissingExternal ? "Coach" : "Get feedback",
                    icon: CheckCircle2,
                  },
                  { id: "discipleship", label: "Discipleship", icon: BookOpen },
                  { id: "socials", label: "Social media", icon: Share2 },
                  ...(sermon.hasMedia || sermon.mediaMissingExternal || clips.length > 0
                    ? [
                        {
                          id: "clips",
                          label: `Video clips${clips.length ? ` (${clips.length})` : ""}`,
                          icon: Film,
                        },
                      ]
                    : []),
                  { id: "comms", label: "Comms", icon: Mail },
                  ...(!sermon.hasMedia && !sermon.mediaMissingExternal && !sermon.transcriptText
                    ? [{ id: "sermon", label: "Summary & Notes", icon: MessageSquareText }]
                    : []),
                ] as Array<{
                  id: TopTab;
                  label: string;
                  icon: React.ComponentType<{ className?: string }>;
                }>
              ).map((tab) => {
                const Icon = tab.icon;
                const active = topTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setTopTab(tab.id)}
                    className={`inline-flex shrink-0 items-center gap-2 rounded-full border px-4 py-2 text-xs font-medium transition ${
                      active
                        ? "border-[#002A3C] bg-[#002A3C] text-white"
                        : "border-[#E5EAEF] bg-white text-[#4E6470] hover:bg-[#FAFBFD] hover:text-[#0D1F28]"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                    {tab.label}
                  </button>
                );
              })}
            </div>

            {topTab === "sermon" && (
              <div className="space-y-4">
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      { id: "summary", label: "Summary" },
                      { id: "points", label: "Points" },
                      { id: "scripture", label: "Scripture" },
                      { id: "quotes", label: "Quotes" },
                      ...(sermon.hasMedia || sermon.mediaMissingExternal || Boolean(sermon.transcriptText)
                        ? [{ id: "transcript", label: "Transcript" }]
                        : []),
                    ] as Array<{
                      id: "summary" | "points" | "scripture" | "quotes" | "transcript";
                      label: string;
                    }>
                  ).map((sub) => (
                    <button
                      key={sub.id}
                      type="button"
                      onClick={() => setSermonSubTab(sub.id)}
                      className={`rounded-full px-3.5 py-1.5 text-xs font-medium transition ${
                        sermonSubTab === sub.id
                          ? "bg-[#EBF4F7] text-[#002A3C]"
                          : "border border-[#E5EAEF] bg-white text-[#4E6470] hover:text-[#0D1F28]"
                      }`}
                    >
                      {sub.label}
                    </button>
                  ))}
                </div>

                {sermonSubTab === "summary" && (
                  <div className="space-y-4">
                    <AssetPanel
                      sermonId={sermonId}
                      assetType="overview"
                      title="Sermon Summary"
                      content={assets.overview || ""}
                      onUpdated={handleAssetUpdated}
                      extraHeader={
                        assets.keywords ? (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-xs font-medium text-[#4E6470]">Keywords:</span>
                            {assets.keywords.split(",").map((kw) => (
                              <span
                                key={kw.trim()}
                                className="rounded-full bg-[#F3F5F7] px-2.5 py-0.5 text-[11px] text-[#0D1F28]"
                              >
                                {kw.trim()}
                              </span>
                            ))}
                          </div>
                        ) : null
                      }
                    />
                    {assets.chapters && (
                      <AssetPanel
                        sermonId={sermonId}
                        assetType="chapters"
                        title="Chapters"
                        content={assets.chapters}
                        onUpdated={handleAssetUpdated}
                      />
                    )}
                  </div>
                )}

                {sermonSubTab === "points" && (
                  <AssetPanel
                    sermonId={sermonId}
                    assetType="points"
                    title="Key Sermon Points"
                    content={assets.points || ""}
                    onUpdated={handleAssetUpdated}
                  />
                )}

                {sermonSubTab === "scripture" && (
                  <AssetPanel
                    sermonId={sermonId}
                    assetType="scripture"
                    title="Scripture References"
                    content={assets.scripture || ""}
                    onUpdated={handleAssetUpdated}
                  />
                )}

                {sermonSubTab === "quotes" && (
                  <AssetPanel
                    sermonId={sermonId}
                    assetType="quotes"
                    title="Notable Quotes"
                    content={assets.quotes || ""}
                    onUpdated={handleAssetUpdated}
                  />
                )}

                {sermonSubTab === "transcript" && (
                  <InteractiveTranscript
                    sermonId={sermonId}
                    segments={sermon.segments || []}
                    currentTimeSec={currentTimeSec}
                    clips={clips}
                    onSeek={seekTo}
                    onSegmentsUpdated={(nextSegments, fullText) =>
                      setSermon((prev) =>
                        prev ? { ...prev, segments: nextSegments, transcriptText: fullText } : prev
                      )
                    }
                    onCreateClip={handleCreateCustomClip}
                    onNavigateToClip={(cid) => {
                      setSelectedClipId(cid);
                      setTopTab("clips");
                    }}
                  />
                )}
              </div>
            )}

            {topTab === "feedback" && (
              <div className="space-y-4">
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      { id: "coach_structure", label: "Structure and flow" },
                      { id: "coach_illustrations", label: "Illustrations" },
                      { id: "coach_application", label: "Application" },
                    ] as Array<{
                      id: "coach_structure" | "coach_illustrations" | "coach_application";
                      label: string;
                    }>
                  ).map((sub) => (
                    <button
                      key={sub.id}
                      type="button"
                      onClick={() => setFeedbackSubTab(sub.id)}
                      className={`rounded-full px-3.5 py-1.5 text-xs font-medium transition ${
                        feedbackSubTab === sub.id
                          ? "bg-[#EBF4F7] text-[#002A3C]"
                          : "border border-[#E5EAEF] bg-white text-[#4E6470] hover:text-[#0D1F28]"
                      }`}
                    >
                      {sub.label}
                    </button>
                  ))}
                </div>
                <AssetPanel
                  sermonId={sermonId}
                  assetType={feedbackSubTab}
                  title={
                    feedbackSubTab === "coach_structure"
                      ? "Structure and Flow Feedback"
                      : feedbackSubTab === "coach_illustrations"
                        ? "Illustration & Story Ideas"
                        : "Practical Application Coaching"
                  }
                  content={assets[feedbackSubTab] || ""}
                  onUpdated={handleAssetUpdated}
                />
              </div>
            )}

            {topTab === "discipleship" && (
              <div className="space-y-4">
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      { id: "discussion_questions", label: "Discussion questions" },
                      { id: "small_group_guide", label: "Small group guide" },
                      { id: "devotional", label: "Devotional" },
                    ] as Array<{
                      id: "discussion_questions" | "small_group_guide" | "devotional";
                      label: string;
                    }>
                  ).map((sub) => (
                    <button
                      key={sub.id}
                      type="button"
                      onClick={() => setDiscSubTab(sub.id)}
                      className={`rounded-full px-3.5 py-1.5 text-xs font-medium transition ${
                        discSubTab === sub.id
                          ? "bg-[#EBF4F7] text-[#002A3C]"
                          : "border border-[#E5EAEF] bg-white text-[#4E6470] hover:text-[#0D1F28]"
                      }`}
                    >
                      {sub.label}
                    </button>
                  ))}
                </div>
                <AssetPanel
                  sermonId={sermonId}
                  assetType={discSubTab}
                  title={
                    discSubTab === "discussion_questions"
                      ? "Discussion Questions"
                      : discSubTab === "small_group_guide"
                        ? "Small Group Leader Guide"
                        : "5-Day Devotional"
                  }
                  content={assets[discSubTab] || ""}
                  onUpdated={handleAssetUpdated}
                />
              </div>
            )}

            {topTab === "socials" && (
              <div className="space-y-4">
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      { id: "social_instagram", label: "Instagram" },
                      { id: "social_facebook", label: "Facebook" },
                      { id: "social_twitter", label: "X / Short Posts" },
                      { id: "social_captions", label: "Reel Captions" },
                    ] as Array<{
                      id:
                        | "social_instagram"
                        | "social_facebook"
                        | "social_twitter"
                        | "social_captions";
                      label: string;
                    }>
                  ).map((sub) => (
                    <button
                      key={sub.id}
                      type="button"
                      onClick={() => setSocialSubTab(sub.id)}
                      className={`rounded-full px-3.5 py-1.5 text-xs font-medium transition ${
                        socialSubTab === sub.id
                          ? "bg-[#EBF4F7] text-[#002A3C]"
                          : "border border-[#E5EAEF] bg-white text-[#4E6470] hover:text-[#0D1F28]"
                      }`}
                    >
                      {sub.label}
                    </button>
                  ))}
                </div>
                <AssetPanel
                  sermonId={sermonId}
                  assetType={socialSubTab}
                  title="Social Media Post"
                  content={assets[socialSubTab] || ""}
                  onUpdated={handleAssetUpdated}
                />
              </div>
            )}

            {topTab === "clips" && (
              <ClipStudio
                sermonId={sermonId}
                mediaUrl={mediaUrl}
                isVideo={sermon.isVideo}
                durationSec={sermon.durationSec}
                segments={sermon.segments || []}
                faceTrack={sermon.faceTrack}
                audioSignals={sermon.audioSignals || null}
                mediaMissingExternal={Boolean(sermon.mediaMissingExternal)}
                clips={clips}
                selectedClipId={selectedClipId}
                onSelectClip={setSelectedClipId}
                onClipsChanged={loadSermon}
                onOpenTranscriptTab={() => {
                  setTopTab("sermon");
                  setSermonSubTab("transcript");
                }}
                onSegmentsUpdated={(nextSegments, fullText) =>
                  setSermon((prev) =>
                    prev ? { ...prev, segments: nextSegments, transcriptText: fullText } : prev
                  )
                }
                onFaceTrackUpdated={(nextTrack) =>
                  setSermon((prev) => (prev ? { ...prev, faceTrack: nextTrack } : prev))
                }
              />
            )}

            {topTab === "comms" && (
              <div className="space-y-4">
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      { id: "podcast_show_notes", label: "Podcast Show Notes" },
                      { id: "email_recap", label: "Email recap" },
                      { id: "blog_post", label: "Blog post" },
                    ] as Array<{
                      id: "podcast_show_notes" | "email_recap" | "blog_post";
                      label: string;
                    }>
                  ).map((sub) => (
                    <button
                      key={sub.id}
                      type="button"
                      onClick={() => setCommSubTab(sub.id)}
                      className={`rounded-full px-3.5 py-1.5 text-xs font-medium transition ${
                        commSubTab === sub.id
                          ? "bg-[#EBF4F7] text-[#002A3C]"
                          : "border border-[#E5EAEF] bg-white text-[#4E6470] hover:text-[#0D1F28]"
                      }`}
                    >
                      {sub.label}
                    </button>
                  ))}
                </div>
                <AssetPanel
                  sermonId={sermonId}
                  assetType={commSubTab}
                  title={
                    commSubTab === "podcast_show_notes"
                      ? "Spotify & Apple Podcast Show Notes"
                      : commSubTab === "email_recap"
                        ? "Weekly Email Recap"
                        : "Sermon Blog Post"
                  }
                  content={assets[commSubTab] || ""}
                  onUpdated={handleAssetUpdated}
                />
              </div>
            )}
          </div>
        </div>
      </div>

      <NewSermonModal
        open={Boolean(attachModal)}
        onClose={() => setAttachModal(null)}
        attachToSermonId={sermonId}
        onlyKind={attachModal}
        onCreated={() => loadSermon()}
      />

      <GardenPdfModal
        open={pdfModalOpen}
        sermonId={sermonId}
        sermonTitle={sermon.title}
        defaultQrUrl={sermon.youtubeUrl || ""}
        initialPdfState={sermon.pdfState}
        onPdfStateSaved={(nextPdf) =>
          setSermon((prev) => (prev ? { ...prev, pdfState: nextPdf } : prev))
        }
        assets={assets}
        onClose={() => setPdfModalOpen(false)}
      />
    </AuthenticatedShell>
  );
}
