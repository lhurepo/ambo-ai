import argparse
import json
import math
import os
import shutil
import socket
import subprocess
import sys
import tempfile
from collections import deque
from pathlib import Path

import cv2
import numpy as np

# Prefer IPv4 when HuggingFace DNS returns unreachable IPv6 addresses
_orig_getaddrinfo = socket.getaddrinfo


def _ipv4_first_getaddrinfo(*args, **kwargs):
    res = _orig_getaddrinfo(*args, **kwargs)
    v4 = [r for r in res if r[0] == socket.AF_INET]
    return v4 if v4 else res


socket.getaddrinfo = _ipv4_first_getaddrinfo

# Ensure Homebrew, ffmpeg-full, and bundled AMBO_BIN_DIR binaries are visible
EXTRA_BIN_PATHS = [
    "/opt/homebrew/opt/ffmpeg-full/bin",
    "/usr/local/opt/ffmpeg-full/bin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
]
CURRENT_PATH = os.environ.get("PATH", "")
BUNDLED_BIN = os.environ.get("AMBO_BIN_DIR", "").strip()
ALL_PATHS = [p for p in EXTRA_BIN_PATHS if p] + ([CURRENT_PATH] if CURRENT_PATH else []) + ([BUNDLED_BIN] if BUNDLED_BIN else [])
os.environ["PATH"] = os.pathsep.join(ALL_PATHS)

FONT_MAP = {
    "GardenResolve": "Resolve Sans Bold Cm",
    "GardenYankee": "Yankee Bold",
    "PlusJakarta": "Plus Jakarta Sans",
    "Modern": "Poppins",
    "Classic": "Merriweather",
    "Bold": "Montserrat",
    "Elegant": "Raleway",
    "Condensed": "Bebas Neue",
    "Playful": "Fredoka",
    "Sleek": "Work Sans",
    "Refined": "Libre Baskerville",
    "Typewriter": "Courier Prime",
}

FONT_FILE_MAP = {
    "GardenResolve": ["Resolve-BoldCm.otf"],
    "GardenYankee": ["Yankee-Bold.otf", "Yankee-Regular.otf"],
    "PlusJakarta": ["PlusJakartaSans-Bold.ttf", "PlusJakartaSans-Regular.ttf"],
    "Modern": ["Poppins.ttf"],
    "Classic": ["Merriweather.ttf"],
    "Bold": ["Montserrat.ttf"],
    "Elegant": ["Raleway.ttf"],
    "Condensed": ["BebasNeue.ttf"],
    "Playful": ["Fredoka.ttf"],
    "Sleek": ["WorkSans.ttf"],
    "Refined": ["LibreBaskerville.ttf"],
    "Typewriter": ["CourierPrime.ttf"],
}

ASPECT_RES = {
    "9:16": (1080, 1920),
    "1:1": (1080, 1080),
    "16:9": (1920, 1080),
}

_ENV_BRAND_DIR = os.environ.get("AMBO_BRAND_DIR", "").strip()
BRAND_DIR = (
    Path(_ENV_BRAND_DIR)
    if _ENV_BRAND_DIR and Path(_ENV_BRAND_DIR).exists()
    else Path(__file__).resolve().parent.parent / "public" / "brand" / "garden"
)


