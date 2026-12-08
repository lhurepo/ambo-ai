import {
  ASSET_TYPES,
  type AssetType,
  type AudioSignalsData,
  type ClipCategory,
  type TranscriptSegment,
} from "../types";
import { callLlmCompletion, type LlmConfig } from "./provider";
import {
  buildMultimodalShortlist,
  computePositionMetadata,
  computeTargetClipCount,
  type ScoredClipCandidate,
} from "./clip-scoring";
import {
  generateOfflineBundle,
  selectOfflineClips,
  type GeneratedClipCandidate,
} from "./offline-engine";

export type EffectivePromptMap = Record<string, { promptText: string; isCustom: boolean }>;

export function extractJsonBlock(raw: string): Record<string, unknown> | null {
  const cleaned = raw
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```\s*$/i, "");
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function getPromptText(
  userPrompts: EffectivePromptMap | undefined,
  key: string,
  fallback: string
): string {
  return userPrompts?.[key]?.promptText?.trim() || fallback;
}

const VALID_CLIP_CATEGORIES = new Set<Exclude<ClipCategory, "userCreated">>([
  "Application",
  "Inspirational",
  "Pastoral",
  "Teaching",
  "Humor & Story",
]);

function normalizeClipCategory(
  raw: unknown,
  fallback: Exclude<ClipCategory, "userCreated">
): Exclude<ClipCategory, "userCreated"> {
  if (typeof raw === "string" && VALID_CLIP_CATEGORIES.has(raw as Exclude<ClipCategory, "userCreated">)) {
    return raw as Exclude<ClipCategory, "userCreated">;
  }
  return fallback;
}

function formatShortlistForLlm(shortlist: ScoredClipCandidate[]): string {
  return shortlist
    .map((c, idx) => {
      const dur = Math.max(1, Math.round((c.endMs - c.startMs) / 1000));
      const cues = (c.metadata.signals || [])
        .map((s) => {
          if (typeof s.timestampSec === "number") {
            const m = Math.floor(s.timestampSec / 60);
            const sec = Math.floor(s.timestampSec % 60);
            const pct = typeof s.confidence === "number" ? ` ${Math.round(s.confidence * 100)}%` : "";
            return `${s.label} @ ${m}:${String(sec).padStart(2, "0")}${pct}`;
          }
          return s.label;
        })
        .join(", ");
      const cueStr = cues ? ` | Cues: ${cues}` : "";
      return `[#${idx} | ${c.startMs}-${c.endMs}ms | ${c.metadata.positionSection} (${c.metadata.positionPercent}%) | ${dur}s | Score ${c.score}${cueStr}]\nTopic hint: ${c.metadata.topic} (${c.metadata.theme})\nText: ${c.transcriptExcerpt}`;
    })
    .join("\n\n");
}

