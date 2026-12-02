"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  Download,
  Edit3,
  FileDown,
  FolderOpen,
  Loader2,
  Maximize2,
  Minimize2,
  RefreshCw,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import { MarkdownView } from "@/components/ui/MarkdownView";
import { useToast } from "@/components/ui/ToastProvider";
import { copyToClipboard } from "@/lib/clipboard";
import { countWords } from "@/lib/desktop";
import {
  fetchExportPreferences,
  revealPathInFinder,
  saveBlobWithMode,
} from "@/lib/client-download";
import { MAX_CUSTOM_INSTRUCTION_CHARS, MAX_PROMPT_CHARS, type AssetType } from "@/lib/types";

interface AssetPanelProps {
  sermonId: string;
  assetType: AssetType;
  title: string;
  content: string;
  onUpdated: (assetType: AssetType, newContent: string) => void;
  extraHeader?: React.ReactNode;
}

export function AssetPanel({
  sermonId,
  assetType,
  title,
  content,
  onUpdated,
  extraHeader,
}: AssetPanelProps) {
  const { success, error: toastError } = useToast();
  const [copied, setCopied] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(content);
  const [dirtyEdit, setDirtyEdit] = useState(false);
  const [editSaveState, setEditSaveState] = useState<"idle" | "saving" | "saved">("idle");

  const [showCustomPrompt, setShowCustomPrompt] = useState(false);
  const [customInstruction, setCustomInstruction] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [savedNotice, setSavedNotice] = useState<{ savedPath: string; displayPath: string } | null>(
    null
  );

  // Saved permanent prompt rule editor
  const [showDefaultRule, setShowDefaultRule] = useState(false);
  const [ruleText, setRuleText] = useState("");
  const [ruleLoadedKey, setRuleLoadedKey] = useState<string | null>(null);
  const [ruleIsCustom, setRuleIsCustom] = useState(false);
  const [savingRule, setSavingRule] = useState(false);
  const [ruleDirty, setRuleDirty] = useState(false);
  const [ruleSaveState, setRuleSaveState] = useState<"idle" | "saving" | "saved">("idle");
  const [expandRule, setExpandRule] = useState(false);

  const draftRef = useRef(draft);
  draftRef.current = draft;
  const dirtyEditRef = useRef(dirtyEdit);
  dirtyEditRef.current = dirtyEdit;
  const ruleTextRef = useRef(ruleText);
  ruleTextRef.current = ruleText;
  const ruleDirtyRef = useRef(ruleDirty);
  ruleDirtyRef.current = ruleDirty;
  const lastSavedEditRef = useRef(content);
  const lastSavedRuleRef = useRef("");

  // Sync draft when switching tabs/assets or receiving fresh content while not dirty
  useEffect(() => {
    if (!dirtyEditRef.current) {
      setDraft(content);
      lastSavedEditRef.current = content;
    }
  }, [content, assetType, sermonId]);

  useEffect(() => {
    setEditing(false);
    setDirtyEdit(false);
    setEditSaveState("idle");
    setShowDefaultRule(false);
    setRuleLoadedKey(null);
    setRuleDirty(false);
    setRuleSaveState("idle");
  }, [assetType, sermonId]);

  const persistManualContent = useCallback(
    async (textToSave: string, keepalive = false) => {
      if (textToSave === lastSavedEditRef.current) {
        setDirtyEdit(false);
        setEditSaveState("saved");
        return;
      }
      setEditSaveState("saving");
      try {
        const res = await fetch(`/api/sermons/${sermonId}/assets/regenerate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          keepalive,
          body: JSON.stringify({ assetType, manualContent: textToSave }),
        });
        if (!res.ok) throw new Error("Could not save edits");
        const data = await res.json().catch(() => ({ content: textToSave }));
        const saved = typeof data.content === "string" ? data.content : textToSave;
        lastSavedEditRef.current = saved;
        setDirtyEdit(false);
        setEditSaveState("saved");
        onUpdated(assetType, saved);
      } catch {
        setEditSaveState("idle");
      }
    },
    [sermonId, assetType, onUpdated]
  );

  const persistRule = useCallback(
    async (textToSave: string, keepalive = false) => {
      const trimmed = textToSave.trim();
      if (!trimmed || trimmed === lastSavedRuleRef.current.trim()) {
        setRuleDirty(false);
        return;
      }
      setRuleSaveState("saving");
      try {
        const res = await fetch("/api/prompts/generation", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          keepalive,
          body: JSON.stringify({ assetType, promptText: trimmed }),
        });
        if (res.ok) {
          lastSavedRuleRef.current = trimmed;
          setRuleIsCustom(true);
          setRuleDirty(false);
          setRuleSaveState("saved");
        } else {
          setRuleSaveState("idle");
        }
      } catch {
        setRuleSaveState("idle");
      }
    },
    [assetType]
  );

  // Debounced auto-save for resource edits
  useEffect(() => {
    if (!editing || !dirtyEdit) return;
    const timer = setTimeout(() => {
      void persistManualContent(draftRef.current, false);
    }, 650);
    return () => clearTimeout(timer);
  }, [editing, dirtyEdit, draft, persistManualContent]);

  // Debounced auto-save for prompt rule edits
  useEffect(() => {
    if (!showDefaultRule || !ruleDirty) return;
    const timer = setTimeout(() => {
      void persistRule(ruleTextRef.current, false);
    }, 750);
    return () => clearTimeout(timer);
  }, [showDefaultRule, ruleDirty, ruleText, persistRule]);

  // Flush pending edits on unmount or window close
  useEffect(() => {
    const flushAll = () => {
      if (dirtyEditRef.current) {
        void persistManualContent(draftRef.current, true);
      }
      if (ruleDirtyRef.current && ruleTextRef.current.trim()) {
        void persistRule(ruleTextRef.current, true);
      }
    };
    window.addEventListener("beforeunload", flushAll);
    return () => {
      window.removeEventListener("beforeunload", flushAll);
      flushAll();
    };
  }, [persistManualContent, persistRule]);

  const handleCopy = async () => {
    const ok = await copyToClipboard(editing ? draft : content || "");
    if (ok) {
      setCopied(true);
      success("Copied to clipboard.");
      setTimeout(() => setCopied(false), 1800);
    } else {
      toastError("Clipboard access was blocked by the browser.");
    }
  };

  const handleDownloadMd = async () => {
    setSavedNotice(null);
    const mdText = `# ${title}\n\n${editing ? draft : content}`;
    const prefs = await fetchExportPreferences();
    if (prefs.exportMode === "folder" && prefs.pdfExportDir) {
      const res = await fetch("/api/system/folders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_markdown",
          fileName: `${assetType}.md`,
          content: mdText,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setSavedNotice({ savedPath: data.savedPath, displayPath: data.displayPath });
      } else {
        toastError(data.error || "Could not save Markdown file.");
      }
      return;
    }

    const blob = new Blob([mdText], { type: "text/markdown;charset=utf-8" });
    await saveBlobWithMode({
      blob,
      fileName: `${assetType}.md`,
      mimeType: "text/markdown",
      exportMode: prefs.exportMode,
    });
  };

  const handleExportGardenPdf = async () => {
    const activeText = editing ? draft : content;
    if (!activeText?.trim()) {
      toastError("Nothing to export yet.");
      return;
    }
    setExportingPdf(true);
    setSavedNotice(null);
    try {
      const prefs = await fetchExportPreferences();
      const saveToDisk = prefs.exportMode === "folder" && Boolean(prefs.pdfExportDir);

      const res = await fetch(`/api/sermons/${sermonId}/pdf`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          documentTitle: `${title} — The Garden Church`,
          sections: [{ assetType, title, content: activeText }],
          includeNoteLines: false,
          saveToDisk,
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error || "PDF export failed");
      }
      if (saveToDisk) {
        const saved = await res.json();
        setSavedNotice({ savedPath: saved.savedPath, displayPath: saved.displayPath });
        return;
      }
      const blob = await res.blob();
      await saveBlobWithMode({
        blob,
        fileName: `${assetType}-garden-church.pdf`,
        mimeType: "application/pdf",
        exportMode: prefs.exportMode,
      });
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Could not export PDF.");
    } finally {
      setExportingPdf(false);
    }
  };

  const toggleDefaultRule = async () => {
    const next = !showDefaultRule;
    if (!next && ruleDirtyRef.current && ruleTextRef.current.trim()) {
      await persistRule(ruleTextRef.current, false);
    }
    setShowDefaultRule(next);
    if (next && ruleLoadedKey !== assetType) {
      const res = await fetch("/api/prompts/generation");
      if (res.ok) {
        const d = await res.json();
        const found = (d.prompts || []).find((p: { key: string }) => p.key === assetType);
        if (found) {
          setRuleText(found.promptText);
          lastSavedRuleRef.current = found.promptText;
          setRuleIsCustom(Boolean(found.isCustom));
          setRuleLoadedKey(assetType);
          setRuleDirty(false);
          setRuleSaveState("idle");
        }
      }
    }
  };

  const handleSaveRule = async () => {
    if (!ruleText.trim()) return;
    setSavingRule(true);
    try {
      const res = await fetch("/api/prompts/generation", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assetType, promptText: ruleText.trim() }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error || "Failed to save prompt rule");
      }
      lastSavedRuleRef.current = ruleText.trim();
      setRuleIsCustom(true);
      setRuleDirty(false);
      setRuleSaveState("saved");
      success("Default generation prompt saved for all future runs.");
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Could not save rule.");
    } finally {
      setSavingRule(false);
    }
  };

  const handleResetRule = async () => {
    setSavingRule(true);
    try {
      await fetch(`/api/prompts/generation?assetType=${encodeURIComponent(assetType)}`, {
        method: "DELETE",
      });
      const res = await fetch("/api/prompts/generation");
      if (res.ok) {
        const d = await res.json();
        const found = (d.prompts || []).find((p: { key: string }) => p.key === assetType);
        if (found) {
          setRuleText(found.promptText);
          lastSavedRuleRef.current = found.promptText;
          setRuleIsCustom(false);
          setRuleDirty(false);
          setRuleSaveState("idle");
        }
      }
      success("Reset to default prompt.");
    } finally {
      setSavingRule(false);
    }
  };

  const handleRegenerate = async (withInstruction?: string) => {
    setRegenerating(true);
    try {
      const res = await fetch(`/api/sermons/${sermonId}/assets/regenerate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assetType, customInstruction: withInstruction }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Regeneration failed");
      if (typeof data.content === "string") {
        onUpdated(assetType, data.content);
        setDraft(data.content);
        lastSavedEditRef.current = data.content;
        setDirtyEdit(false);
        setShowCustomPrompt(false);
        setCustomInstruction("");
        success("Resource regenerated.");
      }
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Could not regenerate.");
    } finally {
      setRegenerating(false);
    }
  };

  const handleSaveManual = async () => {
    setSavingEdit(true);
    try {
      const res = await fetch(`/api/sermons/${sermonId}/assets/regenerate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assetType, manualContent: draft }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not save edits");
      lastSavedEditRef.current = data.content;
      setDirtyEdit(false);
      setEditSaveState("saved");
      onUpdated(assetType, data.content);
      setEditing(false);
      success("Edits saved.");
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Save failed.");
    } finally {
      setSavingEdit(false);
    }
  };

  return (
    <div className="rounded-2xl border border-[#E5EAEF] bg-white p-5">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#EDF1F4] pb-3.5">
        <div className="flex items-center gap-2.5">
          <h3 className="text-base font-semibold text-[#0D1F28]">{title}</h3>
          {editing && editSaveState !== "idle" && (
            <span className="inline-flex items-center gap-1 rounded-full bg-[#F4F2E6] px-2.5 py-0.5 text-[10px] font-medium text-[#1D3519]">
              {editSaveState === "saving" ? "Saving..." : "Saved locally ✓"}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1.5 rounded-full border border-[#D5E1E6] bg-white px-3 py-1.5 text-xs font-medium text-[#0D1F28] transition hover:bg-[#F3F5F7]"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
            ) : (
              <Copy className="h-3.5 w-3.5 text-[#4E6470]" aria-hidden="true" />
            )}
            {copied ? "Copied" : "Copy"}
          </button>

          <button
            type="button"
            onClick={handleDownloadMd}
            className="inline-flex items-center gap-1.5 rounded-full border border-[#D5E1E6] bg-white px-3 py-1.5 text-xs font-medium text-[#0D1F28] transition hover:bg-[#F3F5F7]"
          >
            <Download className="h-3.5 w-3.5 text-[#4E6470]" aria-hidden="true" />
            .md
          </button>

          <button
            type="button"
            disabled={exportingPdf}
            onClick={handleExportGardenPdf}
            className="inline-flex items-center gap-1.5 rounded-full bg-[#1D3519] px-3 py-1.5 text-xs font-medium text-white transition hover:bg-[#274622] disabled:opacity-60"
          >
            {exportingPdf ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <FileDown className="h-3.5 w-3.5 text-[#BDD630]" aria-hidden="true" />
            )}
            Garden PDF
          </button>

          <button
            type="button"
            onClick={() => {
              if (editing) {
                if (dirtyEditRef.current) {
                  void persistManualContent(draftRef.current, false);
                }
                setEditing(false);
              } else {
                setDraft(content);
                lastSavedEditRef.current = content;
                setDirtyEdit(false);
                setEditSaveState("idle");
                setEditing(true);
              }
            }}
            className="inline-flex items-center gap-1.5 rounded-full border border-[#D5E1E6] bg-white px-3 py-1.5 text-xs font-medium text-[#0D1F28] transition hover:bg-[#F3F5F7]"
          >
            {editing ? (
              <X className="h-3.5 w-3.5 text-[#4E6470]" aria-hidden="true" />
            ) : (
              <Edit3 className="h-3.5 w-3.5 text-[#4E6470]" aria-hidden="true" />
            )}
            {editing ? "Done editing" : "Edit"}
          </button>

          <button
            type="button"
            onClick={toggleDefaultRule}
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition ${
              showDefaultRule
                ? "border-[#002A3C] bg-[#F3F5F7] text-[#002A3C]"
                : "border-[#D5E1E6] bg-white text-[#4E6470] hover:bg-[#F3F5F7] hover:text-[#0D1F28]"
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
            Prompt rule
          </button>

          <button
            type="button"
            disabled={regenerating}
            onClick={() => setShowCustomPrompt((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-full border border-[#D5E1E6] bg-[#EBF4F7] px-3 py-1.5 text-xs font-medium text-[#002A3C] transition hover:bg-[#DDECF1] disabled:opacity-60"
          >
            {regenerating ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            Regenerate
          </button>
        </div>
      </div>

      {showDefaultRule && (
        <div className="mt-3 space-y-2.5 rounded-xl border border-[#D5E1E6] bg-[#FAFBFD] p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[#0D1F28]">
              Always use this prompt rule for {title}
              {ruleIsCustom && (
                <span className="ml-2 rounded-full bg-[#EBF4F7] px-2 py-0.5 text-[10px] font-medium text-[#002A3C]">
                  Custom
                </span>
              )}
              {ruleSaveState !== "idle" && (
                <span className="ml-2 rounded-full bg-[#F4F2E6] px-2 py-0.5 text-[10px] font-medium text-[#1D3519]">
                  {ruleSaveState === "saving" ? "Saving..." : "Saved ✓"}
                </span>
              )}
            </span>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setExpandRule((v) => !v)}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-[#4E6470] hover:text-[#0D1F28]"
              >
                {expandRule ? (
                  <Minimize2 className="h-3 w-3" aria-hidden="true" />
                ) : (
                  <Maximize2 className="h-3 w-3" aria-hidden="true" />
                )}
                {expandRule ? "Compact" : "Expand"}
              </button>
              {ruleIsCustom && (
                <button
                  type="button"
                  disabled={savingRule}
                  onClick={handleResetRule}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-[#4E6470] hover:text-[#0D1F28]"
                >
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                  Reset default
                </button>
              )}
            </div>
          </div>
          <textarea
            value={ruleText}
            onChange={(e) => {
              setRuleText(e.target.value);
              setRuleDirty(true);
            }}
            onBlur={() => {
              if (ruleDirtyRef.current && ruleTextRef.current.trim()) {
                void persistRule(ruleTextRef.current, false);
              }
            }}
            maxLength={MAX_PROMPT_CHARS}
            rows={expandRule ? 12 : 4}
            aria-label={`Default generation prompt for ${title}`}
            className="w-full rounded-xl border border-[#D5E1E6] bg-white p-2.5 text-xs leading-relaxed text-[#0D1F28] focus:outline-none"
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-[#70848F]">
              {countWords(ruleText).toLocaleString()} words · {ruleText.length.toLocaleString()} /{" "}
              {MAX_PROMPT_CHARS.toLocaleString()} chars (auto-saves)
            </span>
            <button
              type="button"
              disabled={savingRule}
              onClick={handleSaveRule}
              className="inline-flex items-center gap-1.5 rounded-full bg-[#002A3C] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#0B435B] disabled:opacity-60"
            >
              <Save className="h-3 w-3" aria-hidden="true" />
              Save default rule
            </button>
          </div>
        </div>
      )}

      {showCustomPrompt && (
        <div className="mt-3 space-y-2 rounded-xl border border-[#E5EAEF] bg-[#F7F8FA] p-3">
          <textarea
            value={customInstruction}
            onChange={(e) => setCustomInstruction(e.target.value)}
            maxLength={MAX_CUSTOM_INSTRUCTION_CHARS}
            rows={3}
            placeholder="Optional one-off instruction for this regeneration (supports detailed multi-paragraph guidance)..."
            aria-label="Regeneration instruction"
            className="w-full rounded-xl border border-[#D5E1E6] bg-white px-3 py-2 text-xs leading-relaxed text-[#0D1F28] placeholder-[#70848F] focus:outline-none"
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-[#70848F]">
              {countWords(customInstruction).toLocaleString()} words ·{" "}
              {customInstruction.length.toLocaleString()} /{" "}
              {MAX_CUSTOM_INSTRUCTION_CHARS.toLocaleString()} chars
            </span>
            <button
              type="button"
              disabled={regenerating}
              onClick={() => handleRegenerate(customInstruction.trim() || undefined)}
              className="inline-flex items-center justify-center gap-1.5 rounded-full bg-[#002A3C] px-4 py-1.5 text-xs font-medium text-white hover:bg-[#0B435B] disabled:opacity-60"
            >
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              Run
            </button>
          </div>
        </div>
      )}

      {savedNotice && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#D5E1E6] bg-[#F4F2E6]/70 px-3.5 py-2 text-xs text-[#1D3519]">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            Saved to <code className="font-mono">{savedNotice.displayPath}</code>
          </span>
          <button
            type="button"
            onClick={() => void revealPathInFinder(savedNotice.savedPath)}
            className="inline-flex items-center gap-1 rounded-full border border-[#D5E1E6] bg-white px-2.5 py-1 text-[11px] font-medium text-[#0D1F28] hover:bg-[#F3F5F7]"
          >
            <FolderOpen className="h-3 w-3" aria-hidden="true" />
            Show in Finder
          </button>
        </div>
      )}

      {extraHeader && <div className="mt-4">{extraHeader}</div>}

      <div className="mt-4">
        {editing ? (
          <div className="space-y-3">
            <textarea
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                setDirtyEdit(true);
              }}
              onBlur={() => {
                if (dirtyEditRef.current) {
                  void persistManualContent(draftRef.current, false);
                }
              }}
              rows={16}
              aria-label={`Edit ${title}`}
              className="w-full rounded-xl border border-[#D5E1E6] bg-[#FAFBFD] p-3.5 font-mono text-xs leading-relaxed text-[#0D1F28] focus:bg-white focus:outline-none"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-[#70848F]">
                {countWords(draft).toLocaleString()} words · Edits auto-save locally to your device
              </span>
              <button
                type="button"
                disabled={savingEdit}
                onClick={handleSaveManual}
                className="inline-flex items-center gap-1.5 rounded-full bg-[#002A3C] px-4 py-1.5 text-xs font-medium text-white hover:bg-[#0B435B] disabled:opacity-60"
              >
                <Save className="h-3.5 w-3.5" aria-hidden="true" />
                Save &amp; close editor
              </button>
            </div>
          </div>
        ) : content ? (
          <MarkdownView content={content} />
        ) : (
          <p className="text-sm text-[#70848F]">Generating...</p>
        )}
      </div>
    </div>
  );
}
