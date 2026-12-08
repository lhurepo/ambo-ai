# Ambo AI — Desktop App (The Garden Church Edition)

[![Watch a one-minute video tour of ambo-ai](https://gitdiagram.com/video-badge.svg)](https://gitdiagram.com/lhurepo/ambo-ai/video)

**Turn one sermon into church-branded PDFs, study guides, vertical video clips, and podcast MP3s — 100% private & saved locally on your computer.**

Ambo AI is a native desktop app built with Electron and Next.js. No terminal commands or Node.js setup are required to install or run it.

---

## Install & Run (For Users)

1. Go to the **[GitHub Releases](https://github.com/lhurepo/ambo-ai/releases/latest)** page and download the installer for your computer:
   - **Mac (Apple Silicon M1–M4):** `Ambo-AI-...-mac-arm64.dmg`
   - **Mac (Intel):** `Ambo-AI-...-mac-x64.dmg`
   - **Windows:** `Ambo-AI-...-win-x64.exe`
   - **Linux:** `Ambo-AI-...-linux-x64.AppImage`
2. **On Mac:** Open the `.dmg`, drag **Ambo AI** into **Applications**, and launch it once. If macOS Gatekeeper prompts for verification, go to **System Settings → Privacy & Security → Open Anyway** (standard for ad-hoc signed community apps).
3. **First Launch:**
   - Ambo AI opens straight into your local workspace — no sign-in required.
   - FFmpeg is already bundled inside the app.
   - To transcribe audio/video locally with `faster-whisper`, open **Settings → Appearance & General → Mac System Check** and click **Install Transcription Engine** (requires Python 3 on the machine; Ambo AI sets it up automatically in your user data folder).
   - To connect your Claude Team/Pro account, install Claude Code once and run `claude auth login` (or select Gemini / Ollama / Built-in Offline Engine in **Settings → AI & Transcription**).

---

## Bulletproof Local Data Persistence & Storage Manager

Everything you create stays safely on your device across every app close and update:
- **macOS:** `~/Library/Application Support/Ambo AI/data/`
- **Windows:** `%APPDATA%\Ambo AI\data\`
- **Linux:** `~/.config/Ambo AI/data/`

Features built in:
- **Auto-Save Everywhere:** Sermon edits, custom generation rules, chat prompts (up to **120,000 characters / ~20,000 words**), PDF Studio layout choices, active workspace tabs, and clip settings auto-save continuously and flush cleanly on close.
- **Move Storage Folder:** In **Settings → Appearance & General → Local Storage & Space**, view disk usage (Videos & Audio, Rendered Clips, Database, Temp Cache) or move your storage folder onto an external SSD.
- **Full Workspace Backups:** Export a complete `.zip` backup (database + videos + rendered clips) or fast `.db` snapshot, and restore anytime.

---

## Large Video & External Hard Drive Workflow

- **Unlimited Video Size & Zero-Copy External Drive Linking:** Import 20+ GB high-resolution video files (`.mp4`, `.mov`, `.mkv`, `.mxf`, ProRes, 4K, etc.) directly from an external hard drive using **Select from Mac / Drive** with **Link in place** enabled—Ambo AI reads directly from your drive without copying multi-gigabyte files onto your Mac's internal SSD.
- **Disconnect Recovery:** If an external drive is unplugged later, your transcript, notes, and clip selections remain intact with a 1-click **Re-link video file** prompt once reconnected.
- **Resumable Chunked Browser Uploads:** Drag-and-drop or browser uploads stream in 16 MB binary chunks with automatic retry backoff, disk-space preflight checks, live MB/s and ETA readouts, and clean cancellation.
- **Fast High-Res Processing:** Uses sparse seek-based speaker tracking (with an FFmpeg keyframe-pipe fallback) and automatically builds a lightweight 540p preview proxy only when a camera codec isn't natively browser-playable, while live FFmpeg and worker progress keeps the UI responsive without hangs.

---

## Multimodal Video Clipping & Clip Overview Studio

- **Duration-Scaled Clip Counts:** Automatically scales selected clips proportionally to video duration (1 clip under 60s up to 10 clips for multi-hour recordings) so longer talks produce more usable clips without overwhelming choices.
- **Audience Reaction & Audio Signal Detection:** Analyzes the full audio track with Google YAMNet (ONNX) and a pure-NumPy offline DSP fallback to detect audience laughter, applause, cheering, dramatic pauses, vocal energy peaks, and non-speech music sections—anchoring clips around setup-to-payoff reactions and filtering out worship music or housekeeping announcements.
- **Rich Clip Overview & Timeline Map:** Every clip displays an interactive full-video clip & reaction map, position indicator (`Beginning`, `Early`, `Middle`, `Late`, `Ending` + `%`), **Topic**, **Theme**, **Overview**, **Why clippable** rationale, and clickable reaction badges to jump directly to detected laughter or applause moments.

---

## Easy 1-Click Updates (GitHub Releases)

- **Inside the app:** Click **Update app** in the bottom-left sidebar (a **New** badge appears automatically whenever a GitHub Release is published), then click **Update & restart now**.
- Your sermons, videos, clips, prompts, and settings remain untouched in your local data folder.

---

## Releasing a New Version (For Maintainers)

1. Commit your changes on `main`.
2. Run one command:
   ```bash
   pnpm release
   # or: pnpm release:minor / pnpm release:major
   ```
   This bumps `package.json` version, commits `chore(release): vX.Y.Z`, creates tag `vX.Y.Z`, and pushes `main` + tags to GitHub.
3. GitHub Actions (`.github/workflows/release.yml`) automatically builds the macOS (`.dmg` + `.zip`), Windows (`.exe`), and Linux (`.AppImage`) installers and publishes them to **GitHub Releases**.

---

## Local Development

```bash
pnpm install
pnpm electron:dev   # Runs Next.js + Electron Desktop window
# or:
pnpm dev            # Web dev server only
```
