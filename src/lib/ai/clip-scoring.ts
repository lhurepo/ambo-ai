import type {
  AudioEvent,
  AudioSignalsData,
  ClipCategory,
  ClipMetadata,
  ClipSignalBadge,
  TranscriptSegment,
  VideoPositionSection,
} from "../types";

export interface ScoredClipCandidate {
  title: string;
  category: Exclude<ClipCategory, "userCreated">;
  startMs: number;
  endMs: number;
  transcriptExcerpt: string;
  metadata: ClipMetadata;
  score: number;
}

const STOPWORDS = new Set([
  "the", "and", "that", "have", "for", "not", "with", "you", "this", "but", "his", "from",
  "they", "say", "her", "she", "will", "one", "all", "would", "there", "their", "what",
  "out", "about", "who", "get", "which", "when", "make", "can", "like", "time", "just",
  "know", "take", "into", "year", "your", "good", "some", "could", "them", "see", "other",
  "than", "then", "now", "look", "only", "come", "its", "over", "think", "also", "back",
  "after", "use", "two", "how", "our", "work", "first", "well", "way", "even", "new",
  "want", "because", "any", "these", "give", "day", "most", "are", "was", "were", "been",
  "being", "has", "had", "did", "does", "doing", "said", "says", "here", "today", "going",
  "really", "very", "much", "more", "right", "let", "need", "every", "thing", "things",
  "gonna", "wanna", "yeah", "okay", "mean", "kind", "sort", "actually", "literally",
]);

const THEME_TAXONOMY: Array<{ theme: string; pattern: RegExp }> = [
  {
    theme: "Story & Humor",
    pattern: /\b(laugh|funny|joke|hilarious|kid|kids|husband|wife|coffee|dog|awkward|embarrass|story)\b/i,
  },
  {
    theme: "Peace & Trust",
    pattern: /\b(peace|storm|rest|worry|anxious|anxiety|calm|fear|afraid|burden|overwhelm|trust)\b/i,
  },
  {
    theme: "Grace & Gospel",
    pattern: /\b(grace|mercy|cross|forgive|forgiveness|gospel|jesus|salvation|sin|redeem|love of god)\b/i,
  },
  {
    theme: "Prayer & Worship",
    pattern: /\b(prayer|pray|praying|worship|psalm|praise|stillness|presence|listen to god)\b/i,
  },
  {
    theme: "Faith & Courage",
    pattern: /\b(faith|courage|bold|step out|obstacle|mountain|giant|risk|believe|doubt)\b/i,
  },
  {
    theme: "Relationships & Family",
    pattern: /\b(family|marriage|parent|friend|neighbor|conflict|kindness|compassion|reconcil)\b/i,
  },
  {
    theme: "Community & Mission",
    pattern: /\b(church|community|serve|city|boston|generous|mission|together|welcome|hospitality)\b/i,
  },
  {
    theme: "Hope & Endurance",
    pattern: /\b(hope|wait|waiting|trial|suffering|pain|grief|endure|persever|tomorrow)\b/i,
  },
  {
    theme: "Identity & Purpose",
    pattern: /\b(purpose|calling|identity|worth|created|gift|comparison|shame|enough)\b/i,
  },
  {
    theme: "Wisdom & Practice",
    pattern: /\b(habit|morning|practice|discipline|scripture|wisdom|daily|decision|priority)\b/i,
  },
];

function formatClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  }
  return `${mins}:${String(rem).padStart(2, "0")}`;
}

export function computeTargetClipCount(durationSec: number): number {
  const d = Math.max(0, durationSec || 0);
  if (d < 60) return 1;
  if (d < 300) return 2;
  if (d < 600) return 3;
  if (d < 1200) return 4;
  if (d < 2100) return 5;
  if (d < 3000) return 6;
  if (d < 4200) return 7;
  if (d < 5700) return 8;
  if (d < 7500) return 9;
  return 10;
}

