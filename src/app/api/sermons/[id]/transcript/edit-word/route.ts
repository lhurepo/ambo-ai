import { NextResponse } from "next/server";
import crypto from "crypto";
import { and, eq } from "drizzle-orm";
import { db, ensureDbInitialized } from "@/lib/db";
import { clips, sermons } from "@/lib/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { isValidUuid, safeErrorResponse } from "@/lib/security";
import type { TranscriptSegment, TranscriptWord } from "@/lib/types";

type EditWordAction = "update" | "split" | "merge_next" | "merge_prev" | "delete";

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    ensureDbInitialized();

    const { id } = await context.params;
    if (!isValidUuid(id)) {
      return NextResponse.json({ error: "Invalid sermon id" }, { status: 400 });
    }
    const sermon = db
      .select()
      .from(sermons)
      .where(and(eq(sermons.id, id), eq(sermons.userId, user.id)))
      .get();
    if (!sermon) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const body = await req.json();
    const segmentIdx = Number(body.segmentIdx);
    const wordIdx = Number(body.wordIdx);
    const action = (body.action || "update") as EditWordAction;

    const segments: TranscriptSegment[] = sermon.segmentsJson ? JSON.parse(sermon.segmentsJson) : [];
    const seg = segments[segmentIdx];
    if (!seg || !Array.isArray(seg.words) || !seg.words[wordIdx]) {
      return NextResponse.json({ error: "Word position not found" }, { status: 404 });
    }

    const targetWord = seg.words[wordIdx];
    let affectedStart = targetWord.start;
    let affectedEnd = targetWord.end;

    if (action === "update") {
      const cleanedWord = String(body.newWord ?? "").trim();
      if (!cleanedWord) {
        return NextResponse.json({ error: "Word cannot be empty" }, { status: 400 });
      }
      targetWord.word = cleanedWord;

      const hasStart = typeof body.start === "number" && Number.isFinite(body.start);
      const hasEnd = typeof body.end === "number" && Number.isFinite(body.end);
      if (hasStart || hasEnd) {
        const nextStart = hasStart ? Math.max(0, Number(body.start)) : targetWord.start;
        const nextEnd = hasEnd ? Math.max(nextStart + 0.05, Number(body.end)) : Math.max(nextStart + 0.05, targetWord.end);
        targetWord.start = Number(nextStart.toFixed(3));
        targetWord.end = Number(nextEnd.toFixed(3));
        affectedStart = Math.min(affectedStart, targetWord.start);
        affectedEnd = Math.max(affectedEnd, targetWord.end);
      }
    } else if (action === "split") {
      const rawParts: string[] = Array.isArray(body.parts)
        ? body.parts.map((p: unknown) => String(p ?? "").trim()).filter(Boolean)
        : String(body.newWord ?? targetWord.word)
            .trim()
            .split(/\s+/)
            .filter(Boolean);
      if (rawParts.length < 2) {
        return NextResponse.json(
          { error: "Provide at least two words separated by spaces to split." },
          { status: 400 }
        );
      }

      const wStart = Math.max(0, targetWord.start);
      const wEnd = Math.max(wStart + rawParts.length * 0.05, targetWord.end);
      const totalDur = wEnd - wStart;
      const weights = rawParts.map((t) => Math.max(1, t.length));
      const totalWeight = weights.reduce((a, b) => a + b, 0);

      let cursor = wStart;
      const replacementWords: TranscriptWord[] = rawParts.map((tok, idx) => {
        const isLast = idx === rawParts.length - 1;
        const sliceDur = Math.max(0.05, (weights[idx] / totalWeight) * totalDur);
        const nextEnd = isLast ? wEnd : Math.min(wEnd - (rawParts.length - 1 - idx) * 0.05, cursor + sliceDur);
        const item: TranscriptWord = {
          id: `${targetWord.id}-${idx}-${crypto.randomUUID().slice(0, 4)}`,
          word: tok,
          start: Number(cursor.toFixed(3)),
          end: Number(Math.max(cursor + 0.05, nextEnd).toFixed(3)),
          probability: targetWord.probability,
        };
        cursor = item.end;
        return item;
      });
      seg.words.splice(wordIdx, 1, ...replacementWords);
      affectedEnd = Math.max(affectedEnd, wEnd);
    } else if (action === "merge_next" || action === "merge_prev") {
      const otherIdx = action === "merge_next" ? wordIdx + 1 : wordIdx - 1;
      if (otherIdx < 0 || otherIdx >= seg.words.length) {
        return NextResponse.json({ error: "Adjacent word not found to merge." }, { status: 400 });
      }
      const loIdx = Math.min(wordIdx, otherIdx);
      const hiIdx = Math.max(wordIdx, otherIdx);
      const first = seg.words[loIdx];
      const second = seg.words[hiIdx];
      const joinWithSpace = body.joinWithSpace !== false;
      const explicitText = typeof body.newWord === "string" ? body.newWord.trim() : "";
      const mergedText =
        explicitText || (joinWithSpace ? `${first.word} ${second.word}`.trim() : `${first.word}${second.word}`);

      const mergedWord: TranscriptWord = {
        id: first.id,
        word: mergedText,
        start: Number(Math.min(first.start, second.start).toFixed(3)),
        end: Number(Math.max(first.end, second.end).toFixed(3)),
        probability: first.probability,
      };
      affectedStart = Math.min(affectedStart, mergedWord.start);
      affectedEnd = Math.max(affectedEnd, mergedWord.end);
      seg.words.splice(loIdx, 2, mergedWord);
    } else if (action === "delete") {
      if (seg.words.length <= 1) {
        return NextResponse.json(
          { error: "Cannot delete the only word in a segment." },
          { status: 400 }
        );
      }
      seg.words.splice(wordIdx, 1);
    } else {
      return NextResponse.json({ error: "Unsupported edit action." }, { status: 400 });
    }

    seg.text = seg.words.map((w) => w.word).join(" ");
    if (seg.words.length > 0) {
      seg.start = seg.words[0].start;
      seg.end = seg.words[seg.words.length - 1].end;
    }
    const fullText = segments.map((s) => s.text).join(" ").trim();
    const now = Date.now();

    db.update(sermons)
      .set({
        segmentsJson: JSON.stringify(segments),
        transcriptText: fullText,
        updatedAt: now,
      })
      .where(eq(sermons.id, id))
      .run();

    // Update excerpts and mark overlapping completed renders as needing re-render
    const allWords = segments.flatMap((s) => s.words || []);
    const sermonClips = db.select().from(clips).where(eq(clips.sermonId, id)).all();
    for (const c of sermonClips) {
      const startSec = c.startMs / 1000;
      const endSec = c.endMs / 1000;
      const overlapsEdited = affectedEnd > startSec && affectedStart < endSec;
      if (!overlapsEdited) continue;

      const excerpt = allWords
        .filter((w) => w.end > startSec && w.start < endSec)
        .map((w) => w.word)
        .join(" ")
        .trim();

      const clipUpdates: {
        transcriptExcerpt?: string;
        renderStatus?: string;
        updatedAt: number;
      } = { updatedAt: now };

      if (excerpt || c.transcriptExcerpt) {
        clipUpdates.transcriptExcerpt = excerpt;
      }
      if (c.renderStatus === "completed") {
        clipUpdates.renderStatus = "pending";
      }

      db.update(clips).set(clipUpdates).where(eq(clips.id, c.id)).run();
    }

    return NextResponse.json({ ok: true, segments, transcriptText: fullText });
  } catch (err) {
    return safeErrorResponse(err, "Could not update transcript word.");
  }
}