function mergeLlmRerankedClips(
  rawParsed: unknown,
  shortlist: ScoredClipCandidate[],
  totalDur: number,
  maxClips: number
): GeneratedClipCandidate[] {
  if (!Array.isArray(rawParsed) || shortlist.length === 0) return [];

  const scoredResults: Array<GeneratedClipCandidate & { fusedScore: number }> = [];

  for (const item of rawParsed) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    let base: ScoredClipCandidate | undefined;
    const candIdx = Number(obj.candidateIndex);
    if (Number.isInteger(candIdx) && candIdx >= 0 && candIdx < shortlist.length) {
      base = shortlist[candIdx];
    }

    const rawStart = Number(obj.startMs);
    const rawEnd = Number(obj.endMs);
    if (!base && Number.isFinite(rawStart) && Number.isFinite(rawEnd)) {
      base = shortlist.find(
        (c) => Math.max(c.startMs, rawStart) < Math.min(c.endMs, rawEnd)
      );
    }
    if (!base) continue;

    let startMs = base.startMs;
    let endMs = base.endMs;
    if (Number.isFinite(rawStart) && Number.isFinite(rawEnd) && rawEnd > rawStart + 4000) {
      const clampedStart = Math.max(0, Math.max(base.startMs - 8000, Math.round(rawStart)));
      const clampedEnd = Math.min(base.endMs + 8000, Math.round(rawEnd));
      if (clampedEnd > clampedStart + 4000) {
        startMs = clampedStart;
        endMs = clampedEnd;
      }
    }

    const llmScoreRaw = Number(obj.llmScore);
    const llmScore10 = Number.isFinite(llmScoreRaw)
      ? Math.max(1, Math.min(10, llmScoreRaw))
      : 7;
    const fusedScore = Math.round(llmScore10 * 10 * 0.6 + base.score * 0.4);

    const pos = computePositionMetadata(startMs, endMs, totalDur);
    const title =
      typeof obj.title === "string" && obj.title.trim()
        ? obj.title.trim().slice(0, 90)
        : base.title;
    const category = normalizeClipCategory(obj.category, base.category);
    const topic =
      typeof obj.topic === "string" && obj.topic.trim()
        ? obj.topic.trim().slice(0, 60)
        : base.metadata.topic;
    const theme =
      typeof obj.theme === "string" && obj.theme.trim()
        ? obj.theme.trim().slice(0, 60)
        : base.metadata.theme;
    const overview =
      typeof obj.overview === "string" && obj.overview.trim()
        ? obj.overview.trim().slice(0, 280)
        : base.metadata.overview;
    const whyClippable =
      typeof obj.whyClippable === "string" && obj.whyClippable.trim()
        ? obj.whyClippable.trim().slice(0, 180)
        : base.metadata.whyClippable;
    const transcriptExcerpt =
      typeof obj.transcriptExcerpt === "string" && obj.transcriptExcerpt.trim().length > 15
        ? obj.transcriptExcerpt.trim()
        : base.transcriptExcerpt;

    scoredResults.push({
      title,
      category,
      startMs,
      endMs,
      transcriptExcerpt,
      fusedScore,
      metadata: {
        overview,
        topic,
        theme,
        whyClippable,
        positionSection: pos.positionSection,
        positionPercent: pos.positionPercent,
        score: fusedScore,
        signals: base.metadata.signals,
      },
    });
  }

  scoredResults.sort((a, b) => b.fusedScore - a.fusedScore);
  const picked: GeneratedClipCandidate[] = [];
  for (const cand of scoredResults) {
    if (picked.length >= maxClips) break;
    const overlaps = picked.some(
      (c) => Math.max(c.startMs, cand.startMs) < Math.min(c.endMs, cand.endMs) - 3000
    );
    if (!overlaps) {
      picked.push({
        title: cand.title,
        category: cand.category,
        startMs: cand.startMs,
        endMs: cand.endMs,
        transcriptExcerpt: cand.transcriptExcerpt,
        metadata: cand.metadata,
      });
    }
  }
  return picked.sort((a, b) => a.startMs - b.startMs);
}

