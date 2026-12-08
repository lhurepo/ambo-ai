"use client";

import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, HardDrive, Loader2, RefreshCw } from "lucide-react";

interface ProcessingStatusCardProps {
  status: string;
  progress: number;
  progressMessage: string;
  errorMessage: string | null;
  createdAt: number;
  streamConnected: boolean;
  retrying: boolean;
  isLinkedExternal?: boolean;
  onRetry: () => void;
  onRelinkMedia?: () => void;
}

const PIPELINE_STAGES = [
  { label: "Prepare Media", minPct: 0, doneAt: 22 },
  { label: "Transcribe", minPct: 22, doneAt: 66 },
  { label: "Reactions & Framing", minPct: 66, doneAt: 76 },
  { label: "Study Assets", minPct: 76, doneAt: 90 },
  { label: "Smart Clips", minPct: 90, doneAt: 100 },
] as const;

function formatElapsed(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h ${m}m ${rem}s`;
  return `${m}:${String(rem).padStart(2, "0")}`;
}

export function ProcessingStatusCard({
  status,
  progress,
  progressMessage,
  errorMessage,
  createdAt,
  streamConnected,
  retrying,
  isLinkedExternal = false,
  onRetry,
  onRelinkMedia,
}: ProcessingStatusCardProps) {
  const mountTimeRef = useRef<number>(Date.now());
  const baseStart =
    Date.now() - createdAt < 6 * 3600 * 1000 ? createdAt : mountTimeRef.current;
  const [elapsedSec, setElapsedSec] = useState(() =>
    Math.max(0, Math.floor((Date.now() - baseStart) / 1000))
  );

  useEffect(() => {
    if (status === "completed" || status === "error") return;
    const t = setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - baseStart) / 1000)));
    }, 1000);
    return () => clearInterval(t);
  }, [status, baseStart]);

  if (status === "completed") return null;

  if (status === "error") {
    const errText = errorMessage || "Processing encountered an unexpected error.";
    const showRelink =
      Boolean(onRelinkMedia) &&
      (isLinkedExternal || /external drive|offline|re-link|not found|could not be read/i.test(errText));

    return (
      <div
        className="mt-4 rounded-2xl border border-rose-200 bg-rose-50/90 p-4 text-rose-900"
        role="alert"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-xs font-semibold text-rose-900">Processing paused due to an error</p>
              <p className="mt-1 text-xs leading-relaxed text-rose-800">{errText}</p>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {showRelink && onRelinkMedia && (
              <button
                type="button"
                onClick={onRelinkMedia}
                className="inline-flex items-center gap-1.5 rounded-full border border-rose-300 bg-white px-3 py-1.5 text-[11px] font-medium text-[#002A3C] hover:bg-[#FAFBFD]"
              >
                <HardDrive className="h-3.5 w-3.5" aria-hidden="true" />
                Re-link video file
              </button>
            )}
            <button
              type="button"
              disabled={retrying}
              onClick={onRetry}
              className="inline-flex items-center gap-1.5 rounded-full bg-rose-700 px-3.5 py-1.5 text-[11px] font-medium text-white transition hover:bg-rose-800 disabled:opacity-60"
            >
              <RefreshCw className={`h-3 w-3 ${retrying ? "animate-spin" : ""}`} aria-hidden="true" />
              {retrying ? "Restarting..." : "Retry processing"}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const clampedPct = Math.max(4, Math.min(99, progress || 4));
  const activeIdx = PIPELINE_STAGES.findIndex((st) => clampedPct < st.doneAt);
  const resolvedActiveIdx = activeIdx === -1 ? PIPELINE_STAGES.length - 1 : activeIdx;

  return (
    <div className="mt-4 rounded-2xl border border-[#E5EAEF] bg-white p-4 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#EBF4F7] text-[#002A3C]">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <p className="truncate text-xs font-semibold text-[#0D1F28]">
              {progressMessage || "Processing sermon..."}
            </p>
            <p className="text-[11px] text-[#4E6470]">
              {formatElapsed(elapsedSec)} elapsed ·{" "}
              <span className="inline-flex items-center gap-1">
                <span
                  className={`inline-block h-1.5 w-1.5 rounded-full ${
                    streamConnected ? "bg-emerald-500" : "bg-amber-400"
                  }`}
                />
                {streamConnected ? "Live updates" : "Syncing"}
              </span>
            </p>
          </div>
        </div>

        <span className="rounded-full bg-[#EBF4F7] px-2.5 py-1 font-mono text-xs font-semibold text-[#002A3C]">
          {clampedPct}%
        </span>
      </div>

      <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-[#F3F5F7]">
        <div
          className="h-full rounded-full bg-gradient-to-r from-[#002A3C] to-[#1D3519] transition-all duration-500"
          style={{ width: `${clampedPct}%` }}
        />
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-5">
        {PIPELINE_STAGES.map((stage, idx) => {
          const isDone = idx < resolvedActiveIdx || status === "completed";
          const isCurrent = idx === resolvedActiveIdx;
          return (
            <div
              key={stage.label}
              className={`flex items-center gap-1.5 rounded-lg border px-2 py-1.5 text-[11px] transition ${
                isDone
                  ? "border-emerald-200 bg-emerald-50/60 text-emerald-800"
                  : isCurrent
                    ? "border-[#002A3C]/25 bg-[#EBF4F7]/65 font-medium text-[#002A3C]"
                    : "border-[#EDF1F4] bg-[#FAFBFD] text-[#70848F]"
              }`}
            >
              {isDone ? (
                <Check className="h-3 w-3 shrink-0 text-emerald-600" aria-hidden="true" />
              ) : isCurrent ? (
                <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[#002A3C]" aria-hidden="true" />
              ) : (
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#CBD5DF]" />
              )}
              <span className="truncate">{stage.label}</span>
            </div>
          );
        })}
      </div>

      <p className="mt-2.5 text-[11px] text-[#70848F]">
        Large high-res videos stay responsive — keep this window open and your notes, transcript, and clips will appear automatically.
      </p>
    </div>
  );
}
