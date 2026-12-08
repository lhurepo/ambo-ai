import type { TranscriptSegment } from "./types";

export interface SubtitleCue {
  startSec: number;
  endSec: number;
  text: string;
}

function formatSrtTime(sec: number): string {
  const s = Math.max(0, sec);
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = Math.floor(s % 60);
  const ms = Math.min(999, Math.round((s - Math.floor(s)) * 1000));
  return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(
    2,
    "0"
  )},${String(ms).padStart(3, "0")}`;
}

function formatVttTime(sec: number): string {
  return formatSrtTime(sec).replace(",", ".");
}

export function buildSubtitleCues(
  segments: TranscriptSegment[],
  fallbackText?: string | null,
  durationSec = 180
): SubtitleCue[] {
  const cues: SubtitleCue[] = [];

  for (const seg of segments) {
    if (Array.isArray(seg.words) && seg.words.length > 0) {
      let chunkWords: string[] = [];
      let chunkStart = seg.words[0].start;
      let chunkEnd = seg.words[0].end;

      for (const w of seg.words) {
        const nextText = [...chunkWords, w.word].join(" ");
        if (chunkWords.length >= 10 || (chunkWords.length > 0 && nextText.length > 52)) {
          cues.push({
            startSec: chunkStart,
            endSec: Math.max(chunkStart + 0.4, chunkEnd),
            text: chunkWords.join(" ").trim(),
          });
          chunkWords = [w.word];
          chunkStart = w.start;
          chunkEnd = w.end;
        } else {
          if (chunkWords.length === 0) chunkStart = w.start;
          chunkWords.push(w.word);
          chunkEnd = w.end;
        }
      }
      if (chunkWords.length > 0) {
        cues.push({
          startSec: chunkStart,
          endSec: Math.max(chunkStart + 0.4, chunkEnd),
          text: chunkWords.join(" ").trim(),
        });
      }
    } else if (seg.text?.trim()) {
      cues.push({
        startSec: Math.max(0, seg.start),
        endSec: Math.max(seg.start + 0.8, seg.end),
        text: seg.text.trim(),
      });
    }
  }

  if (cues.length === 0 && fallbackText?.trim()) {
    const sentences = fallbackText
      .trim()
      .replace(/\s+/g, " ")
      .split(/(?<=[.!?])\s+/)
      .filter(Boolean);
    const total = Math.max(10, durationSec || sentences.length * 4);
    const step = total / Math.max(1, sentences.length);
    sentences.forEach((line, idx) => {
      cues.push({
        startSec: idx * step,
        endSec: (idx + 1) * step,
        text: line,
      });
    });
  }

  return cues;
}

export function segmentsToSrt(
  segments: TranscriptSegment[],
  fallbackText?: string | null,
  durationSec = 180
): string {
  const cues = buildSubtitleCues(segments, fallbackText, durationSec);
  return (
    cues
      .map(
        (c, i) =>
          `${i + 1}\n${formatSrtTime(c.startSec)} --> ${formatSrtTime(c.endSec)}\n${c.text}\n`
      )
      .join("\n") + "\n"
  );
}

export function segmentsToVtt(
  segments: TranscriptSegment[],
  fallbackText?: string | null,
  durationSec = 180
): string {
  const cues = buildSubtitleCues(segments, fallbackText, durationSec);
  return (
    "WEBVTT\n\n" +
    cues
      .map((c) => `${formatVttTime(c.startSec)} --> ${formatVttTime(c.endSec)}\n${c.text}\n`)
      .join("\n") +
    "\n"
  );
}

export function buildClipSubtitleCues(
  segments: TranscriptSegment[],
  startMs: number,
  endMs: number,
  fallbackText?: string | null
): SubtitleCue[] {
  const startSec = Math.max(0, startMs / 1000);
  const endSec = Math.max(startSec + 0.5, endMs / 1000);
  const clipDurationSec = endSec - startSec;
  const cues: SubtitleCue[] = [];

  const overlappingWords = segments.flatMap((s) => s.words || []).filter(
    (w) => w.end > startSec && w.start < endSec && w.word.trim().length > 0
  );

  if (overlappingWords.length > 0) {
    let chunkWords: string[] = [];
    let chunkStart = Math.max(0, overlappingWords[0].start - startSec);
    let chunkEnd = Math.min(clipDurationSec, overlappingWords[0].end - startSec);

    for (const w of overlappingWords) {
      const wStart = Math.max(0, Math.min(clipDurationSec, w.start - startSec));
      const wEnd = Math.max(wStart + 0.08, Math.min(clipDurationSec, w.end - startSec));
      const nextText = [...chunkWords, w.word].join(" ");
      if (chunkWords.length >= 7 || (chunkWords.length > 0 && nextText.length > 42)) {
        cues.push({
          startSec: chunkStart,
          endSec: Math.min(clipDurationSec, Math.max(chunkStart + 0.3, chunkEnd)),
          text: chunkWords.join(" ").trim(),
        });
        chunkWords = [w.word];
        chunkStart = wStart;
        chunkEnd = wEnd;
      } else {
        if (chunkWords.length === 0) chunkStart = wStart;
        chunkWords.push(w.word);
        chunkEnd = wEnd;
      }
    }
    if (chunkWords.length > 0) {
      cues.push({
        startSec: chunkStart,
        endSec: Math.min(clipDurationSec, Math.max(chunkStart + 0.3, chunkEnd)),
        text: chunkWords.join(" ").trim(),
      });
    }
    return cues;
  }

  const matchingSegs = segments.filter(
    (s) => s.end > startSec && s.start < endSec && s.text?.trim()
  );
  if (matchingSegs.length > 0) {
    for (const seg of matchingSegs) {
      const relStart = Math.max(0, seg.start - startSec);
      const relEnd = Math.min(clipDurationSec, Math.max(relStart + 0.4, seg.end - startSec));
      cues.push({
        startSec: relStart,
        endSec: relEnd,
        text: seg.text.trim(),
      });
    }
    return cues;
  }

  if (fallbackText?.trim()) {
    const sentences = fallbackText
      .trim()
      .replace(/\s+/g, " ")
      .split(/(?<=[.!?])\s+/)
      .filter(Boolean);
    const step = clipDurationSec / Math.max(1, sentences.length);
    sentences.forEach((line, idx) => {
      cues.push({
        startSec: idx * step,
        endSec: (idx + 1) * step,
        text: line,
      });
    });
  }

  return cues;
}

export function clipToSrt(
  segments: TranscriptSegment[],
  startMs: number,
  endMs: number,
  fallbackText?: string | null
): string {
  const cues = buildClipSubtitleCues(segments, startMs, endMs, fallbackText);
  return (
    cues
      .map(
        (c, i) =>
          `${i + 1}\n${formatSrtTime(c.startSec)} --> ${formatSrtTime(c.endSec)}\n${c.text}\n`
      )
      .join("\n") + "\n"
  );
}

export function clipToVtt(
  segments: TranscriptSegment[],
  startMs: number,
  endMs: number,
  fallbackText?: string | null
): string {
  const cues = buildClipSubtitleCues(segments, startMs, endMs, fallbackText);
  return (
    "WEBVTT\n\n" +
    cues
      .map((c) => `${formatVttTime(c.startSec)} --> ${formatVttTime(c.endSec)}\n${c.text}\n`)
      .join("\n") +
    "\n"
  );
}