export async function generateAllSermonResources(params: {
  title: string;
  text: string;
  segments: TranscriptSegment[];
  durationSec: number;
  config: LlmConfig;
  userPrompts?: EffectivePromptMap;
  audioSignals?: AudioSignalsData | null;
}): Promise<{
  topic: string;
  assets: Record<string, string>;
  clips: GeneratedClipCandidate[];
}> {
  const { title, text, segments, durationSec, config, userPrompts, audioSignals = null } = params;

  // Always compute offline fallback first so every asset is guaranteed populated
  const fallback = generateOfflineBundle({ title, text, segments, durationSec, audioSignals });

  if (config.provider === "offline") {
    return fallback;
  }

  try {
    const truncated = text.slice(0, 60000);
    const totalDur = Math.max(
      1,
      durationSec || 0,
      segments.length > 0 ? segments[segments.length - 1].end : 0
    );
    const targetClipCount = computeTargetClipCount(totalDur);
    const shortlist =
      segments.length > 0
        ? buildMultimodalShortlist({
            segments,
            transcriptText: text,
            durationSec: totalDur,
            audioSignals,
            maxCandidates: Math.min(24, Math.max(12, targetClipCount * 3)),
          })
        : [];

    const globalVoice = getPromptText(
      userPrompts,
      "global_system",
      "You are a seasoned ministry communications director helping a local church turn a sermon into faithful, practical resources."
    );

    const schemaLines = ASSET_TYPES.map((k) => {
      const instruction = getPromptText(userPrompts, k, k.replace(/_/g, " "));
      return `  ${JSON.stringify(k)}: ${JSON.stringify(instruction)}`;
    }).join(",\n");

    const promptCore = `Sermon Title: "${title}"
Transcript / Manuscript:
"""
${truncated}
"""

Follow each custom prompt instruction below when writing its Markdown string value. Return ONLY a valid JSON object:
{
  "topic": "2-4 word topic tag (e.g. Peace & Trust)",
${schemaLines}
}`;

    const rawAssets = await callLlmCompletion(
      config,
      [
        {
          role: "system",
          content: `${globalVoice}\nReturn strictly valid JSON matching the requested schema keys. Format values cleanly with Markdown.`,
        },
        { role: "user", content: promptCore },
      ],
      { jsonMode: true, maxTokens: 8192, temperature: 0.45, timeoutMs: 120000 }
    );

    const parsed = extractJsonBlock(rawAssets);
    if (parsed) {
      const mergedAssets = { ...fallback.assets };
      for (const k of Object.keys(fallback.assets)) {
        if (typeof parsed[k] === "string" && (parsed[k] as string).trim().length > 10) {
          mergedAssets[k] = parsed[k] as string;
        }
      }
      const topic =
        typeof parsed.topic === "string" && parsed.topic.trim() ? parsed.topic.trim() : fallback.topic;

      let chosenClips = fallback.clips;
      if (shortlist.length > 0) {
        try {
          const clipInstruction = getPromptText(
            userPrompts,
            "clips",
            `Select up to ${targetClipCount} high-impact vertical video clips spanning the video.`
          );
          const candidateBlock = formatShortlistForLlm(shortlist);
          const clipRaw = await callLlmCompletion(
            config,
            [
              { role: "system", content: `${globalVoice}\nReturn strictly valid JSON.` },
              {
                role: "user",
                content: `${clipInstruction}
Video length: ${Math.round(totalDur)}s. Target clip count: up to ${targetClipCount} non-overlapping clips (never more than ${targetClipCount}; pick fewer only if fewer are truly compelling). Prioritize moments with audience reactions (laughter, applause), vocal energy, standalone clarity, and span across the whole video.

From the multimodal candidate windows below, return JSON:
{"clips":[{"candidateIndex":0,"startMs":number,"endMs":number,"title":"4-6 word hook","category":"Application|Inspirational|Pastoral|Teaching|Humor & Story","topic":"2-4 word topic","theme":"Overarching theme","overview":"1-2 sentence high-level summary of what happens in the clip","whyClippable":"Why this moment works well as a clip","llmScore":9,"transcriptExcerpt":"exact words"}]}

Candidates:
${candidateBlock.slice(0, 28000)}`,
              },
            ],
            { jsonMode: true, maxTokens: 2500, temperature: 0.3, timeoutMs: 55000 }
          );
          const parsedClips = extractJsonBlock(clipRaw);
          if (parsedClips && Array.isArray(parsedClips.clips) && parsedClips.clips.length > 0) {
            const valid = mergeLlmRerankedClips(
              parsedClips.clips,
              shortlist,
              totalDur,
              targetClipCount
            );
            if (valid.length > 0) {
              chosenClips = valid;
            }
          }
        } catch {
          // Keep offline multimodal clips
        }
      }

      return { topic, assets: mergedAssets, clips: chosenClips };
    }
  } catch (err) {
    console.warn("[Ambo AI] LLM generation failed, using offline fallback:", err);
  }

  return fallback;
}