export function computePositionMetadata(
  startMs: number,
  endMs: number,
  durationSec: number
): { positionSection: VideoPositionSection; positionPercent: number } {
  const midSec = Math.max(0, (startMs + endMs) / 2000);
  const total = Math.max(durationSec || 0, endMs / 1000, 1);
  const ratio = Math.max(0, Math.min(1, midSec / total));
  const positionPercent = Math.round(ratio * 100);
  let positionSection: VideoPositionSection = "Ending";
  if (ratio < 0.18) positionSection = "Beginning";
  else if (ratio < 0.38) positionSection = "Early";
  else if (ratio < 0.65) positionSection = "Middle";
  else if (ratio < 0.84) positionSection = "Late";
  return { positionSection, positionPercent };
}

function splitCleanSentences(text: string): string[] {
  return text
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 8);
}

function titleCase(str: string): string {
  return str
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(" ");
}

export function inferClipTopicAndTheme(
  excerpt: string,
  fallbackTitle?: string,
  hasLaughter?: boolean
): { topic: string; theme: string; overview: string } {
  const clean = (excerpt || "").replace(/\s+/g, " ").trim();
  let theme = "Christian Living";
  if (hasLaughter) {
    theme = "Story & Humor";
  } else {
    for (const entry of THEME_TAXONOMY) {
      if (entry.pattern.test(clean)) {
        theme = entry.theme;
        break;
      }
    }
  }

  const tokens = (clean.toLowerCase().match(/[a-z]{4,}/g) || []).filter(
    (t) => !STOPWORDS.has(t)
  );
  const counts = new Map<string, number>();
  for (const tok of tokens) {
    counts.set(tok, (counts.get(tok) || 0) + 1);
  }
  const topWords = Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([w]) => w);

  let topic = "";
  if (topWords.length >= 2) {
    topic = titleCase(`${topWords[0]} & ${topWords[1]}`);
  } else if (topWords.length === 1) {
    topic = titleCase(topWords[0]);
  } else if (fallbackTitle && fallbackTitle.trim()) {
    topic = fallbackTitle.trim().slice(0, 42);
  } else {
    topic = theme;
  }

  const sents = splitCleanSentences(clean);
  let overview = "";
  if (sents.length >= 2) {
    const first = sents[0];
    const last = sents[sents.length - 1];
    const joined = first === last ? first : `${first} ${last}`;
    overview = joined.length > 220 ? `${joined.slice(0, 217).trim()}...` : joined;
  } else if (sents.length === 1) {
    overview = sents[0].length > 220 ? `${sents[0].slice(0, 217).trim()}...` : sents[0];
  } else if (clean) {
    overview = clean.length > 200 ? `${clean.slice(0, 197).trim()}...` : clean;
  } else {
    overview = `Highlighted moment from ${fallbackTitle || "the video"}.`;
  }

  return { topic, theme, overview };
}

export function ensureClipMetadata(
  rawJson: string | null | undefined,
  clip: {
    startMs: number;
    endMs: number;
    title?: string;
    category?: string;
    transcriptExcerpt?: string;
  },
  durationSec: number,
  audioSignals?: AudioSignalsData | null
): ClipMetadata {
  let parsed: Partial<ClipMetadata> = {};
  if (rawJson && rawJson.trim()) {
    try {
      const obj = JSON.parse(rawJson);
      if (obj && typeof obj === "object") parsed = obj as Partial<ClipMetadata>;
    } catch {}
  }

  const pos = computePositionMetadata(clip.startMs, clip.endMs, durationSec);
  const startSec = clip.startMs / 1000;
  const endSec = clip.endMs / 1000;

  let signals = Array.isArray(parsed.signals) ? parsed.signals : undefined;
  if ((!signals || signals.length === 0) && audioSignals?.events?.length) {
    const derived: ClipSignalBadge[] = [];
    for (const ev of audioSignals.events) {
      if (ev.endSec >= startSec - 1 && ev.startSec <= endSec + 1.5) {
        const label =
          ev.type === "laughter"
            ? "Audience Laughter"
            : ev.type === "applause"
              ? "Applause"
              : "Cheering";
        if (!derived.some((d) => d.type === ev.type)) {
          derived.push({
            type: ev.type,
            label,
            confidence: ev.confidence,
            timestampSec: ev.peakSec,
          });
        }
      }
    }
    if (derived.length > 0) signals = derived;
  }

  const hasLaughter = Boolean(signals?.some((s) => s.type === "laughter"));
  const fallback = inferClipTopicAndTheme(
    clip.transcriptExcerpt || "",
    clip.title,
    hasLaughter
  );

  return {
    overview:
      typeof parsed.overview === "string" && parsed.overview.trim()
        ? parsed.overview.trim()
        : fallback.overview,
    topic:
      typeof parsed.topic === "string" && parsed.topic.trim()
        ? parsed.topic.trim()
        : fallback.topic,
    theme:
      typeof parsed.theme === "string" && parsed.theme.trim()
        ? parsed.theme.trim()
        : fallback.theme,
    whyClippable:
      typeof parsed.whyClippable === "string" && parsed.whyClippable.trim()
        ? parsed.whyClippable.trim()
        : undefined,
    positionSection: pos.positionSection,
    positionPercent: pos.positionPercent,
    score: typeof parsed.score === "number" ? Math.round(parsed.score) : undefined,
    signals: signals && signals.length > 0 ? signals : undefined,
  };
}