def compute_crop_box(src_w: int, src_h: int, out_w: int, out_h: int, center_x: float) -> tuple[int, int, int, int]:
    target_ratio = out_w / float(out_h)
    src_ratio = src_w / float(src_h)
    if src_ratio > target_ratio:
        crop_h = src_h
        crop_w = max(2, int(round(src_h * target_ratio)) // 2 * 2)
        max_x = max(0, src_w - crop_w)
        crop_x = int(max(0, min(max_x, round(center_x * src_w - crop_w / 2.0))))
        crop_y = 0
    else:
        crop_w = src_w
        crop_h = max(2, int(round(src_w / target_ratio)) // 2 * 2)
        crop_x = 0
        crop_y = max(0, (src_h - crop_h) // 2)
    return crop_w, crop_h, crop_x, crop_y


def make_watermark_png(tmp: Path, out_w: int, out_h: int, style: dict) -> tuple[Path, int, int] | None:
    if not style.get("showWatermark"):
        return None
    mark_path = BRAND_DIR / "logo-mark-light.png"
    if not mark_path.exists():
        mark_path = BRAND_DIR / "logo-mark-vine.png"
    if not mark_path.exists():
        return None

    from PIL import Image

    im = Image.open(mark_path).convert("RGBA")
    wm_w = max(56, int(out_w * 0.082))
    wm_h = max(1, int(round(im.height * (wm_w / float(im.width)))))
    im = im.resize((wm_w, wm_h), Image.Resampling.LANCZOS)
    r, g, b, a = im.split()
    a = a.point(lambda p: int(p * 0.78))
    im = Image.merge("RGBA", (r, g, b, a))

    wm_out = tmp / "watermark.png"
    im.save(wm_out)

    pos = style.get("watermarkPosition", "top-right")
    pad_x = max(28, int(out_w * 0.038))
    pad_top = max(36, int(out_h * 0.036))
    pad_bottom = max(48, int(out_h * 0.045))

    if pos == "top-left":
        return wm_out, pad_x, pad_top
    if pos == "bottom-right":
        return wm_out, out_w - wm_w - pad_x, out_h - wm_h - pad_bottom
    return wm_out, out_w - wm_w - pad_x, pad_top


def make_outro_mp4(tmp: Path, out_w: int, out_h: int, fonts_dir: Path, out_mp4: Path) -> None:
    from PIL import Image, ImageDraw, ImageFont

    card = Image.new("RGB", (out_w, out_h), (29, 53, 25))  # Garden Root Green #1D3519
    draw = ImageDraw.Draw(card)

    logo_path = BRAND_DIR / "logo-primary-light.png"
    cur_y = int(out_h * 0.36)
    if logo_path.exists():
        logo = Image.open(logo_path).convert("RGBA")
        lw = int(out_w * 0.44)
        lh = max(1, int(round(logo.height * (lw / float(logo.width)))))
        logo = logo.resize((lw, lh), Image.Resampling.LANCZOS)
        cur_y = (out_h - lh - 96) // 2
        card.paste(logo, ((out_w - lw) // 2, cur_y), logo)
        cur_y += lh + 28

    bar_w = max(90, int(out_w * 0.12))
    bar_x0 = (out_w - bar_w) // 2
    draw.rounded_rectangle([bar_x0, cur_y, bar_x0 + bar_w, cur_y + 6], radius=3, fill=(189, 214, 48))
    cur_y += 28

    font_size = max(26, int(out_w * 0.028))
    font = None
    for fname in ["Yankee-SemiBold.otf", "Yankee-Bold.otf", "PlusJakartaSans-SemiBold.ttf"]:
        fp = fonts_dir / fname
        if fp.exists():
            try:
                font = ImageFont.truetype(str(fp), font_size)
                break
            except Exception:
                pass
    if font is None:
        font = ImageFont.load_default()

    tagline = "THE GARDEN CHURCH  ·  BOSTON"
    tw = draw.textlength(tagline, font=font)
    draw.text(((out_w - tw) / 2.0, cur_y), tagline, font=font, fill=(244, 242, 230))

    card_png = tmp / "outro_card.png"
    card.save(card_png)

    cmd = [
        "ffmpeg", "-y",
        "-loop", "1", "-t", "2.0", "-r", "30", "-i", str(card_png),
        "-f", "lavfi", "-t", "2.0", "-i", "anullsrc=r=44100:cl=stereo",
        "-vf", "fade=t=in:st=0:d=0.25,setsar=1,format=yuv420p",
        "-c:v", "libx264", "-preset", "fast", "-crf", "21",
        "-c:a", "aac", "-ar", "44100", "-ac", "2", "-b:a", "128k",
        "-shortest",
        str(out_mp4),
    ]
    proc = subprocess.run(cmd, cwd=str(tmp), capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"Outro bumper render failed: {proc.stderr[-600:]}")


def hex_to_ass(hex_color: str, alpha: int = 0) -> str:
    """Convert #RRGGBB to ASS &HAABBGGRR."""
    c = (hex_color or "#FFFFFF").strip().lstrip("#")
    if len(c) == 3:
        c = "".join(ch * 2 for ch in c)
    if len(c) != 6:
        c = "FFFFFF"
    r, g, b = c[0:2], c[2:4], c[4:6]
    return f"&H{alpha:02X}{b}{g}{r}"


def format_ass_time(sec: float) -> str:
    sec = max(0.0, sec)
    h = int(sec // 3600)
    m = int((sec % 3600) // 60)
    s = int(sec % 60)
    cs = int(round((sec - int(sec)) * 100))
    if cs >= 100:
        s += 1
        cs -= 100
    return f"{h}:{m:02d}:{s:02d}.{cs:02d}"


def _probe_video_duration_ffprobe(video_path: str) -> float:
    try:
        proc = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                video_path,
            ],
            capture_output=True,
            text=True,
            timeout=15,
        )
        if proc.returncode == 0:
            val = float((proc.stdout or "").strip() or 0.0)
            return max(0.0, val)
    except Exception:
        pass
    return 0.0


_YUNET_MODEL_CACHE: str | None = None
_YUNET_CHECKED = False


def _ensure_yunet_model_path() -> str | None:
    global _YUNET_MODEL_CACHE, _YUNET_CHECKED
    if _YUNET_CHECKED:
        return _YUNET_MODEL_CACHE
    _YUNET_CHECKED = True

    candidates: list[Path] = []
    env_models = os.environ.get("AMBO_MODELS_DIR", "").strip()
    if env_models:
        candidates.append(Path(env_models) / "face_detection_yunet_2023mar.onnx")
    candidates.append(Path(__file__).resolve().parent / "models" / "face_detection_yunet_2023mar.onnx")

    for cand in candidates:
        if cand.exists() and cand.stat().st_size > 10000:
            _YUNET_MODEL_CACHE = str(cand)
            return _YUNET_MODEL_CACHE

    try:
        from huggingface_hub import hf_hub_download

        cache_dir = env_models or None
        for local_only in (True, False):
            try:
                path = hf_hub_download(
                    repo_id="opencv/face_detection_yunet",
                    filename="face_detection_yunet_2023mar.onnx",
                    cache_dir=cache_dir,
                    etag_timeout=10,
                    local_files_only=local_only,
                )
                if path and Path(path).exists():
                    _YUNET_MODEL_CACHE = path
                    return _YUNET_MODEL_CACHE
            except Exception:
                continue
    except Exception:
        pass
    return None


def _create_yunet(det_w: int, det_h: int):
    if not hasattr(cv2, "FaceDetectorYN"):
        return None
    model_path = _ensure_yunet_model_path()
    if not model_path:
        return None
    try:
        return cv2.FaceDetectorYN.create(model_path, "", (int(det_w), int(det_h)), 0.50, 0.30, 20)
    except Exception:
        return None


def _load_haar_cascades():
    frontal = None
    profile = None
    cascade_cls = getattr(cv2, "CascadeClassifier", None)
    cv2_data = getattr(cv2, "data", None)
    if cascade_cls and cv2_data and hasattr(cv2_data, "haarcascades"):
        frontal_xml = os.path.join(cv2_data.haarcascades, "haarcascade_frontalface_default.xml")
        profile_xml = os.path.join(cv2_data.haarcascades, "haarcascade_profileface.xml")
        if os.path.exists(frontal_xml):
            frontal = cascade_cls(frontal_xml)
        if os.path.exists(profile_xml):
            profile = cascade_cls(profile_xml)
    return frontal, profile


class SpeakerTracker:
    """Multi-signal speaker tracker tuned for fixed-camera landscape sermon videos."""

    def __init__(
        self,
        det_w: int,
        det_h: int,
        bg_gray: np.ndarray | None = None,
        seed_x: float | None = None,
        seed_y: float | None = None,
    ) -> None:
        self.det_w = int(det_w)
        self.det_h = int(det_h)
        self.bg_gray = bg_gray
        self.yunet = _create_yunet(self.det_w, self.det_h)
        self.frontal, self.profile = (
            _load_haar_cascades() if self.yunet is None else (None, None)
        )
        self.prev_gray: np.ndarray | None = None
        self.prev_prev_gray: np.ndarray | None = None
        self.last_x: float = float(seed_x) if seed_x is not None else 0.5
        self.last_y: float = float(seed_y) if seed_y is not None else 0.40
        self.has_confirm: bool = seed_x is not None
        self.last_confirm_t: float | None = 0.0 if seed_x is not None else None
        self.last_box: tuple[int, int, int, int] | None = None
        self.torso_hist: np.ndarray | None = None
        self._morph_open = np.ones((3, 3), np.uint8)
        self._morph_close = np.ones((21, 9), np.uint8)

    def _update_torso_hist(self, frame_small: np.ndarray, x: float, y: float, w: float, h: float) -> None:
        tx0 = max(0, int(round(x - 0.3 * w)))
        tx1 = min(self.det_w, int(round(x + 1.3 * w)))
        ty0 = max(0, int(round(y + 1.1 * h)))
        ty1 = min(self.det_h, int(round(y + 3.2 * h)))
        if tx1 - tx0 < 8 or ty1 - ty0 < 8:
            return
        hsv = cv2.cvtColor(frame_small[ty0:ty1, tx0:tx1], cv2.COLOR_BGR2HSV)
        hist = cv2.calcHist([hsv], [0, 1], None, [18, 16], [0, 180, 0, 256])
        cv2.normalize(hist, hist, 0, 255, cv2.NORM_MINMAX)
        if self.torso_hist is None:
            self.torso_hist = hist
        else:
            self.torso_hist = 0.3 * hist + 0.7 * self.torso_hist
            cv2.normalize(self.torso_hist, self.torso_hist, 0, 255, cv2.NORM_MINMAX)

    def _detect_faces(self, frame_small: np.ndarray, gray: np.ndarray) -> list[tuple[float, float, float, float, float]]:
        faces: list[tuple[float, float, float, float, float]] = []
        if self.yunet is not None:
            try:
                _, dets = self.yunet.detect(frame_small)
                if dets is not None:
                    for d in dets:
                        x, y, w, h = float(d[0]), float(d[1]), float(d[2]), float(d[3])
                        sc = float(d[14]) if len(d) > 14 else 0.75
                        if w >= 12 and h >= 12:
                            faces.append((x, y, w, h, sc))
            except Exception:
                pass
            if faces:
                return faces

        if self.frontal is not None:
            try:
                for x, y, w, h in self.frontal.detectMultiScale(
                    gray, scaleFactor=1.15, minNeighbors=4, minSize=(22, 22)
                ):
                    faces.append((float(x), float(y), float(w), float(h), 0.75))
            except Exception:
                pass
        if not faces and self.profile is not None:
            try:
                for x, y, w, h in self.profile.detectMultiScale(
                    gray, scaleFactor=1.15, minNeighbors=4, minSize=(22, 22)
                ):
                    faces.append((float(x), float(y), float(w), float(h), 0.70))
                if not faces:
                    flipped = cv2.flip(gray, 1)
                    for x, y, w, h in self.profile.detectMultiScale(
                        flipped, scaleFactor=1.15, minNeighbors=4, minSize=(22, 22)
                    ):
                        faces.append((float(self.det_w - x - w), float(y), float(w), float(h), 0.68))
            except Exception:
                pass
        return faces

    def _advance_gray(self, gray: np.ndarray) -> None:
        self.prev_prev_gray = self.prev_gray
        self.prev_gray = gray

    def update(self, frame_small: np.ndarray, t_sec: float) -> dict:
        gray = cv2.cvtColor(frame_small, cv2.COLOR_BGR2GRAY)
        fg_mot = None
        if self.prev_gray is not None:
            d1 = (cv2.absdiff(gray, self.prev_gray) > 14).astype(np.uint8) * 255
            if self.prev_prev_gray is not None:
                d2 = (cv2.absdiff(gray, self.prev_prev_gray) > 14).astype(np.uint8) * 255
                d2_dil = cv2.dilate(d2, self._morph_open, iterations=1)
                fg_mot = cv2.bitwise_and(d1, d2_dil)
            else:
                fg_mot = d1
        fg_bg = (
            (cv2.absdiff(gray, self.bg_gray) > 18).astype(np.uint8) * 255
            if self.bg_gray is not None
            else None
        )

        dt_confirm = max(0.0, t_sec - self.last_confirm_t) if self.last_confirm_t is not None else 1.0
        sigma_x = min(0.45, 0.14 + 0.08 * dt_confirm)

        # Signal A: Face detection (YuNet primary, Haar fallback)
        faces = self._detect_faces(frame_small, gray)
        if faces:
            best_face = None
            best_score = -1.0
            for x, y, w, h, det_score in faces:
                cx = (x + w / 2.0) / float(self.det_w)
                cy = (y + h / 2.0) / float(self.det_h)
                area_norm = (w * h) / float(max(1, self.det_w * self.det_h))
                stage_y_weight = 1.0 if 0.05 <= cy <= 0.78 else 0.35

                active_frac = 0.0
                gx0 = max(0, int(round(x - 0.5 * w)))
                gx1 = min(self.det_w, int(round(x + 1.5 * w)))
                gy0 = max(0, int(round(y)))
                gy1 = min(self.det_h, int(round(y + 3.5 * h)))
                if gx1 > gx0 and gy1 > gy0:
                    if fg_mot is not None:
                        active_frac = max(active_frac, float(np.mean(fg_mot[gy0:gy1, gx0:gx1] > 0)))
                    if fg_bg is not None:
                        active_frac = max(active_frac, 0.65 * float(np.mean(fg_bg[gy0:gy1, gx0:gx1] > 0)))
                motion_bonus = 1.0 + 1.8 * min(1.0, active_frac * 6.0)

                continuity_bonus = 1.0
                if self.has_confirm:
                    continuity_bonus = 0.35 + 0.65 * math.exp(
                        -((cx - self.last_x) ** 2) / (2.0 * sigma_x * sigma_x)
                    )

                score = det_score * (0.4 + min(1.6, math.sqrt(area_norm) * 14.0)) * stage_y_weight * motion_bonus * continuity_bonus
                if score > best_score:
                    best_score = score
                    best_face = (x, y, w, h, cx, cy, score)

            if best_face is not None:
                x, y, w, h, cx, cy, score = best_face
                self.last_x = float(max(0.04, min(0.96, cx)))
                self.last_y = float(max(0.05, min(0.90, cy)))
                self.has_confirm = True
                self.last_confirm_t = t_sec
                bx0 = max(0, int(round(x - 0.5 * w)))
                by0 = max(0, int(round(y)))
                bw = min(self.det_w - bx0, max(16, int(round(w * 2.0))))
                bh = min(self.det_h - by0, max(24, int(round(h * 3.2))))
                self.last_box = (bx0, by0, bw, bh)
                self._update_torso_hist(frame_small, x, y, w, h)
                self._advance_gray(gray)
                return {
                    "t": round(float(t_sec), 3),
                    "centerX": self.last_x,
                    "centerY": self.last_y,
                    "faceH": round(h / float(max(1, self.det_h)), 4),
                    "confidence": float(min(1.0, score)),
                    "detected": True,
                    "source": "face",
                }

        # Signal B: Fixed-camera foreground + frame motion + torso-histogram silhouette
        fg_combined = None
        if fg_mot is not None and fg_bg is not None:
            fg_combined = cv2.bitwise_or(fg_mot, fg_bg)
        elif fg_bg is not None:
            fg_combined = fg_bg
        elif fg_mot is not None:
            fg_combined = fg_mot

        if fg_combined is not None:
            mask = cv2.morphologyEx(fg_combined, cv2.MORPH_OPEN, self._morph_open)
            mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, self._morph_close)
            num_labels, _, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)

            backproj = None
            if self.torso_hist is not None and num_labels > 1:
                hsv_full = cv2.cvtColor(frame_small, cv2.COLOR_BGR2HSV)
                backproj = cv2.calcBackProject([hsv_full], [0, 1], self.torso_hist, [0, 180, 0, 256], 1.0)

            frame_area = float(max(1, self.det_w * self.det_h))
            best_blob = None
            best_blob_score = -1.0

            for lbl in range(1, num_labels):
                bx, by, bw, bh, area = [int(v) for v in stats[lbl]]
                if area < 0.0008 * frame_area or area > 0.35 * frame_area:
                    continue
                if bw < 8 or bh < 16:
                    continue

                cx = (bx + bw / 2.0) / float(self.det_w)
                cy = (by + 0.18 * bh) / float(self.det_h)
                aspect = bh / float(max(1, bw))

                mot_ratio = (
                    float(np.mean(fg_mot[by : by + bh, bx : bx + bw] > 0))
                    if fg_mot is not None
                    else 0.05
                )

                # Reject static wide/flat regions such as projection screen slide changes
                if aspect < 0.75 and mot_ratio < 0.02:
                    continue
                near_last = self.has_confirm and abs(cx - self.last_x) <= 0.14
                if fg_mot is not None and mot_ratio < 0.008 and not near_last:
                    continue

                stage_y_weight = 1.0 if 0.10 <= cy <= 0.85 else 0.35
                aspect_weight = 1.15 if 0.8 <= aspect <= 4.5 else (0.75 if aspect >= 0.6 else 0.30)
                area_weight = min(1.5, math.sqrt(area / frame_area) * 7.5)

                hist_weight = 1.0
                if backproj is not None:
                    mean_bp = float(np.mean(backproj[by : by + bh, bx : bx + bw])) / 255.0
                    hist_weight = 0.7 + 1.1 * min(1.0, mean_bp * 2.5)

                continuity_weight = 1.0
                if self.has_confirm:
                    continuity_weight = 0.25 + 0.75 * math.exp(
                        -((cx - self.last_x) ** 2) / (2.0 * sigma_x * sigma_x)
                    )

                motion_weight = 0.35 + 2.2 * min(1.0, mot_ratio * 8.0)
                if near_last and aspect >= 0.75:
                    motion_weight = max(motion_weight, 0.75)

                b_score = (
                    area_weight
                    * stage_y_weight
                    * aspect_weight
                    * hist_weight
                    * continuity_weight
                    * motion_weight
                )
                if b_score > best_blob_score:
                    best_blob_score = b_score
                    best_blob = (bx, by, bw, bh, cx, cy)

            if best_blob is not None and best_blob_score > 0.12:
                bx, by, bw, bh, cx, cy = best_blob
                self.last_x = float(max(0.04, min(0.96, cx)))
                self.last_y = float(max(0.05, min(0.90, cy)))
                self.has_confirm = True
                self.last_confirm_t = t_sec
                self.last_box = (bx, by, bw, bh)
                self._advance_gray(gray)
                return {
                    "t": round(float(t_sec), 3),
                    "centerX": self.last_x,
                    "centerY": self.last_y,
                    "bodyH": round(bh / float(max(1, self.det_h)), 4),
                    "confidence": 0.65,
                    "detected": True,
                    "source": "motion",
                }

        # Signal C: Sparse Lucas-Kanade optical flow bridge during brief stillness/occlusion
        if self.prev_gray is not None and self.last_box is not None and self.has_confirm:
            bx, by, bw, bh = self.last_box
            x0 = max(0, bx - 10)
            y0 = max(0, by - 10)
            x1 = min(self.det_w, bx + bw + 10)
            y1 = min(self.det_h, by + bh + 10)
            if x1 - x0 >= 16 and y1 - y0 >= 16:
                roi_prev = self.prev_gray[y0:y1, x0:x1]
                pts0 = cv2.goodFeaturesToTrack(roi_prev, maxCorners=36, qualityLevel=0.05, minDistance=4)
                if pts0 is not None and len(pts0) >= 4:
                    pts0 = pts0.astype(np.float32)
                    pts0[:, 0, 0] += x0
                    pts0[:, 0, 1] += y0
                    pts1, st, _ = cv2.calcOpticalFlowPyrLK(self.prev_gray, gray, pts0, None)
                    if pts1 is not None and st is not None:
                        good_mask = st.ravel() == 1
                        if int(np.sum(good_mask)) >= 4:
                            dxs = pts1[good_mask, 0, 0] - pts0[good_mask, 0, 0]
                            dys = pts1[good_mask, 0, 1] - pts0[good_mask, 0, 1]
                            if float(np.std(dxs)) < self.det_w * 0.06:
                                med_dx = float(np.median(dxs))
                                med_dy = float(np.median(dys))
                                self.last_x = float(max(0.04, min(0.96, self.last_x + med_dx / float(self.det_w))))
                                self.last_y = float(max(0.05, min(0.90, self.last_y + med_dy / float(self.det_h))))
                                nbx = int(max(0, min(self.det_w - bw, round(bx + med_dx))))
                                nby = int(max(0, min(self.det_h - bh, round(by + med_dy))))
                                self.last_box = (nbx, nby, bw, bh)
                                self.last_confirm_t = t_sec
                                self._advance_gray(gray)
                                return {
                                    "t": round(float(t_sec), 3),
                                    "centerX": self.last_x,
                                    "centerY": self.last_y,
                                    "confidence": 0.4,
                                    "detected": True,
                                    "source": "flow",
                                }

        self._advance_gray(gray)
        return {
            "t": round(float(t_sec), 3),
            "centerX": self.last_x,
            "centerY": self.last_y,
            "confidence": 0.0,
            "detected": False,
            "source": "hold",
        }


def smooth_speaker_trajectory(
    raw_points: list[dict],
    src_w: int,
    src_h: int,
    out_w: int,
    out_h: int,
) -> list[dict]:
    if not raw_points:
        return [{"t": 0.0, "centerX": 0.5, "centerY": 0.40, "zoom": 1.15, "detected": False}]

    n = len(raw_points)
    ts = [float(p.get("t", 0.0)) for p in raw_points]
    xs = [float(p.get("centerX", 0.5)) for p in raw_points]
    ys = [float(p.get("centerY", 0.40)) for p in raw_points]
    det = [bool(p.get("detected", False)) for p in raw_points]

    crop_w, _, _, _ = compute_crop_box(max(1, src_w), max(1, src_h), max(1, out_w), max(1, out_h), 0.5)
    crop_w_norm = crop_w / float(max(1, src_w))

    # 1. Outlier rejection for isolated 1-2 frame detection glitches
    for i in range(1, n - 1):
        if not det[i]:
            continue
        prev_idx = max(0, i - 1)
        next_idx = min(n - 1, i + 1)
        dt_prev = max(0.05, ts[i] - ts[prev_idx])
        dt_next = max(0.05, ts[next_idx] - ts[i])
        if (
            det[prev_idx]
            and det[next_idx]
            and abs(xs[i] - xs[prev_idx]) / dt_prev > 0.70
            and abs(xs[next_idx] - xs[i]) / dt_next > 0.70
            and abs(xs[next_idx] - xs[prev_idx]) < 0.14
        ):
            det[i] = False

    # 2. Interpolate undetected gaps from confirmed anchors (avoiding false 0.5 snaps)
    det_indices = [i for i, d in enumerate(det) if d]
    if det_indices:
        first_d = det_indices[0]
        for i in range(0, first_d):
            xs[i] = xs[first_d]
            ys[i] = ys[first_d]
        for k in range(len(det_indices) - 1):
            a = det_indices[k]
            b = det_indices[k + 1]
            if b - a > 1:
                ta, tb = ts[a], ts[b]
                span = max(1e-4, tb - ta)
                for i in range(a + 1, b):
                    u = (ts[i] - ta) / span
                    xs[i] = xs[a] + (xs[b] - xs[a]) * u
                    ys[i] = ys[a] + (ys[b] - ys[a]) * u
        last_d = det_indices[-1]
        for i in range(last_d + 1, n):
            xs[i] = xs[last_d]
            ys[i] = ys[last_d]

    # 3. Zero-phase speaker center trajectory: time-bounded median (<= 0.6s radius) + symmetric Gaussian
    med_xs = [
        float(np.median([xs[j] for j in range(n) if abs(ts[j] - ts[i]) <= 0.60] or [xs[i]]))
        for i in range(n)
    ]
    med_ys = [
        float(np.median([ys[j] for j in range(n) if abs(ts[j] - ts[i]) <= 0.60] or [ys[i]]))
        for i in range(n)
    ]

    def _gauss_smooth(vals: list[float], sigma_sec: float) -> list[float]:
        if sigma_sec <= 0.01 or n < 3:
            return list(vals)
        out_v = []
        inv_2s2 = 1.0 / (2.0 * sigma_sec * sigma_sec)
        for i in range(n):
            ti = ts[i]
            w_sum = 0.0
            v_sum = 0.0
            for j in range(n):
                dt = ts[j] - ti
                if abs(dt) > sigma_sec * 3.2:
                    continue
                w = math.exp(-(dt * dt) * inv_2s2)
                w_sum += w
                v_sum += w * vals[j]
            out_v.append(v_sum / w_sum if w_sum > 0 else vals[i])
        return out_v

    s_x = _gauss_smooth(med_xs, 0.35)
    s_y = _gauss_smooth(med_ys, 0.70)

    # 4. Natural, speaker-scale-aware dynamic zoom trajectory
    if src_h >= 1800:
        max_zoom_res = 1.70
    elif src_h >= 960:
        max_zoom_res = 1.52
    elif src_h >= 650:
        max_zoom_res = 1.34
    else:
        max_zoom_res = 1.22

    is_wide_out = crop_w_norm >= 0.95
    max_zoom = min(max_zoom_res, 1.24) if is_wide_out else max_zoom_res
    min_zoom = 1.0 if is_wide_out else 1.04

    face_hs = [
        float(raw_points[i]["faceH"])
        for i in range(n)
        if det[i] and isinstance(raw_points[i].get("faceH"), (int, float)) and float(raw_points[i]["faceH"]) > 0.01
    ]
    body_hs = [
        float(raw_points[i]["bodyH"])
        for i in range(n)
        if det[i] and isinstance(raw_points[i].get("bodyH"), (int, float)) and float(raw_points[i]["bodyH"]) > 0.05
    ]

    if face_hs:
        med_fh = float(np.median(face_hs))
        base_zoom = max(min_zoom, min(max_zoom - 0.12, 0.15 / max(0.04, med_fh)))
    elif body_hs:
        med_bh = float(np.median(body_hs))
        base_zoom = max(1.14 if not is_wide_out else 1.06, min(max_zoom - 0.12, 0.68 / max(0.25, med_bh)))
    else:
        base_zoom = 1.08 if is_wide_out else min(1.24, max_zoom - 0.10)

    if is_wide_out:
        base_zoom = min(base_zoom, 1.12)

    raw_speeds: list[float] = []
    for i in range(n):
        lo_i = max(0, i - 1)
        hi_i = min(n - 1, i + 1)
        dt_sp = max(0.1, ts[hi_i] - ts[lo_i])
        raw_speeds.append(abs(s_x[hi_i] - s_x[lo_i]) / dt_sp)
    speeds = _gauss_smooth(raw_speeds, 0.65)

    total_dur = max(4.0, ts[-1] - ts[0]) if n >= 2 else 8.0
    period = max(8.0, min(16.0, total_dur * 1.15))
    breath_amp = 0.07 if is_wide_out else 0.13

    raw_z: list[float] = []
    for i in range(n):
        walk_pullback = min(0.14, max(0.0, (speeds[i] - 0.03) * 0.95))
        t_rel = ts[i] - ts[0]
        breath = breath_amp * (0.5 * (1.0 - math.cos(2.0 * math.pi * t_rel / period)))
        raw_z.append(base_zoom - 0.04 + breath - walk_pullback)

    z_smooth = _gauss_smooth(raw_z, 0.85)
    zs = [max(min_zoom, min(max_zoom, float(zv))) for zv in z_smooth]

    # 5. Bidirectional virtual gimbal with zoom-aware deadband + guaranteed inner-40% safe-zone invariant
    max_speed = 0.48
    follow_gain = 4.5

    def _gimbal_pass(indices: list[int]) -> list[float]:
        out_p = [0.0] * n
        pos = s_x[indices[0]]
        out_p[indices[0]] = pos
        prev_t = ts[indices[0]]
        for idx in indices[1:]:
            dt = max(0.02, abs(ts[idx] - prev_t))
            prev_t = ts[idx]
            target = s_x[idx]
            eff_w = crop_w_norm / max(1.0, zs[idx])
            dead_r = 0.06 * eff_w
            safe_r = 0.20 * eff_w
            err = target - pos
            if abs(err) > dead_r:
                excess = err - math.copysign(dead_r, err)
                step = excess * min(1.0, follow_gain * dt)
                max_step = max_speed * dt
                if abs(step) > max_step:
                    step = math.copysign(max_step, step)
                pos += step
            if pos < target - safe_r:
                pos = target - safe_r
            elif pos > target + safe_r:
                pos = target + safe_r
            out_p[idx] = pos
        return out_p

    fwd = _gimbal_pass(list(range(n)))
    bwd = _gimbal_pass(list(range(n - 1, -1, -1)))
    cam_x = [0.5 * (fwd[i] + bwd[i]) for i in range(n)]

    # Re-enforce zoom-aware guaranteed safe-zone invariant after bidirectional averaging
    for i in range(n):
        safe_r_i = 0.20 * (crop_w_norm / max(1.0, zs[i]))
        if cam_x[i] < s_x[i] - safe_r_i:
            cam_x[i] = s_x[i] - safe_r_i
        elif cam_x[i] > s_x[i] + safe_r_i:
            cam_x[i] = s_x[i] + safe_r_i

    cam_x = _gauss_smooth(cam_x, 0.18)

    smoothed = []
    for i in range(n):
        eff_w = crop_w_norm / max(1.0, zs[i])
        min_cx_i = eff_w / 2.0
        max_cx_i = 1.0 - eff_w / 2.0
        cx = max(min_cx_i, min(max_cx_i, cam_x[i]))
        cy = max(0.15, min(0.75, s_y[i]))
        smoothed.append({
            "t": round(ts[i], 3),
            "centerX": round(float(cx), 4),
            "centerY": round(float(cy), 4),
            "zoom": round(float(zs[i]), 4),
            "detected": det[i],
        })
    return smoothed


def _rdp_simplify(pts: list[tuple[float, float]], eps: float) -> list[tuple[float, float]]:
    if len(pts) <= 2:
        return pts
    t0, x0 = pts[0]
    t1, x1 = pts[-1]
    dt = max(1e-6, t1 - t0)
    max_err = -1.0
    max_idx = -1
    for i in range(1, len(pts) - 1):
        ti, xi = pts[i]
        x_interp = x0 + (x1 - x0) * ((ti - t0) / dt)
        err = abs(xi - x_interp)
        if err > max_err:
            max_err = err
            max_idx = i
    if max_err > eps and max_idx != -1:
        left = _rdp_simplify(pts[: max_idx + 1], eps)
        right = _rdp_simplify(pts[max_idx:], eps)
        return left[:-1] + right
    return [pts[0], pts[-1]]


def build_dynamic_crop_x_expr(
    points: list[dict],
    src_w: int,
    src_h: int,
    out_w: int,
    out_h: int,
) -> str:
    crop_w, crop_h, static_x, crop_y = compute_crop_box(src_w, src_h, out_w, out_h, 0.5)
    max_x = max(0, src_w - crop_w)
    if max_x <= 0 or len(points) < 2:
        if points:
            med_cx = float(np.median([float(p.get("centerX", 0.5)) for p in points]))
            _, _, sx, _ = compute_crop_box(src_w, src_h, out_w, out_h, med_cx)
            return f"w={crop_w}:h={crop_h}:x={sx}:y={crop_y}"
        return f"w={crop_w}:h={crop_h}:x={static_x}:y={crop_y}"

    raw_xy: list[tuple[float, float]] = []
    for p in points:
        t_val = max(0.0, float(p.get("t", 0.0)))
        cx = float(p.get("centerX", 0.5))
        px_x = max(0.0, min(float(max_x), cx * src_w - crop_w / 2.0))
        if raw_xy and abs(t_val - raw_xy[-1][0]) < 0.01:
            raw_xy[-1] = (t_val, px_x)
        else:
            raw_xy.append((t_val, px_x))

    xs_only = [x for _, x in raw_xy]
    if max(xs_only) - min(xs_only) < 3.0 or len(raw_xy) < 2:
        sx = int(max(0, min(max_x, round(float(np.median(xs_only))))))
        return f"w={crop_w}:h={crop_h}:x={sx}:y={crop_y}"

    tol = 2.5
    simp = _rdp_simplify(raw_xy, tol)
    while len(simp) > 65 and tol < 20.0:
        tol *= 1.35
        simp = _rdp_simplify(raw_xy, tol)
    if len(simp) > 65:
        idxs = np.linspace(0, len(simp) - 1, 65, dtype=int)
        simp = [simp[int(i)] for i in idxs]

    segments: list[tuple[float, float, float, float]] = []
    for i in range(len(simp) - 1):
        t0, x0 = simp[i]
        t1, x1 = simp[i + 1]
        if t1 > t0 + 0.005:
            segments.append((t0, x0, t1, x1))

    if not segments:
        sx = int(max(0, min(max_x, round(simp[0][1]))))
        return f"w={crop_w}:h={crop_h}:x={sx}:y={crop_y}"

    def _leaf_expr(seg: tuple[float, float, float, float]) -> str:
        t0, x0, t1, x1 = seg
        if abs(x1 - x0) < 0.5:
            return f"{x0:.1f}"
        dt = max(0.01, t1 - t0)
        return f"({x0:.1f}+{(x1 - x0):.2f}*clip((t-{t0:.3f})/{dt:.3f},0,1))"

    def _tree_expr(lo: int, hi: int) -> str:
        if lo == hi:
            return _leaf_expr(segments[lo])
        mid = (lo + hi) // 2
        t_split = segments[mid][2]
        left = _tree_expr(lo, mid)
        right = _tree_expr(mid + 1, hi)
        return f"if(lt(t,{t_split:.3f}),{left},{right})"

    expr = f"clip({_tree_expr(0, len(segments) - 1)},0,{max_x})"
    return f"w={crop_w}:h={crop_h}:x='{expr}':y={crop_y}"


def _build_piecewise_tree_expr(
    raw_tv: list[tuple[float, float]],
    tol: float,
    max_segs: int = 48,
    decimals: int = 4,
) -> str:
    if not raw_tv:
        return "0"
    dedup: list[tuple[float, float]] = []
    for t_val, v_val in raw_tv:
        t_c = max(0.0, float(t_val))
        v_c = float(v_val)
        if dedup and abs(t_c - dedup[-1][0]) < 0.01:
            dedup[-1] = (t_c, v_c)
        else:
            dedup.append((t_c, v_c))

    vals = [v for _, v in dedup]
    if len(dedup) < 2 or max(vals) - min(vals) < tol * 0.6:
        return f"{float(np.median(vals)):.{decimals}f}"

    cur_tol = tol
    simp = _rdp_simplify(dedup, cur_tol)
    while len(simp) > max_segs + 1 and cur_tol < tol * 8.0:
        cur_tol *= 1.35
        simp = _rdp_simplify(dedup, cur_tol)
    if len(simp) > max_segs + 1:
        idxs = np.linspace(0, len(simp) - 1, max_segs + 1, dtype=int)
        simp = [simp[int(i)] for i in idxs]

    segments: list[tuple[float, float, float, float]] = []
    for i in range(len(simp) - 1):
        t0, v0 = simp[i]
        t1, v1 = simp[i + 1]
        if t1 > t0 + 0.005:
            segments.append((t0, v0, t1, v1))

    if not segments:
        return f"{simp[0][1]:.{decimals}f}"

    def _leaf(seg: tuple[float, float, float, float]) -> str:
        t0, v0, t1, v1 = seg
        if abs(v1 - v0) < tol * 0.25:
            return f"{v0:.{decimals}f}"
        dt = max(0.01, t1 - t0)
        return f"({v0:.{decimals}f}+{(v1 - v0):.{decimals}f}*clip((t-{t0:.3f})/{dt:.3f},0,1))"

    def _tree(lo: int, hi: int) -> str:
        if lo == hi:
            return _leaf(segments[lo])
        mid = (lo + hi) // 2
        t_split = segments[mid][2]
        return f"if(lt(t,{t_split:.3f}),{_tree(lo, mid)},{_tree(mid + 1, hi)})"

    return _tree(0, len(segments) - 1)


def build_dynamic_pan_zoom_filter(
    points: list[dict],
    src_w: int,
    src_h: int,
    out_w: int,
    out_h: int,
) -> str:
    if not points:
        crop_w, crop_h, crop_x, crop_y = compute_crop_box(src_w, src_h, out_w, out_h, 0.5)
        return f"setpts=PTS-STARTPTS,crop={crop_w}:{crop_h}:{crop_x}:{crop_y}"

    zs = [max(1.0, min(1.8, float(p.get("zoom", 1.0)))) for p in points]
    max_z = max(zs) if zs else 1.0
    if max_z <= 1.015:
        return f"setpts=PTS-STARTPTS,crop={build_dynamic_crop_x_expr(points, src_w, src_h, out_w, out_h)}"

    work_h = max(2, min(src_h, 1280) // 2 * 2)
    work_w = max(2, int(round(src_w * (work_h / float(max(1, src_h))))) // 2 * 2)
    crop_w, crop_h, _, _ = compute_crop_box(work_w, work_h, out_w, out_h, 0.5)

    zoom_tv = [(float(p.get("t", 0.0)), max(1.0, min(1.8, float(p.get("zoom", 1.0))))) for p in points]
    cx_tv = [(float(p.get("t", 0.0)), max(0.0, min(1.0, float(p.get("centerX", 0.5))))) for p in points]
    cy_tv = [(float(p.get("t", 0.0)), max(0.0, min(1.0, float(p.get("centerY", 0.40))))) for p in points]

    zoom_expr = f"clip({_build_piecewise_tree_expr(zoom_tv, 0.008, 48, 4)},1.0,1.8)"
    cx_expr = f"clip({_build_piecewise_tree_expr(cx_tv, 0.003, 48, 4)},0.0,1.0)"
    cy_expr = f"clip({_build_piecewise_tree_expr(cy_tv, 0.004, 48, 4)},0.0,1.0)"

    head_frac = 0.30
    dyn_w_expr = f"max({crop_w},trunc({work_w}*({zoom_expr})/2)*2)"
    dyn_h_expr = f"max({crop_h},trunc({work_h}*({zoom_expr})/2)*2)"
    scale_part = (
        f"scale=w='{dyn_w_expr}':"
        f"h='{dyn_h_expr}':eval=frame:flags=bilinear"
    )
    crop_part = (
        f"crop=w={crop_w}:h={crop_h}:"
        f"x='clip(({cx_expr})*({dyn_w_expr})-{crop_w / 2.0:.1f},0,({dyn_w_expr})-{crop_w})':"
        f"y='clip(({cy_expr})*({dyn_h_expr})-{head_frac * crop_h:.1f},0,({dyn_h_expr})-{crop_h})'"
    )
    return f"setpts=PTS-STARTPTS,{scale_part},{crop_part}"


def track_speaker_clip(
    video_path: str,
    start_sec: float,
    end_sec: float,
    src_w: int,
    src_h: int,
    out_w: int,
    out_h: int,
    seed_track_points: list[dict] | None = None,
) -> list[dict]:
    duration_sec = max(0.5, end_sec - start_sec)
    sample_fps = 5.0 if duration_sec <= 120.0 else max(2.5, 600.0 / duration_sec)
    det_w = 640
    det_h = max(2, int(round(src_h * (det_w / float(max(1, src_w))))) // 2 * 2)
    frame_bytes = det_w * det_h * 3

    cmd = [
        "ffmpeg",
        "-v",
        "error",
        "-ss",
        f"{start_sec:.3f}",
        "-t",
        f"{duration_sec:.3f}",
        "-i",
        str(Path(video_path).resolve()),
        "-vf",
        f"fps={sample_fps:.3f},scale={det_w}:{det_h}",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "bgr24",
        "-",
    ]
    frames: list[np.ndarray] = []
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        while proc.stdout is not None:
            buf = proc.stdout.read(frame_bytes)
            if len(buf) < frame_bytes:
                break
            frame = np.frombuffer(buf, dtype=np.uint8).reshape((det_h, det_w, 3)).copy()
            frames.append(frame)
    finally:
        if proc.stdout is not None:
            proc.stdout.close()
        proc.wait(timeout=15)

    if not frames:
        return []

    bg_idxs = np.linspace(0, len(frames) - 1, min(25, len(frames)), dtype=int)
    bg_stack = [cv2.cvtColor(frames[int(i)], cv2.COLOR_BGR2GRAY) for i in bg_idxs]
    bg_gray = np.median(np.stack(bg_stack, axis=0), axis=0).astype(np.uint8)

    seed_x = None
    seed_y = None
    if seed_track_points:
        det_seeds = [p for p in seed_track_points if p.get("detected")]
        if det_seeds:
            seed_x = float(np.median([float(p["centerX"]) for p in det_seeds]))
            seed_y = float(np.median([float(p.get("centerY", 0.40)) for p in det_seeds]))

    tracker = SpeakerTracker(det_w, det_h, bg_gray=bg_gray, seed_x=seed_x, seed_y=seed_y)
    raw_points: list[dict] = []
    for idx, frame in enumerate(frames):
        t_rel = idx / sample_fps
        raw_points.append(tracker.update(frame, t_rel))

    return smooth_speaker_trajectory(raw_points, src_w, src_h, out_w, out_h)


def track_faces(video_path: str, output_path: str) -> None:
    has_video, width, height = probe_has_video(video_path)
    if not has_video:
        width, height = 1280, 720

    fps = 30.0
    duration = 0.0
    cap = cv2.VideoCapture(video_path)
    if cap.isOpened():
        fps = float(cap.get(cv2.CAP_PROP_FPS) or 30.0)
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        if total_frames > 0 and fps > 0:
            duration = total_frames / fps
        cap.release()
    if duration <= 0:
        duration = _probe_video_duration_ffprobe(video_path)

    if duration <= 0:
        sample_fps = 1.0
    elif duration < 120:
        sample_fps = 2.0
    elif duration < 900:
        sample_fps = 1.0
    elif duration < 2700:
        sample_fps = 0.67
    else:
        sample_fps = 0.5
    if duration > 0:
        sample_fps = max(0.25, min(sample_fps, 1800.0 / duration))

    det_w = 640
    det_h = max(2, int(round(height * (det_w / float(max(1, width))))) // 2 * 2)
    frame_bytes = det_w * det_h * 3
    expected_samples = max(1, int(math.ceil(duration * sample_fps))) if duration > 0 else 100

    cmd = [
        "ffmpeg",
        "-v",
        "error",
        "-i",
        str(Path(video_path).resolve()),
        "-vf",
        f"fps={sample_fps:.4f},scale={det_w}:{det_h}",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "bgr24",
        "-",
    ]

    tracker = SpeakerTracker(det_w, det_h, bg_gray=None)
    bg_ring: deque[np.ndarray] = deque(maxlen=25)
    raw_points: list[dict] = []
    last_pct = -10
    idx = 0

    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        while proc.stdout is not None:
            buf = proc.stdout.read(frame_bytes)
            if len(buf) < frame_bytes:
                break
            frame = np.frombuffer(buf, dtype=np.uint8).reshape((det_h, det_w, 3)).copy()
            gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
            bg_ring.append(gray)
            if len(bg_ring) >= 3 and (tracker.bg_gray is None or idx % 5 == 0):
                tracker.bg_gray = np.median(np.stack(list(bg_ring), axis=0), axis=0).astype(np.uint8)

            t_sec = idx / sample_fps
            raw_points.append(tracker.update(frame, t_sec))
            idx += 1

            pct = min(99, int((idx / float(expected_samples)) * 100))
            if pct >= last_pct + 10:
                last_pct = pct
                print(
                    json.dumps({
                        "type": "progress",
                        "percent": pct,
                        "message": f"Tracking speaker framing ({pct}%)...",
                    }),
                    flush=True,
                )
    finally:
        if proc.stdout is not None:
            proc.stdout.close()
        proc.wait(timeout=15)

    smoothed = smooth_speaker_trajectory(raw_points, width, height, 1080, 1920)
    out = {
        "width": width,
        "height": height,
        "fps": round(fps, 3),
        "duration": round(duration, 3),
        "trackerVersion": 3,
        "points": smoothed,
    }
    Path(output_path).parent.mkdir(parents=True, exist_ok=True)
    Path(output_path).write_text(json.dumps(out, indent=2), encoding="utf-8")


def build_ass_file(
    ass_path: Path,
    words: list,
    style: dict,
    start_sec: float,
    end_sec: float,
    out_w: int,
    out_h: int,
) -> None:
    typography = style.get("typography", "Modern")
    font_name = FONT_MAP.get(typography, "Poppins")
    size_map = {"small": 52, "medium": 66, "large": 82}
    font_size = size_map.get(style.get("captionSize", "medium"), 66)
    if out_w == 1920:
        font_size = int(font_size * 0.88)

    pos = style.get("position", "mid")
    if pos == "top":
        alignment = 8
        margin_v = int(out_h * 0.14)
    elif pos == "bottom":
        alignment = 2
        margin_v = int(out_h * 0.14)
    else:
        alignment = 5
        margin_v = 40

    text_color = style.get("colorHex", "#FFFFFF")
    bg_style = style.get("backgroundStyle", "none")
    bg_color = style.get("backgroundColorHex", "#002A3C")
    enable_karaoke = bool(style.get("highlights", True))
    highlight_color = style.get("highlightColorHex", "#6FB3C8")

    # ASS Karaoke: PrimaryColour is the color AFTER sweep, SecondaryColour is color BEFORE sweep!
    primary_ass = hex_to_ass(highlight_color if enable_karaoke else text_color, 0)
    secondary_ass = hex_to_ass(text_color, 0)

    if bg_style == "background":
        border_style = 3
        outline_w = 18
        shadow = 0
        outline_col = hex_to_ass(bg_color, 25)
        back_col = hex_to_ass(bg_color, 25)
    elif bg_style == "border":
        border_style = 1
        outline_w = 6
        shadow = 2
        outline_col = hex_to_ass(bg_color, 0)
        back_col = hex_to_ass("#000000", 140)
    else:
        border_style = 1
        outline_w = 5
        shadow = 3
        outline_col = hex_to_ass("#001018", 40)
        back_col = hex_to_ass("#000000", 130)

    header = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {out_w}
PlayResY: {out_h}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,{font_name},{font_size},{primary_ass},{secondary_ass},{outline_col},{back_col},1,0,0,0,100,100,0,0,{border_style},{outline_w},{shadow},{alignment},60,60,{margin_v},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""

    # Group clip words into readable 4-word chunks
    clip_words = [
        w for w in words
        if float(w.get("end", 0)) > start_sec and float(w.get("start", 0)) < end_sec
    ]
    if not clip_words:
        ass_path.write_text(header, encoding="utf-8")
        return

    lines = []
    chunk_size = 4
    for i in range(0, len(clip_words), chunk_size):
        chunk = clip_words[i : i + chunk_size]
        c_start = max(0.0, float(chunk[0]["start"]) - start_sec)
        c_end = max(c_start + 0.25, min(end_sec - start_sec, float(chunk[-1]["end"]) - start_sec))
        if i + chunk_size < len(clip_words):
            next_start = max(0.0, float(clip_words[i + chunk_size]["start"]) - start_sec)
            c_end = max(c_end, min(next_start, c_end + 0.25))

        if enable_karaoke:
            parts = []
            cursor = c_start
            force_upper = bool(style.get("uppercase", False)) or typography in ("GardenResolve", "Condensed")
            for w in chunk:
                w_start = max(cursor, float(w["start"]) - start_sec)
                w_end = max(w_start + 0.08, float(w["end"]) - start_sec)
                gap_cs = max(0, int(round((w_start - cursor) * 100)))
                dur_cs = max(8, int(round((w_end - w_start) * 100)))
                clean_tok = str(w["word"]).replace("{", "").replace("}", "").replace("\\", "")
                if force_upper:
                    clean_tok = clean_tok.upper()
                if gap_cs > 0:
                    parts.append(f"{{\\kf{gap_cs}}}{{\\kf{dur_cs}}}{clean_tok}")
                else:
                    parts.append(f"{{\\kf{dur_cs}}}{clean_tok}")
                cursor = w_end
            text_line = " ".join(parts)
        else:
            force_upper = bool(style.get("uppercase", False)) or typography in ("GardenResolve", "Condensed")
            raw_tokens = [str(w["word"]).replace("{", "").replace("}", "") for w in chunk]
            if force_upper:
                raw_tokens = [tok.upper() for tok in raw_tokens]
            text_line = " ".join(raw_tokens)

        lines.append(
            f"Dialogue: 0,{format_ass_time(c_start)},{format_ass_time(c_end)},Default,,0,0,0,,{text_line}"
        )

    ass_path.write_text(header + "\n".join(lines) + "\n", encoding="utf-8")


def probe_has_video(media_path: str) -> tuple[bool, int, int]:
    try:
        cmd = [
            "ffprobe", "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=width,height", "-of", "json", media_path
        ]
        res = subprocess.run(cmd, capture_output=True, text=True)
        if res.returncode == 0:
            data = json.loads(res.stdout)
            streams = data.get("streams") or []
            if streams:
                return True, int(streams[0].get("width", 1280)), int(streams[0].get("height", 720))
    except Exception:
        pass

    # Fallback via OpenCV when ffprobe binary cannot execute (e.g. Apple Silicon without Rosetta 2)
    try:
        cap = cv2.VideoCapture(media_path)
        if cap.isOpened():
            w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
            h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
            ok, _ = cap.read()
            cap.release()
            if ok and w > 0 and h > 0:
                return True, w, h
        else:
            cap.release()
    except Exception:
        pass
    return False, 0, 0


def ffmpeg_has_ass_filter() -> bool:
    try:
        res = subprocess.run(
            ["ffmpeg", "-filters", "-hide_banner"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        return res.returncode == 0 and (" ass " in res.stdout or "\n T.. ass " in res.stdout or "libass" in res.stdout)
    except Exception:
        return False


def hex_to_rgba(hex_color: str, alpha: int = 255) -> tuple[int, int, int, int]:
    c = (hex_color or "#FFFFFF").strip().lstrip("#")
    if len(c) == 3:
        c = "".join(ch * 2 for ch in c)
    if len(c) != 6:
        c = "FFFFFF"
    return (int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16), alpha)


def load_pil_font(fonts_dir: Path, typography: str, font_size: int):
    from PIL import ImageFont

    candidates = FONT_FILE_MAP.get(typography, ["Poppins.ttf"]) + ["Yankee-Bold.otf", "Poppins.ttf"]
    for name in candidates:
        fp = fonts_dir / name
        if fp.exists():
            try:
                return ImageFont.truetype(str(fp), font_size)
            except Exception:
                pass
    return ImageFont.load_default()


def build_pillow_overlay_track(
    tmp: Path,
    words: list,
    style: dict,
    start_sec: float,
    end_sec: float,
    out_w: int,
    out_h: int,
    fonts_dir: Path,
) -> Path:
    """Fallback caption renderer when Homebrew ffmpeg lacks libass/ass filter."""
    from PIL import Image, ImageDraw

    typography = style.get("typography", "Modern")
    size_map = {"small": 44, "medium": 56, "large": 70}
    font_size = size_map.get(style.get("captionSize", "medium"), 56)
    if out_w == 1920:
        font_size = int(font_size * 0.88)
    font = load_pil_font(fonts_dir, typography, font_size)

    pos = style.get("position", "mid")
    text_rgba = hex_to_rgba(style.get("colorHex", "#FFFFFF"), 255)
    bg_style = style.get("backgroundStyle", "none")
    bg_rgba = hex_to_rgba(style.get("backgroundColorHex", "#002A3C"), 225)
    enable_karaoke = bool(style.get("highlights", True))
    hi_rgba = hex_to_rgba(style.get("highlightColorHex", "#6FB3C8"), 255)

    clip_words = [
        w for w in words
        if float(w.get("end", 0)) > start_sec and float(w.get("start", 0)) < end_sec
    ]

    duration_sec = max(0.5, end_sec - start_sec)
    frames_dir = tmp / "caption_frames"
    frames_dir.mkdir(exist_ok=True)
    concat_lines = ["ffconcat version 1.0"]

    def make_frame(chunk_words: list, active_idx: int, out_png: Path) -> None:
        img = Image.new("RGBA", (out_w, out_h), (0, 0, 0, 0))
        if not chunk_words:
            img.save(out_png)
            return
        draw = ImageDraw.Draw(img)
        tokens = [str(w["word"]).strip() for w in chunk_words]
        if bool(style.get("uppercase", False)) or typography in ("GardenResolve", "Condensed"):
            tokens = [t.upper() for t in tokens]

        max_line_w = int(out_w * 0.84)
        space_w = draw.textlength(" ", font=font)
        # Wrap into 1 or 2 lines cleanly
        lines_toks: list[list[tuple[int, str]]] = [[]]
        cur_w = 0.0
        for idx_t, tok in enumerate(tokens):
            tw = draw.textlength(tok, font=font)
            add_w = tw + (space_w if lines_toks[-1] else 0.0)
            if lines_toks[-1] and cur_w + add_w > max_line_w:
                lines_toks.append([(idx_t, tok)])
                cur_w = tw
            else:
                lines_toks[-1].append((idx_t, tok))
                cur_w += add_w

        line_h = int(font_size * 1.28)
        block_h = line_h * len(lines_toks)
        line_widths = [
            sum(draw.textlength(t, font=font) for _, t in ln) + space_w * max(0, len(ln) - 1)
            for ln in lines_toks
        ]
        max_w = max(line_widths) if line_widths else 100

        if pos == "top":
            top_y = int(out_h * 0.14)
        elif pos == "bottom":
            top_y = int(out_h * 0.86) - block_h
        else:
            top_y = (out_h - block_h) // 2

        if bg_style == "background":
            pad_x, pad_y = 24, 14
            rx0 = (out_w - max_w) / 2 - pad_x
            ry0 = top_y - pad_y
            rx1 = (out_w + max_w) / 2 + pad_x
            ry1 = top_y + block_h + pad_y
            draw.rounded_rectangle([rx0, ry0, rx1, ry1], radius=18, fill=bg_rgba)

        for row_i, ln in enumerate(lines_toks):
            lw = line_widths[row_i]
            cursor_x = (out_w - lw) / 2.0
            y = top_y + row_i * line_h
            for idx_t, tok in ln:
                col = hi_rgba if (enable_karaoke and idx_t <= active_idx) else text_rgba
                stroke_col = bg_rgba if bg_style == "border" else (0, 16, 24, 210)
                stroke_w = 4 if bg_style != "background" else 0
                draw.text(
                    (cursor_x, y),
                    tok,
                    font=font,
                    fill=col,
                    stroke_width=stroke_w,
                    stroke_fill=stroke_col,
                )
                cursor_x += draw.textlength(tok, font=font) + space_w

        img.save(out_png)

    # Build timeline slices: blank gap + per-word highlight frames
    timeline: list[tuple[float, float, list, int]] = []
    chunk_size = 4
    cursor = 0.0
    for i in range(0, len(clip_words), chunk_size):
        chunk = clip_words[i : i + chunk_size]
        c_start = max(cursor, float(chunk[0]["start"]) - start_sec)
        c_end = max(c_start + 0.25, min(duration_sec, float(chunk[-1]["end"]) - start_sec))
        if c_start > cursor + 0.04:
            timeline.append((cursor, c_start, [], -1))
        if enable_karaoke:
            w_cursor = c_start
            for wi, w in enumerate(chunk):
                w_end = c_end if wi == len(chunk) - 1 else min(c_end, max(w_cursor + 0.08, float(w["end"]) - start_sec))
                if w_end > w_cursor + 0.02:
                    timeline.append((w_cursor, w_end, chunk, wi))
                    w_cursor = w_end
        else:
            timeline.append((c_start, c_end, chunk, -1))
        cursor = c_end

    if cursor < duration_sec:
        timeline.append((cursor, duration_sec, [], -1))

    if not timeline:
        timeline.append((0.0, duration_sec, [], -1))

    blank_png = frames_dir / "blank.png"
    make_frame([], -1, blank_png)

    for idx_f, (t0, t1, ch, act) in enumerate(timeline):
        dur = max(0.04, t1 - t0)
        if not ch:
            png_path = blank_png
        else:
            png_path = frames_dir / f"f_{idx_f:04d}.png"
            make_frame(ch, act, png_path)
        concat_lines.append(f"file '{png_path.as_posix()}'")
        concat_lines.append(f"duration {dur:.4f}")

    # ffconcat requires trailing file entry so last frame holds its duration
    concat_lines.append(f"file '{blank_png.as_posix()}'")
    concat_file = tmp / "captions.ffconcat"
    concat_file.write_text("\n".join(concat_lines) + "\n", encoding="utf-8")
    return concat_file


def render_clip(args: argparse.Namespace) -> None:
    words = json.loads(Path(args.words_json).read_text(encoding="utf-8"))
    style = json.loads(Path(args.style_json).read_text(encoding="utf-8"))
    aspect = style.get("aspectRatio", "9:16")
    out_w, out_h = ASPECT_RES.get(aspect, (1080, 1920))

    start_sec = max(0.0, float(args.start_ms) / 1000.0)
    end_sec = max(start_sec + 1.0, float(args.end_ms) / 1000.0)
    duration_sec = end_sec - start_sec

    has_video, src_w, src_h = probe_has_video(args.input)
    facial_tracking = bool(style.get("facialTracking", True))

    seed_pts: list[dict] = []
    if facial_tracking and args.face_track_json and Path(args.face_track_json).exists():
        track_data = json.loads(Path(args.face_track_json).read_text(encoding="utf-8"))
        seed_pts = [
            p for p in track_data.get("points", [])
            if start_sec - 2.0 <= float(p.get("t", 0.0)) <= end_sec + 2.0
        ]

    crop_filter = ""
    if has_video and src_w > 0 and src_h > 0:
        if facial_tracking:
            clip_points = track_speaker_clip(
                args.input, start_sec, end_sec, src_w, src_h, out_w, out_h, seed_track_points=seed_pts
            )
            if not clip_points and seed_pts:
                shifted = [
                    {
                        "t": max(0.0, float(p["t"]) - start_sec),
                        "centerX": float(p.get("centerX", 0.5)),
                        "centerY": float(p.get("centerY", 0.40)),
                        "detected": bool(p.get("detected", False)),
                    }
                    for p in seed_pts
                ]
                clip_points = smooth_speaker_trajectory(shifted, src_w, src_h, out_w, out_h)
            crop_filter = build_dynamic_pan_zoom_filter(clip_points, src_w, src_h, out_w, out_h)
        else:
            crop_w, crop_h, crop_x, crop_y = compute_crop_box(src_w, src_h, out_w, out_h, 0.5)
            crop_filter = f"setpts=PTS-STARTPTS,crop={crop_w}:{crop_h}:{crop_x}:{crop_y}"

    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    has_words = any(
        float(w.get("end", 0)) > start_sec and float(w.get("start", 0)) < end_sec
        for w in words
    )
    show_captions = bool(style.get("showCaptions", True)) and has_words
    use_outro = bool(style.get("showOutroBumper", False))
    use_ass = ffmpeg_has_ass_filter()

    with tempfile.TemporaryDirectory(prefix="ambo_render_") as tmpdir:
        tmp = Path(tmpdir)
        fonts_local = tmp / "fonts"
        if args.fonts_dir and Path(args.fonts_dir).exists():
            shutil.copytree(args.fonts_dir, fonts_local)
        else:
            fonts_local.mkdir(exist_ok=True)

        wm_info = make_watermark_png(tmp, out_w, out_h, style)
        render_target = (tmp / "main_body.mp4") if use_outro else out_path.resolve()
        fc_script = tmp / "filter_complex.txt"
        input_resolved = str(Path(args.input).resolve())

        if not show_captions:
            if has_video and crop_filter:
                base_chain = f"[0:v:0]{crop_filter},scale={out_w}:{out_h}:flags=lanczos,setsar=1"
                if wm_info:
                    wm_path, wm_x, wm_y = wm_info
                    fc = f"{base_chain}[b];[b][1:v]overlay={wm_x}:{wm_y}:format=auto[v]"
                    fc_script.write_text(fc, encoding="utf-8")
                    cmd = [
                        "ffmpeg", "-y",
                        "-ss", f"{start_sec:.3f}",
                        "-t", f"{duration_sec:.3f}",
                        "-i", input_resolved,
                        "-i", str(wm_path),
                        "-filter_complex_script", str(fc_script),
                        "-map", "[v]", "-map", "0:a:0?",
                        "-r", "30", "-c:v", "libx264", "-preset", "fast", "-crf", "21", "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-ar", "44100", "-ac", "2", "-b:a", "128k", "-movflags", "+faststart",
                        str(render_target),
                    ]
                else:
                    fc = f"{base_chain}[v]"
                    fc_script.write_text(fc, encoding="utf-8")
                    cmd = [
                        "ffmpeg", "-y",
                        "-ss", f"{start_sec:.3f}",
                        "-t", f"{duration_sec:.3f}",
                        "-i", input_resolved,
                        "-filter_complex_script", str(fc_script),
                        "-map", "[v]", "-map", "0:a:0?",
                        "-r", "30", "-c:v", "libx264", "-preset", "fast", "-crf", "21", "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-ar", "44100", "-ac", "2", "-b:a", "128k", "-movflags", "+faststart",
                        str(render_target),
                    ]
            else:
                wave_h = max(180, int(out_h * 0.16))
                wave_y = int(out_h * 0.42)
                if wm_info:
                    wm_path, wm_x, wm_y = wm_info
                    fc = (
                        f"color=c=#1D3519:s={out_w}x{out_h}:r=30:d={duration_sec:.3f}[bg];"
                        f"[0:a]showwaves=s={out_w}x{wave_h}:mode=cline:colors=#BDD630|#F4F2E6:rate=30[waves];"
                        f"[bg][waves]overlay=0:{wave_y}:shortest=1[b];"
                        f"[b][1:v]overlay={wm_x}:{wm_y}:format=auto[v]"
                    )
                    fc_script.write_text(fc, encoding="utf-8")
                    cmd = [
                        "ffmpeg", "-y",
                        "-ss", f"{start_sec:.3f}",
                        "-t", f"{duration_sec:.3f}",
                        "-i", input_resolved,
                        "-i", str(wm_path),
                        "-filter_complex_script", str(fc_script),
                        "-map", "[v]", "-map", "0:a",
                        "-r", "30", "-c:v", "libx264", "-preset", "fast", "-crf", "21", "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-ar", "44100", "-ac", "2", "-b:a", "128k", "-shortest", "-movflags", "+faststart",
                        str(render_target),
                    ]
                else:
                    fc = (
                        f"color=c=#1D3519:s={out_w}x{out_h}:r=30:d={duration_sec:.3f}[bg];"
                        f"[0:a]showwaves=s={out_w}x{wave_h}:mode=cline:colors=#BDD630|#F4F2E6:rate=30[waves];"
                        f"[bg][waves]overlay=0:{wave_y}:shortest=1[v]"
                    )
                    fc_script.write_text(fc, encoding="utf-8")
                    cmd = [
                        "ffmpeg", "-y",
                        "-ss", f"{start_sec:.3f}",
                        "-t", f"{duration_sec:.3f}",
                        "-i", input_resolved,
                        "-filter_complex_script", str(fc_script),
                        "-map", "[v]", "-map", "0:a",
                        "-r", "30", "-c:v", "libx264", "-preset", "fast", "-crf", "21", "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-ar", "44100", "-ac", "2", "-b:a", "128k", "-shortest", "-movflags", "+faststart",
                        str(render_target),
                    ]
        elif use_ass:
            ass_file = tmp / "captions.ass"
            build_ass_file(ass_file, words, style, start_sec, end_sec, out_w, out_h)

            if has_video and crop_filter:
                base_ass = (
                    f"[0:v:0]{crop_filter},scale={out_w}:{out_h}:flags=lanczos,setsar=1,"
                    f"ass=captions.ass:fontsdir=fonts"
                )
                if wm_info:
                    wm_path, wm_x, wm_y = wm_info
                    fc = f"{base_ass}[b];[b][1:v]overlay={wm_x}:{wm_y}:format=auto[v]"
                    fc_script.write_text(fc, encoding="utf-8")
                    cmd = [
                        "ffmpeg", "-y",
                        "-ss", f"{start_sec:.3f}",
                        "-t", f"{duration_sec:.3f}",
                        "-i", input_resolved,
                        "-i", str(wm_path),
                        "-filter_complex_script", str(fc_script),
                        "-map", "[v]", "-map", "0:a:0?",
                        "-r", "30", "-c:v", "libx264", "-preset", "fast", "-crf", "21", "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-ar", "44100", "-ac", "2", "-b:a", "128k", "-movflags", "+faststart",
                        str(render_target),
                    ]
                else:
                    fc = f"{base_ass}[v]"
                    fc_script.write_text(fc, encoding="utf-8")
                    cmd = [
                        "ffmpeg", "-y",
                        "-ss", f"{start_sec:.3f}",
                        "-t", f"{duration_sec:.3f}",
                        "-i", input_resolved,
                        "-filter_complex_script", str(fc_script),
                        "-map", "[v]", "-map", "0:a:0?",
                        "-r", "30", "-c:v", "libx264", "-preset", "fast", "-crf", "21", "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-ar", "44100", "-ac", "2", "-b:a", "128k", "-movflags", "+faststart",
                        str(render_target),
                    ]
            else:
                wave_h = max(180, int(out_h * 0.16))
                wave_y = int(out_h * 0.20)
                if wm_info:
                    wm_path, wm_x, wm_y = wm_info
                    fc = (
                        f"color=c=#1D3519:s={out_w}x{out_h}:r=30:d={duration_sec:.3f}[bg];"
                        f"[0:a]showwaves=s={out_w}x{wave_h}:mode=cline:colors=#BDD630|#F4F2E6:rate=30[waves];"
                        f"[bg][waves]overlay=0:{wave_y}:shortest=1,ass=captions.ass:fontsdir=fonts[b];"
                        f"[b][1:v]overlay={wm_x}:{wm_y}:format=auto[v]"
                    )
                    fc_script.write_text(fc, encoding="utf-8")
                    cmd = [
                        "ffmpeg", "-y",
                        "-ss", f"{start_sec:.3f}",
                        "-t", f"{duration_sec:.3f}",
                        "-i", input_resolved,
                        "-i", str(wm_path),
                        "-filter_complex_script", str(fc_script),
                        "-map", "[v]", "-map", "0:a",
                        "-r", "30", "-c:v", "libx264", "-preset", "fast", "-crf", "21", "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-ar", "44100", "-ac", "2", "-b:a", "128k", "-shortest", "-movflags", "+faststart",
                        str(render_target),
                    ]
                else:
                    fc = (
                        f"color=c=#1D3519:s={out_w}x{out_h}:r=30:d={duration_sec:.3f}[bg];"
                        f"[0:a]showwaves=s={out_w}x{wave_h}:mode=cline:colors=#BDD630|#F4F2E6:rate=30[waves];"
                        f"[bg][waves]overlay=0:{wave_y}:shortest=1,ass=captions.ass:fontsdir=fonts[v]"
                    )
                    fc_script.write_text(fc, encoding="utf-8")
                    cmd = [
                        "ffmpeg", "-y",
                        "-ss", f"{start_sec:.3f}",
                        "-t", f"{duration_sec:.3f}",
                        "-i", input_resolved,
                        "-filter_complex_script", str(fc_script),
                        "-map", "[v]", "-map", "0:a",
                        "-r", "30", "-c:v", "libx264", "-preset", "fast", "-crf", "21", "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-ar", "44100", "-ac", "2", "-b:a", "128k", "-shortest", "-movflags", "+faststart",
                        str(render_target),
                    ]
        else:
            concat_file = build_pillow_overlay_track(
                tmp, words, style, start_sec, end_sec, out_w, out_h, fonts_local
            )
            if has_video and crop_filter:
                base_chain = f"[0:v:0]{crop_filter},scale={out_w}:{out_h}:flags=lanczos,setsar=1[base];"
                if wm_info:
                    wm_path, wm_x, wm_y = wm_info
                    fc = (
                        f"{base_chain}"
                        f"[base][1:v]overlay=0:0:shortest=1[c];"
                        f"[c][2:v]overlay={wm_x}:{wm_y}:format=auto[v]"
                    )
                    fc_script.write_text(fc, encoding="utf-8")
                    cmd = [
                        "ffmpeg", "-y",
                        "-ss", f"{start_sec:.3f}",
                        "-t", f"{duration_sec:.3f}",
                        "-i", input_resolved,
                        "-f", "concat", "-safe", "0", "-i", str(concat_file),
                        "-i", str(wm_path),
                        "-filter_complex_script", str(fc_script),
                        "-map", "[v]", "-map", "0:a:0?",
                        "-r", "30", "-c:v", "libx264", "-preset", "fast", "-crf", "21", "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-ar", "44100", "-ac", "2", "-b:a", "128k", "-shortest", "-movflags", "+faststart",
                        str(render_target),
                    ]
                else:
                    fc = f"{base_chain}[base][1:v]overlay=0:0:shortest=1[v]"
                    fc_script.write_text(fc, encoding="utf-8")
                    cmd = [
                        "ffmpeg", "-y",
                        "-ss", f"{start_sec:.3f}",
                        "-t", f"{duration_sec:.3f}",
                        "-i", input_resolved,
                        "-f", "concat", "-safe", "0", "-i", str(concat_file),
                        "-filter_complex_script", str(fc_script),
                        "-map", "[v]", "-map", "0:a:0?",
                        "-r", "30", "-c:v", "libx264", "-preset", "fast", "-crf", "21", "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-ar", "44100", "-ac", "2", "-b:a", "128k", "-shortest", "-movflags", "+faststart",
                        str(render_target),
                    ]
            else:
                wave_h = max(180, int(out_h * 0.16))
                wave_y = int(out_h * 0.20)
                if wm_info:
                    wm_path, wm_x, wm_y = wm_info
                    fc = (
                        f"color=c=#1D3519:s={out_w}x{out_h}:r=30:d={duration_sec:.3f}[bg];"
                        f"[0:a]showwaves=s={out_w}x{wave_h}:mode=cline:colors=#BDD630|#F4F2E6:rate=30[waves];"
                        f"[bg][waves]overlay=0:{wave_y}:shortest=1[base];"
                        f"[base][1:v]overlay=0:0:shortest=1[c];"
                        f"[c][2:v]overlay={wm_x}:{wm_y}:format=auto[v]"
                    )
                    fc_script.write_text(fc, encoding="utf-8")
                    cmd = [
                        "ffmpeg", "-y",
                        "-ss", f"{start_sec:.3f}",
                        "-t", f"{duration_sec:.3f}",
                        "-i", input_resolved,
                        "-f", "concat", "-safe", "0", "-i", str(concat_file),
                        "-i", str(wm_path),
                        "-filter_complex_script", str(fc_script),
                        "-map", "[v]", "-map", "0:a",
                        "-r", "30", "-c:v", "libx264", "-preset", "fast", "-crf", "21", "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-ar", "44100", "-ac", "2", "-b:a", "128k", "-shortest", "-movflags", "+faststart",
                        str(render_target),
                    ]
                else:
                    fc = (
                        f"color=c=#1D3519:s={out_w}x{out_h}:r=30:d={duration_sec:.3f}[bg];"
                        f"[0:a]showwaves=s={out_w}x{wave_h}:mode=cline:colors=#BDD630|#F4F2E6:rate=30[waves];"
                        f"[bg][waves]overlay=0:{wave_y}:shortest=1[base];"
                        f"[base][1:v]overlay=0:0:shortest=1[v]"
                    )
                    fc_script.write_text(fc, encoding="utf-8")
                    cmd = [
                        "ffmpeg", "-y",
                        "-ss", f"{start_sec:.3f}",
                        "-t", f"{duration_sec:.3f}",
                        "-i", input_resolved,
                        "-f", "concat", "-safe", "0", "-i", str(concat_file),
                        "-filter_complex_script", str(fc_script),
                        "-map", "[v]", "-map", "0:a",
                        "-r", "30", "-c:v", "libx264", "-preset", "fast", "-crf", "21", "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-ar", "44100", "-ac", "2", "-b:a", "128k", "-shortest", "-movflags", "+faststart",
                        str(render_target),
                    ]

        proc = subprocess.run(cmd, cwd=str(tmp), capture_output=True, text=True)
        if proc.returncode != 0:
            raise RuntimeError(f"FFmpeg render failed: {proc.stderr[-1000:]}")

        if use_outro:
            outro_mp4 = tmp / "outro_bumper.mp4"
            make_outro_mp4(tmp, out_w, out_h, fonts_local, outro_mp4)
            has_audio = False
            try:
                aprobe = subprocess.run(
                    [
                        "ffprobe",
                        "-v",
                        "error",
                        "-select_streams",
                        "a",
                        "-show_entries",
                        "stream=index",
                        "-of",
                        "csv=p=0",
                        str(render_target),
                    ],
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                has_audio = aprobe.returncode == 0 and bool((aprobe.stdout or "").strip())
            except Exception:
                has_audio = True

            if has_audio:
                concat_cmd = [
                    "ffmpeg", "-y",
                    "-i", str(render_target),
                    "-i", str(outro_mp4),
                    "-filter_complex", "[0:v]setsar=1,fps=30[v0];[1:v]setsar=1,fps=30[v1];[v0][0:a][v1][1:a]concat=n=2:v=1:a=1[v][a]",
                    "-map", "[v]", "-map", "[a]",
                    "-c:v", "libx264", "-preset", "fast", "-crf", "21", "-pix_fmt", "yuv420p",
                    "-c:a", "aac", "-ar", "44100", "-ac", "2", "-b:a", "128k", "-movflags", "+faststart",
                    str(out_path.resolve()),
                ]
            else:
                concat_cmd = [
                    "ffmpeg", "-y",
                    "-i", str(render_target),
                    "-i", str(outro_mp4),
                    "-filter_complex", "[0:v]setsar=1,fps=30[v0];[1:v]setsar=1,fps=30[v1];[v0][v1]concat=n=2:v=1:a=0[v]",
                    "-map", "[v]",
                    "-c:v", "libx264", "-preset", "fast", "-crf", "21", "-pix_fmt", "yuv420p",
                    "-movflags", "+faststart",
                    str(out_path.resolve()),
                ]
            cproc = subprocess.run(concat_cmd, cwd=str(tmp), capture_output=True, text=True)
            if cproc.returncode != 0:
                raise RuntimeError(f"FFmpeg outro concat failed: {cproc.stderr[-800:]}")


def render_thumbnail(args: argparse.Namespace) -> None:
    from PIL import Image, ImageDraw, ImageFont

    style = json.loads(Path(args.style_json).read_text(encoding="utf-8")) if args.style_json and Path(args.style_json).exists() else {}
    aspect = style.get("aspectRatio", "9:16")
    out_w, out_h = ASPECT_RES.get(aspect, (1080, 1920))

    start_sec = max(0.0, float(args.start_ms) / 1000.0)
    end_sec = max(start_sec + 1.0, float(args.end_ms) / 1000.0)
    dur_sec = end_sec - start_sec

    has_video, src_w, src_h = probe_has_video(args.input)
    facial_tracking = bool(style.get("facialTracking", True))

    track_points: list[dict] = []
    if facial_tracking and args.face_track_json and Path(args.face_track_json).exists():
        track_data = json.loads(Path(args.face_track_json).read_text(encoding="utf-8"))
        track_points = track_data.get("points", [])

    def _interp_track_point(t_val: float) -> tuple[float, float, float]:
        if not track_points:
            return 0.5, 0.40, 1.15 if facial_tracking else 1.0
        best = min(track_points, key=lambda p: abs(float(p.get("t", 0.0)) - t_val))
        return (
            float(best.get("centerX", 0.5)),
            float(best.get("centerY", 0.40)),
            float(best.get("zoom", 1.18)),
        )

    center_x, center_y, thumb_zoom = _interp_track_point(start_sec + dur_sec * 0.45)
    if not facial_tracking:
        center_x, center_y, thumb_zoom = 0.5, 0.45, 1.0
    fonts_dir = Path(args.fonts_dir) if args.fonts_dir else Path(os.getcwd()) / "data" / "fonts"

    base_img: Image.Image | None = None
    if has_video and src_w > 0 and src_h > 0:
        det_w = 480
        det_h = max(2, int(round(src_h * (det_w / float(max(1, src_w))))) // 2 * 2)
        yunet = _create_yunet(det_w, det_h)
        frontal, _ = _load_haar_cascades() if yunet is None else (None, None)

        cap = cv2.VideoCapture(args.input)
        best_score = -1.0
        best_frame = None
        best_frame_cx: float | None = None
        best_frame_cy: float | None = None
        best_frame_fh: float | None = None
        best_t = start_sec + dur_sec * 0.45

        if cap.isOpened():
            fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
            samples = 7
            for k in range(samples):
                t = start_sec + dur_sec * (0.14 + 0.72 * (k / max(1, samples - 1)))
                cap.set(cv2.CAP_PROP_POS_FRAMES, int(t * fps))
                ok, frame = cap.read()
                if not ok or frame is None:
                    continue
                small = cv2.resize(frame, (det_w, det_h))
                gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
                sharp = float(cv2.Laplacian(gray, cv2.CV_64F).var())
                face_bonus = 0.0
                frame_cx: float | None = None
                frame_cy: float | None = None
                frame_fh: float | None = None
                if yunet is not None:
                    try:
                        _, dets = yunet.detect(small)
                        if dets is not None and len(dets) > 0:
                            top_f = max(dets, key=lambda d: float(d[2]) * float(d[3]))
                            frame_cx = (float(top_f[0]) + float(top_f[2]) / 2.0) / float(det_w)
                            frame_cy = (float(top_f[1]) + float(top_f[3]) / 2.0) / float(det_h)
                            frame_fh = float(top_f[3]) / float(det_h)
                            face_bonus = 200.0
                    except Exception:
                        pass
                elif frontal is not None:
                    faces = frontal.detectMultiScale(gray, 1.15, 4)
                    if len(faces) > 0:
                        fx, fy, fw, fh = max(faces, key=lambda f: f[2] * f[3])
                        frame_cx = (float(fx) + float(fw) / 2.0) / float(det_w)
                        frame_cy = (float(fy) + float(fh) / 2.0) / float(det_h)
                        frame_fh = float(fh) / float(det_h)
                        face_bonus = 180.0
                score = sharp + face_bonus
                if score > best_score:
                    best_score = score
                    best_frame = frame
                    best_frame_cx = frame_cx
                    best_frame_cy = frame_cy
                    best_frame_fh = frame_fh
                    best_t = t
            cap.release()

        if best_frame is None:
            with tempfile.TemporaryDirectory(prefix="ambo_thumb_") as tmp_thumb:
                jpg_tmp = Path(tmp_thumb) / "frame.jpg"
                mid_sec = start_sec + dur_sec * 0.45
                proc = subprocess.run(
                    [
                        "ffmpeg", "-y",
                        "-ss", f"{mid_sec:.2f}",
                        "-i", str(Path(args.input).resolve()),
                        "-frames:v", "1", "-q:v", "2",
                        str(jpg_tmp),
                    ],
                    capture_output=True,
                )
                if proc.returncode == 0 and jpg_tmp.exists():
                    best_frame = cv2.imread(str(jpg_tmp))
                    best_t = mid_sec

        if best_frame is not None:
            if facial_tracking:
                tx, ty, tz = _interp_track_point(best_t)
                center_x = best_frame_cx if best_frame_cx is not None else tx
                center_y = best_frame_cy if best_frame_cy is not None else ty
                thumb_zoom = tz
                if best_frame_fh and best_frame_fh > 0.01:
                    max_z = 1.48 if src_h >= 960 else (1.30 if src_h >= 650 else 1.20)
                    thumb_zoom = max(thumb_zoom, min(max_z, 0.15 / max(0.04, best_frame_fh)))
            else:
                thumb_zoom = 1.0

            base_cw, base_ch, _, _ = compute_crop_box(src_w, src_h, out_w, out_h, center_x)
            crop_w = max(2, int(round(base_cw / max(1.0, thumb_zoom))) // 2 * 2)
            crop_h = max(2, int(round(base_ch / max(1.0, thumb_zoom))) // 2 * 2)
            crop_w = min(src_w, crop_w)
            crop_h = min(src_h, crop_h)
            crop_x = int(max(0, min(src_w - crop_w, round(center_x * src_w - crop_w / 2.0))))
            crop_y = int(max(0, min(src_h - crop_h, round(center_y * src_h - 0.30 * crop_h))))
            cropped = best_frame[crop_y : crop_y + crop_h, crop_x : crop_x + crop_w]
            resized = cv2.resize(cropped, (out_w, out_h), interpolation=cv2.INTER_LANCZOS4)
            rgb = cv2.cvtColor(resized, cv2.COLOR_BGR2RGB)
            base_img = Image.fromarray(rgb)

    if base_img is None:
        base_img = Image.new("RGB", (out_w, out_h), (29, 53, 25))

    canvas = base_img.convert("RGBA")

    # Apply smooth bottom vignette gradient covering bottom 50%
    grad = Image.new("RGBA", (out_w, out_h), (0, 0, 0, 0))
    grad_draw = ImageDraw.Draw(grad)
    start_grad_y = int(out_h * 0.48)
    span = max(1, out_h - start_grad_y)
    for y in range(start_grad_y, out_h):
        alpha = int(232 * ((y - start_grad_y) / float(span)) ** 1.35)
        grad_draw.line([(0, y), (out_w, y)], fill=(18, 20, 19, alpha))
    canvas = Image.alpha_composite(canvas, grad)
    draw = ImageDraw.Draw(canvas)

    # Top-right subtle brand wordmark
    logo_path = BRAND_DIR / "logo-primary-light.png"
    if logo_path.exists():
        logo = Image.open(logo_path).convert("RGBA")
        lw = max(160, int(out_w * 0.22))
        lh = max(1, int(round(logo.height * (lw / float(logo.width)))))
        logo = logo.resize((lw, lh), Image.Resampling.LANCZOS)
        canvas.paste(logo, (out_w - lw - int(out_w * 0.055), int(out_h * 0.045)), logo)

    # Load headline font (prefer Yankee-ExtraBold or user's chosen clip typography)
    typography = style.get("typography", "GardenYankee")
    candidates = ["Yankee-ExtraBold.otf", "Yankee-Bold.otf"] + FONT_FILE_MAP.get(typography, []) + ["Poppins.ttf"]
    font_size = max(54, int(out_w * 0.072))
    font = None
    for name in candidates:
        fp = fonts_dir / name
        if fp.exists():
            try:
                font = ImageFont.truetype(str(fp), font_size)
                break
            except Exception:
                pass
    if font is None:
        font = ImageFont.load_default()

    raw_title = (args.title or "Sunday Message").strip()
    margin_x = int(out_w * 0.075)
    max_text_w = out_w - margin_x * 2
    words_list = raw_title.split()
    lines: list[str] = []
    cur = ""
    for w in words_list:
        cand = f"{cur} {w}".strip()
        if cur and draw.textlength(cand, font=font) > max_text_w:
            lines.append(cur)
            cur = w
        else:
            cur = cand
    if cur:
        lines.append(cur)
    lines = lines[:4]

    line_h = int(font_size * 1.16)
    total_h = line_h * len(lines)
    bottom_pad = int(out_h * 0.085)
    text_top_y = out_h - bottom_pad - total_h

    # Vine accent bar above title
    draw.rounded_rectangle(
        [margin_x, text_top_y - 24, margin_x + 96, text_top_y - 16],
        radius=4,
        fill=(189, 214, 48, 255),
    )

    for idx_l, ln in enumerate(lines):
        draw.text(
            (margin_x, text_top_y + idx_l * line_h),
            ln,
            font=font,
            fill=(255, 255, 255, 255),
            stroke_width=3,
            stroke_fill=(18, 20, 19, 220),
        )

    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.convert("RGB").save(out_path, format="JPEG", quality=92)


def main() -> None:
    parser = argparse.ArgumentParser(description="Ambo AI face tracking, MP4 & cover thumbnail renderer")
    parser.add_argument("--mode", required=True, choices=["track", "render", "thumbnail"])
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--start-ms", type=int, default=0)
    parser.add_argument("--end-ms", type=int, default=30000)
    parser.add_argument("--words-json")
    parser.add_argument("--style-json")
    parser.add_argument("--face-track-json")
    parser.add_argument("--fonts-dir")
    parser.add_argument("--title")
    args = parser.parse_args()

    if args.mode == "track":
        track_faces(args.input, args.output)
    elif args.mode == "thumbnail":
        render_thumbnail(args)
    else:
        render_clip(args)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"error": str(exc)}), file=sys.stderr)
        sys.exit(1)