export async function regenerateSingleAsset(params: {
  title: string;
  text: string;
  assetType: AssetType;
  customInstruction?: string;
  config: LlmConfig;
  userPrompts?: EffectivePromptMap;
}): Promise<string> {
  const { title, text, assetType, customInstruction, config, userPrompts } = params;
  const fallback = generateOfflineBundle({
    title,
    text,
    segments: [],
    durationSec: 180,
  });

  const savedRule = getPromptText(userPrompts, assetType, "");
  const globalVoice = getPromptText(
    userPrompts,
    "global_system",
    "You are Ambo AI, a pastoral & church communications assistant for The Garden Church in Boston."
  );

  if (config.provider === "offline") {
    const base = fallback.assets[assetType] || fallback.assets.overview;
    const note = customInstruction || (userPrompts?.[assetType]?.isCustom ? savedRule : "");
    return note
      ? `${base}\n\n---\n*Offline preview (custom prompt saved: "${note.slice(0, 140)}"). Sign in via \`claude auth login\` or configure Gemini in API keys for full AI generation.*`
      : base;
  }

  const label = assetType.replace(/_/g, " ");
  const result = await callLlmCompletion(
    config,
    [
      {
        role: "system",
        content: `${globalVoice}\nWrite clear, biblically faithful, well-formatted Markdown matching the user's saved prompt.`,
      },
      {
        role: "user",
        content: `Generate the "${label}" resource for the sermon "${title}".
Saved generation prompt (follow carefully):
${savedRule || `Create a helpful ${label} resource.`}
${customInstruction ? `\nAdditional instruction for this run: ${customInstruction}` : ""}

Sermon text:
"""
${text.slice(0, 60000)}
"""`,
      },
    ],
    { temperature: 0.6, maxTokens: 4096, timeoutMs: 90000 }
  );

  return result.trim() || fallback.assets[assetType] || "";
}

export async function findMoreClipCandidates(params: {
  title?: string;
  segments: TranscriptSegment[];
  transcriptText: string;
  durationSec?: number;
  audioSignals?: AudioSignalsData | null;
  existingRanges: Array<{ startMs: number; endMs: number }>;
  config: LlmConfig;
}): Promise<GeneratedClipCandidate[]> {
  const {
    title = "",
    segments,
    transcriptText,
    durationSec = 0,
    audioSignals = null,
    existingRanges,
    config,
  } = params;
  const totalDur = Math.max(
    1,
    durationSec || 0,
    segments.length > 0 ? segments[segments.length - 1].end : 0
  );

  const offlineFallback = selectOfflineClips(
    segments,
    transcriptText,
    3,
    existingRanges,
    totalDur,
    audioSignals
  );

  if (config.provider === "offline" || segments.length === 0) {
    return offlineFallback;
  }

  try {
    const shortlist = buildMultimodalShortlist({
      segments,
      transcriptText,
      durationSec: totalDur,
      audioSignals,
      excludeRanges: existingRanges,
      maxCandidates: 12,
    });
    if (shortlist.length === 0) return offlineFallback;

    const raw = await callLlmCompletion(
      config,
      [
        { role: "system", content: "You select engaging standalone short video clips. Return strictly valid JSON." },
        {
          role: "user",
          content: `Select up to 3 new non-overlapping highlight clips from "${title || "this video"}" from the candidates below. Return JSON:
{"clips":[{"candidateIndex":0,"startMs":number,"endMs":number,"title":"4-6 word hook","category":"Application|Inspirational|Pastoral|Teaching|Humor & Story","topic":"2-4 word topic","theme":"Overarching theme","overview":"1-2 sentence summary","whyClippable":"Why this moment works","llmScore":8,"transcriptExcerpt":"exact words"}]}

Candidates:
${formatShortlistForLlm(shortlist).slice(0, 18000)}`,
        },
      ],
      { jsonMode: true, maxTokens: 1500, temperature: 0.3, timeoutMs: 35000 }
    );

    const parsed = extractJsonBlock(raw);
    if (parsed && Array.isArray(parsed.clips)) {
      const merged = mergeLlmRerankedClips(parsed.clips, shortlist, totalDur, 3);
      if (merged.length > 0) return merged;
    }
  } catch {
    // Fallback cleanly to multimodal offline selection
  }

  return offlineFallback;
}
