export interface ClassifiedRenderError {
  message: string;
  code: string;
  detail: string;
}

function extractRawErrorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || "Unknown error");
  // Check if Python worker emitted JSON {"error": "..."} on stderr
  const jsonMatches = raw.match(/\{"error"\s*:\s*"((?:[^"\\]|\\.)*)"\}/g);
  if (jsonMatches && jsonMatches.length > 0) {
    try {
      const parsed = JSON.parse(jsonMatches[jsonMatches.length - 1]) as { error?: string };
      if (parsed?.error) return parsed.error;
    } catch {}
  }
  return raw;
}

function sanitizeDetail(raw: string): string {
  return raw
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 280);
}

export function classifyRenderError(err: unknown): ClassifiedRenderError {
  const raw = extractRawErrorText(err);
  const lower = raw.toLowerCase();
  const detail = sanitizeDetail(raw);

  if (
    lower.includes("external media file is offline") ||
    lower.includes("source media file not found") ||
    lower.includes("media file not found on disk") ||
    lower.includes("could not open video") ||
    lower.includes("no such file or directory") && (lower.includes(".mp4") || lower.includes(".mov") || lower.includes(".mkv") || lower.includes("uploads"))
  ) {
    return {
      code: "MEDIA_OFFLINE",
      message:
        "Source video file could not be found on disk. If it is on an external drive, reconnect the drive or re-link the file.",
      detail,
    };
  }

  if (
    lower.includes("eacces") ||
    lower.includes("eperm") ||
    lower.includes("permission denied") ||
    lower.includes("read-only file system") ||
    lower.includes("outside allowed folders") ||
    lower.includes("must be inside your home folder")
  ) {
    return {
      code: "MEDIA_ACCESS_DENIED",
      message:
        "Ambo AI does not have permission to read the source video or write to the output folder. Check macOS Privacy/Folder permissions or choose a folder inside your Home directory.",
      detail,
    };
  }

  if (
    lower.includes("no module named") ||
    lower.includes("modulenotfounderror") ||
    lower.includes("importerror") ||
    lower.includes("python worker") ||
    lower.includes("python3") && lower.includes("enoent")
  ) {
    return {
      code: "PYTHON_ENV_ERROR",
      message:
        "The local video/Python engine is missing required components (OpenCV/Pillow). Open Settings → Mac System Check and click Install Transcription Engine to repair it.",
      detail,
    };
  }

  if (
    (lower.includes("ffmpeg") || lower.includes("ffprobe")) &&
    (lower.includes("enoent") || lower.includes("not found") || lower.includes("not recognized"))
  ) {
    return {
      code: "FFMPEG_MISSING",
      message:
        "FFmpeg could not be launched on this computer. Reinstall Ambo AI or check that bundled FFmpeg binaries are intact.",
      detail,
    };
  }

  if (
    lower.includes("unrecognized option") ||
    lower.includes("filter_complex_script") ||
    lower.includes("no such filter") ||
    lower.includes("error initializing complex filters") ||
    lower.includes("too big") ||
    lower.includes("invalid argument") ||
    lower.includes("libass") ||
    lower.includes("fontconfig")
  ) {
    return {
      code: "FFMPEG_FILTER_ERROR",
      message: `FFmpeg failed while applying video crop or caption filters. (${detail})`,
      detail,
    };
  }

  if (
    lower.includes("libx264") ||
    lower.includes("invalid data found") ||
    lower.includes("moov atom not found") ||
    lower.includes("could not find codec") ||
    lower.includes("error while decoding") ||
    lower.includes("conversion failed")
  ) {
    return {
      code: "FFMPEG_CODEC_ERROR",
      message: `Video encoding or source decoding failed for this clip range. (${detail})`,
      detail,
    };
  }

  if (lower.includes("enospc") || lower.includes("no space left on device")) {
    return {
      code: "DISK_FULL",
      message:
        "Not enough free disk space to render this clip. Free up storage space or move your Ambo AI storage folder in Settings.",
      detail,
    };
  }

  if (lower.includes("timed out") || lower.includes("etimedout")) {
    return {
      code: "RENDER_TIMEOUT",
      message:
        "Clip rendering timed out before finishing. Try a shorter clip range or disable other heavy tasks and retry.",
      detail,
    };
  }

  if (
    lower.includes("no video & audio folder configured") ||
    lower.includes("no export folder is configured") ||
    lower.includes("export folder must be inside")
  ) {
    return {
      code: "EXPORT_DIR_ERROR",
      message: detail,
      detail,
    };
  }

  return {
    code: "UNKNOWN_RENDER_ERROR",
    message: detail ? `Clip render failed: ${detail}` : "Clip render failed due to an unexpected error.",
    detail,
  };
}