function buildHookTitle(excerpt: string, startSec: number): string {
  const firstSentence = splitCleanSentences(excerpt)[0] || excerpt;
  const words = firstSentence
    .replace(/[^\w\s']/g, "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6);
  if (words.length >= 3) return words.join(" ");
  return `Key Moment (${formatClock(startSec)})`;
}

function classifyCategory(excerpt: string, hasLaughter: boolean): Exclude<ClipCategory, "userCreated"> {
  if (hasLaughter) return "Humor & Story";
  if (/\b(step|week|habit|practice|action|apply|tomorrow|monday|try this|today)\b/i.test(excerpt)) {
    return "Application";
  }
  if (/\b(matthew|romans|scripture|verse|bible|gospel|means|chapter|psalm|paul|corinthians)\b/i.test(excerpt)) {
    return "Teaching";
  }
  if (/\b(weary|burden|rest|comfort|heart|grace|season|grief|anxious|worry|forgive)\b/i.test(excerpt)) {
    return "Pastoral";
  }
  return "Inspirational";
}

function computeMusicOverlapRatio(
  startSec: number,
  endSec: number,
  musicSegments: Array<{ startSec: number; endSec: number }>
): number {
  const dur = Math.max(0.1, endSec - startSec);
  let overlap = 0;
  for (const m of musicSegments) {
    const ov = Math.min(endSec, m.endSec) - Math.max(startSec, m.startSec);
    if (ov > 0) overlap += ov;
  }
  return Math.min(1, overlap / dur);
}

function isSentenceEnd(text: string): boolean {
  return /[.!?]["')\]]*$/.test((text || "").trim());
}

export function buildMultimodalShortlist(params: {
  segments: TranscriptSegment[];
  transcriptText: string;
  durationSec: number;
  audioSignals?: AudioSignalsData | null;
  excludeRanges?: Array<{ startMs: number; endMs: number }>;
  maxCandidates?: number;
}): ScoredClipCandidate[] {
  const {
    segments,
    transcriptText,
    durationSec,
    audioSignals = null,
    excludeRanges = [],
    maxCandidates = 24,
  } = params;

  if (!segments || segments.length === 0) return [];

  const totalStart = segments[0].start;
  const totalEnd = segments[segments.length - 1].end;
  const totalDur = Math.max(1, durationSec || 0, totalEnd - totalStart);

  const minClipSec = totalDur < 90 ? Math.max(6, totalDur * 0.28) : 20;
  const maxClipSec = totalDur < 90 ? Math.max(14, totalDur * 0.85) : 65;
  const idealClipSec = totalDur < 90 ? Math.max(10, totalDur * 0.45) : 38;

  // Document-frequency table for TF-IDF distinctiveness across the whole video
  const segCount = Math.max(1, segments.length);
  const docFreq = new Map<string, number>();
  for (const seg of segments) {
    const uniq = new Set(
      (seg.text.toLowerCase().match(/[a-z]{4,}/g) || []).filter((t) => !STOPWORDS.has(t))
    );
    uniq.forEach((tok) => {
      docFreq.set(tok, (docFreq.get(tok) || 0) + 1);
    });
  }

  const events = audioSignals?.events || [];
  const musicSegments = audioSignals?.musicSegments || [];
  const dramaticPauses = audioSignals?.dramaticPauses || [];
  const energyProfile = audioSignals?.energyProfile || [];

  // Precompute sentence-opener indices for clean boundary snapping
  const isOpener = segments.map((seg, idx) => {
    if (idx === 0) return true;
    const prev = segments[idx - 1];
    return isSentenceEnd(prev.text) || seg.start - prev.end >= 0.6;
  });

  const snapOpenerIndex = (idx: number): number => {
    for (let k = idx; k >= Math.max(0, idx - 2); k--) {
      if (isOpener[k]) return k;
    }
    return idx;
  };

  const windowPairs = new Map<string, { i: number; j: number; anchoredEvents: AudioEvent[] }>();

  // 1. Reaction-anchored windows: setup (22-40s) -> punchline -> audience laughter/applause
  for (const ev of events) {
    if (computeMusicOverlapRatio(ev.startSec, ev.endSec, musicSegments) > 0.5) continue;
    const targetEnd = Math.min(totalEnd, ev.endSec + 3.2);
    let endIdx = segments.findIndex((s) => s.end >= targetEnd);
    if (endIdx === -1) endIdx = segments.length - 1;
    // Snap end cleanly to nearest sentence boundary within +6s
    while (
      endIdx + 1 < segments.length &&
      !isSentenceEnd(segments[endIdx].text) &&
      segments[endIdx + 1].end - targetEnd <= 6.0
    ) {
      endIdx++;
    }

    for (const leadSec of [32, 44]) {
      const wantStart = Math.max(totalStart, segments[endIdx].end - leadSec);
      let startIdx = segments.findIndex((s) => s.start >= wantStart);
      if (startIdx === -1) startIdx = 0;
      startIdx = snapOpenerIndex(startIdx);
      const dur = segments[endIdx].end - segments[startIdx].start;
      if (dur >= minClipSec && dur <= maxClipSec + 8) {
        const key = `${startIdx}:${endIdx}`;
        if (!windowPairs.has(key)) {
          windowPairs.set(key, { i: startIdx, j: endIdx, anchoredEvents: [ev] });
        } else {
          windowPairs.get(key)!.anchoredEvents.push(ev);
        }
      }
    }
  }

  // 2. Full-timeline sliding windows (adaptive step keeps even 3h videos sub-15ms)
  const desiredSteps = Math.min(260, Math.max(24, Math.round(totalDur / 14)));
  const stepSec = Math.max(4, totalDur / desiredSteps);
  let nextAllowedStart = -1;

  for (let i = 0; i < segments.length; i++) {
    const rawStart = segments[i].start;
    if (rawStart < nextAllowedStart && !isOpener[i]) continue;
    if (rawStart < nextAllowedStart) continue;
    const startIdx = isOpener[i] ? i : snapOpenerIndex(i);
    const startSec = segments[startIdx].start;
    nextAllowedStart = startSec + stepSec;

    let j = startIdx;
    while (j + 1 < segments.length && segments[j].end - startSec < idealClipSec) {
      j++;
    }
    // Snap ending to complete sentence within maxClipSec
    while (
      j + 1 < segments.length &&
      !isSentenceEnd(segments[j].text) &&
      segments[j + 1].end - startSec <= maxClipSec
    ) {
      j++;
    }

    const dur = segments[j].end - startSec;
    if (dur < minClipSec && totalDur > 14) continue;
    if (dur > maxClipSec + 10) continue;

    const key = `${startIdx}:${j}`;
    if (!windowPairs.has(key)) {
      windowPairs.set(key, { i: startIdx, j, anchoredEvents: [] });
    }
  }

  const evaluated: ScoredClipCandidate[] = [];

  for (const { i, j } of windowPairs.values()) {
    const startSec = segments[i].start;
    const endSec = segments[j].end;
    const dur = endSec - startSec;
    const startMs = Math.round(startSec * 1000);
    const endMs = Math.round(endSec * 1000);

    const overlapsExcluded = excludeRanges.some(
      (r) => Math.max(r.startMs, startMs) < Math.min(r.endMs, endMs) - 2500
    );
    if (overlapsExcluded) continue;

    const musicRatio = computeMusicOverlapRatio(startSec, endSec, musicSegments);
    if (musicRatio > 0.45) continue;

    const slice = segments.slice(i, j + 1);
    const excerpt = slice.map((s) => s.text).join(" ").replace(/\s+/g, " ").trim();
    if (excerpt.length < 25) continue;

    // 1) Audience Reaction Score (0-30)
    let reactionScore = 0;
    const badges: ClipSignalBadge[] = [];
    const seenTypes = new Set<string>();

    for (const ev of events) {
      if (ev.endSec >= startSec - 0.5 && ev.startSec <= endSec + 1.5) {
        const relPos = (ev.peakSec - startSec) / Math.max(1, dur);
        const climaxBonus = relPos >= 0.45 ? 4 : 0;
        const pts =
          ev.type === "laughter"
            ? 24 * ev.confidence + climaxBonus
            : 21 * ev.confidence + climaxBonus;
        reactionScore = Math.min(30, reactionScore + pts);

        if (!seenTypes.has(ev.type)) {
          seenTypes.add(ev.type);
          badges.push({
            type: ev.type,
            label:
              ev.type === "laughter"
                ? "Audience Laughter"
                : ev.type === "applause"
                  ? "Applause"
                  : "Cheering",
            confidence: ev.confidence,
            timestampSec: ev.peakSec,
          });
        }
      }
    }
    if (reactionScore === 0 && /\[(laughter|applause|cheering)\]/i.test(excerpt)) {
      reactionScore = 16;
      badges.push({ type: "laughter", label: "Audience Reaction", confidence: 0.7 });
    }

    // 2) Vocal Delivery Score (0-20)
    let vocalScore = 0;
    const localEnergy = energyProfile.filter((p) => p.t >= startSec && p.t <= endSec);
    let peakZ = 0;
    if (localEnergy.length > 0) {
      let minZ = localEnergy[0].energyZ;
      for (const p of localEnergy) {
        if (p.energyZ > peakZ) peakZ = p.energyZ;
        if (p.energyZ < minZ) minZ = p.energyZ;
      }
      const contrast = Math.max(0, peakZ - minZ);
      vocalScore += Math.min(10, Math.max(0, peakZ * 4.5));
      vocalScore += Math.min(6, contrast * 2.1);
    } else {
      const punctHits = (excerpt.match(/[!?]/g) || []).length;
      vocalScore += Math.min(12, punctHits * 3.5);
    }
    const pauseCount = dramaticPauses.filter(
      (p) => p.startSec >= startSec && p.endSec <= endSec
    ).length;
    if (pauseCount > 0) {
      vocalScore += Math.min(4, pauseCount * 2);
      badges.push({ type: "dramatic_pause", label: "Dramatic Pause" });
    }
    if (peakZ >= 1.25) {
      badges.push({ type: "high_energy", label: "High Vocal Energy" });
    }
    vocalScore = Math.min(20, vocalScore);

    // 3) Hook & Structure Score (0-25)
    let structureScore = 0;
    const openingWords = excerpt.split(/\s+/).slice(0, 14).join(" ");
    const hasStrongHook =
      /\?/.test(openingWords) ||
      /^(have you ever|imagine|here's the thing|listen|look at|one day|what if|think about|the truth is|let me tell you|you know what)\b/i.test(
        openingWords
      ) ||
      /\b(imagine|picture this|here is why|the secret|never forget)\b/i.test(openingWords);
    if (hasStrongHook) {
      structureScore += 8;
      badges.push({ type: "strong_hook", label: "Strong Hook" });
    }
    const midThoughtStart =
      /^[a-z]/.test(excerpt) ||
      /^(and so|so like|like i said|as i mentioned|but anyway|secondly|number two|and then he)\b/i.test(
        excerpt
      );
    if (midThoughtStart) structureScore -= 7;
    if (isSentenceEnd(excerpt)) structureScore += 6;
    else structureScore -= 5;

    const durDiff = Math.abs(dur - idealClipSec);
    const durScore = Math.max(0, 11 - (durDiff / Math.max(12, idealClipSec)) * 9);
    structureScore = Math.max(0, Math.min(25, structureScore + durScore));

    // 4) Content Salience Score (0-25)
    let salienceScore = 0;
    const toks = (excerpt.toLowerCase().match(/[a-z]{4,}/g) || []).filter(
      (t) => !STOPWORDS.has(t)
    );
    if (toks.length > 0) {
      let idfSum = 0;
      const uniq = new Set(toks);
      uniq.forEach((tok) => {
        const df = docFreq.get(tok) || 1;
        idfSum += Math.log((segCount + 1) / (df + 0.5));
      });
      const avgIdf = idfSum / Math.max(1, uniq.size);
      salienceScore += Math.min(12, Math.max(2, avgIdf * 3.1));
    }
    if (/\b(not\s+\w+,\s+but|instead of|the problem is|what actually)\b/i.test(excerpt)) {
      salienceScore += 4;
    }
    if (/\b(this week|today|tomorrow|remember|jesus|grace|peace|hope|love|faith|forgive)\b/i.test(excerpt)) {
      salienceScore += 5;
    }
    const sents = splitCleanSentences(excerpt);
    if (sents.some((s) => s.split(/\s+/).length <= 12 && s.length >= 25)) {
      salienceScore += 4; // Quotable punchy sentence
    }
    if (
      /\b(announcements?|parking lot|coffee in the lobby|give online|offering bucket|check[- ]?in|sign up at|next slide|turn off your phone)\b/i.test(
        excerpt
      )
    ) {
      salienceScore -= 15;
    }
    salienceScore = Math.max(0, Math.min(25, salienceScore));

    const musicPenalty = musicRatio * 40;
    const totalScore = Math.max(
      1,
      Math.min(100, Math.round(reactionScore + vocalScore + structureScore + salienceScore - musicPenalty))
    );

    const hasLaughter = badges.some((b) => b.type === "laughter");
    const category = classifyCategory(excerpt, hasLaughter);
    const title = buildHookTitle(excerpt, startSec);
    const pos = computePositionMetadata(startMs, endMs, totalDur);
    const { topic, theme, overview } = inferClipTopicAndTheme(excerpt, title, hasLaughter);

    const whyParts: string[] = [];
    if (hasLaughter) whyParts.push("Captures comedic setup + audience laughter");
    else if (badges.some((b) => b.type === "applause" || b.type === "cheering")) {
      whyParts.push("High-resonance moment backed by crowd applause");
    }
    if (badges.some((b) => b.type === "high_energy")) whyParts.push("Strong vocal emphasis");
    if (badges.some((b) => b.type === "strong_hook")) whyParts.push("Engaging standalone opener");
    if (whyParts.length === 0) whyParts.push("Self-contained message highlight");

    evaluated.push({
      title,
      category,
      startMs,
      endMs,
      transcriptExcerpt: excerpt,
      score: totalScore,
      metadata: {
        overview,
        topic,
        theme,
        whyClippable: whyParts.join(" · "),
        positionSection: pos.positionSection,
        positionPercent: pos.positionPercent,
        score: totalScore,
        signals: badges,
      },
    });
  }

  if (evaluated.length === 0) {
    const first = segments[0];
    const last = segments[segments.length - 1];
    const startMs = Math.round(first.start * 1000);
    const endMs = Math.round(last.end * 1000);
    const excerpt = transcriptText.slice(0, 320);
    const pos = computePositionMetadata(startMs, endMs, totalDur);
    const { topic, theme, overview } = inferClipTopicAndTheme(excerpt, "Opening Message Highlight");
    return [
      {
        title: "Opening Message Highlight",
        category: "Inspirational",
        startMs,
        endMs,
        transcriptExcerpt: excerpt,
        score: 50,
        metadata: {
          overview,
          topic,
          theme,
          whyClippable: "Primary highlight segment",
          positionSection: pos.positionSection,
          positionPercent: pos.positionPercent,
          score: 50,
          signals: [],
        },
      },
    ];
  }

  // Sort by composite score descending
  evaluated.sort((a, b) => b.score - a.score);

  // Build timeline-balanced shortlist so Beginning/Early/Middle/Late/Ending are all represented
  const shortlist: ScoredClipCandidate[] = [];
  const sections: VideoPositionSection[] = ["Beginning", "Early", "Middle", "Late", "Ending"];
  const overlapsAny = (list: ScoredClipCandidate[], cand: ScoredClipCandidate, padMs = 4000) =>
    list.some((c) => Math.max(c.startMs, cand.startMs) < Math.min(c.endMs, cand.endMs) - padMs);

  // First pass: top representative per section
  for (const sec of sections) {
    const bestInSec = evaluated.find(
      (c) => c.metadata.positionSection === sec && !overlapsAny(shortlist, c, 3000)
    );
    if (bestInSec) shortlist.push(bestInSec);
  }

  // Second pass: fill remaining shortlist up to maxCandidates by score (allowing mild overlap across alternatives so LLM can pick boundaries)
  for (const cand of evaluated) {
    if (shortlist.length >= maxCandidates) break;
    if (shortlist.includes(cand)) continue;
    const tooClose = shortlist.some(
      (c) => Math.abs(c.startMs - cand.startMs) < 12000 && Math.abs(c.endMs - cand.endMs) < 12000
    );
    if (!tooClose) shortlist.push(cand);
  }

  return shortlist.sort((a, b) => a.startMs - b.startMs);
}

export function selectMultimodalClips(params: {
  segments: TranscriptSegment[];
  transcriptText: string;
  durationSec: number;
  audioSignals?: AudioSignalsData | null;
  count?: number;
  excludeRanges?: Array<{ startMs: number; endMs: number }>;
}): ScoredClipCandidate[] {
  const { segments, transcriptText, durationSec, audioSignals, count, excludeRanges = [] } = params;
  const totalDur = Math.max(
    1,
    durationSec || 0,
    segments.length > 0 ? segments[segments.length - 1].end : 0
  );
  const targetCount = count ?? computeTargetClipCount(totalDur);

  const shortlist = buildMultimodalShortlist({
    segments,
    transcriptText,
    durationSec: totalDur,
    audioSignals,
    excludeRanges,
    maxCandidates: Math.max(24, targetCount * 4),
  });

  if (shortlist.length === 0) return [];

  const chosen: ScoredClipCandidate[] = [];
  const coveredSections = new Set<VideoPositionSection>();
  const pool = [...shortlist];

  while (chosen.length < targetCount && pool.length > 0) {
    // Score with gentle timeline-diversity bonus so clips span the whole talk
    let bestIdx = -1;
    let bestEffective = -1;
    for (let idx = 0; idx < pool.length; idx++) {
      const cand = pool[idx];
      const overlaps = chosen.some(
        (c) => Math.max(c.startMs, cand.startMs) < Math.min(c.endMs, cand.endMs) - 3000
      );
      if (overlaps) continue;
      // Avoid picking weak logistics filler once we already have at least 1 good clip
      if (chosen.length >= 1 && cand.score < 22) continue;

      const diversityBonus = coveredSections.has(cand.metadata.positionSection) ? 0 : 7;
      const eff = cand.score + diversityBonus;
      if (eff > bestEffective) {
        bestEffective = eff;
        bestIdx = idx;
      }
    }
    if (bestIdx === -1) break;
    const picked = pool.splice(bestIdx, 1)[0];
    chosen.push(picked);
    coveredSections.add(picked.metadata.positionSection);
  }

  return chosen.sort((a, b) => a.startMs - b.startMs);
}
