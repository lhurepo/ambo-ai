# Ambo AI — Desktop App (The Garden Church Edition)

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
