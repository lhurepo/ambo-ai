# Ambo AI — Mac Installation & Quick Start

## 1. Download & Install

1. Open **[GitHub Releases](https://github.com/lhurepo/ambo-ai/releases/latest)** in Safari or Chrome.
2. Download **`Ambo-AI-...-mac-arm64.dmg`** (Apple Silicon M1/M2/M3/M4) or **`Ambo-AI-...-mac-x64.dmg`** (Intel Mac).
3. Double-click the `.dmg` file and drag **Ambo AI** into your **Applications** folder.
4. **First launch only:** Open **Ambo AI** from **Applications** (or Right-click → **Open**). If macOS Sequoia/Sonoma says it cannot verify the developer, open **System Settings → Privacy & Security**, scroll down, and click **Open Anyway** next to Ambo AI.

## 2. Optional Tools (Local Transcription & Claude)

- **Video & Audio Rendering:** Bundled inside `Ambo AI.app` automatically (if you want native `libass` subtitle rendering, you can optionally install `brew install ffmpeg-full`).
- **Local Whisper Transcription:** Requires Python 3 (`brew install python` if not already installed). In the app, go to **Settings → Mac System Check → Install Transcription Engine**, or upload any video/audio and Ambo AI will set it up automatically in `~/Library/Application Support/Ambo AI/python-venv`.
- **Claude Account (Optional):** To use your existing Claude Pro/Team subscription, run once in Terminal:
  ```bash
  curl -fsSL https://claude.ai/install.sh | bash
  claude auth login
  ```

## 3. Where Your Data Lives & How to Back Up

- Every sermon, video, rendered 9:16 clip, edit, and prompt is saved locally in:
  `~/Library/Application Support/Ambo AI/data/`
- If you previously used the `~/ambo-ai` web version, Ambo AI automatically copies your existing sermons and prompts on first launch.
- Inside **Settings → Local Storage & Space**, you can inspect disk usage, move storage to an external SSD, clean temp cache, or export a full `.zip` backup.

## 4. Updating to New Releases

- Open **Ambo AI** and click **Update app** in the bottom-left sidebar.
- Click **Update & restart now** — Ambo AI downloads the latest GitHub Release, installs it, and reopens with all of your sermons and prompts intact.
