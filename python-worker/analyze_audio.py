import argparse
import csv
import json
import math
import os
import socket
import sys
import wave
from pathlib import Path
from typing import Any

import numpy as np

# Prefer IPv4 when HuggingFace DNS returns unreachable IPv6 addresses
_orig_getaddrinfo = socket.getaddrinfo


def _ipv4_first_getaddrinfo(*args, **kwargs):
    res = _orig_getaddrinfo(*args, **kwargs)
    v4 = [r for r in res if r[0] == socket.AF_INET]
    return v4 if v4 else res


socket.getaddrinfo = _ipv4_first_getaddrinfo

SAMPLE_RATE = 16000
YAMNET_FRAME_LEN = 15360  # 0.96s at 16kHz
YAMNET_HOP_LEN = 7680     # 0.48s at 16kHz
YAMNET_CHUNK_STEPS = 120  # 57.6s step -> 58.08s chunk (exact YAMNET hop alignment)

LAUGHTER_NAMES = {"Laughter", "Giggle", "Snicker", "Belly laugh", "Chuckle, chortle"}
APPLAUSE_NAMES = {"Applause"}
CHEERING_NAMES = {"Cheering", "Crowd", "Whoop"}
MUSIC_NAMES = {
    "Music",
    "Singing",
    "Choir",
    "Chant",
    "Musical instrument",
    "Gospel music",
    "Christian music",
}
SPEECH_NAMES = {"Speech", "Narration, monologue"}

WAVEFORM_BUCKETS = 220


def emit(payload: dict[str, Any]) -> None:
    print(json.dumps(payload), flush=True)


def load_yamnet_session():
    try:
        import onnxruntime as ort
        from huggingface_hub import hf_hub_download
    except Exception:
        return None, {}

    cache_dir = os.environ.get("AMBO_MODELS_DIR", "").strip() or None
    repos = ["audiomagic/yamnet-onnx", "mydubber-org/yamnet-onnx"]

    for local_only in (True, False):
        for repo_id in repos:
            try:
                model_path = hf_hub_download(
                    repo_id=repo_id,
                    filename="yamnet.onnx",
                    cache_dir=cache_dir,
                    etag_timeout=10,
                    local_files_only=local_only,
                )
                csv_path = hf_hub_download(
                    repo_id=repo_id,
                    filename="yamnet_class_map.csv",
                    cache_dir=cache_dir,
                    etag_timeout=10,
                    local_files_only=local_only,
                )

                idx_map: dict[str, list[int]] = {
                    "laughter": [],
                    "applause": [],
                    "cheering": [],
                    "music": [],
                    "speech": [],
                }
                with open(csv_path, "r", encoding="utf-8", newline="") as f:
                    reader = csv.reader(f)
                    next(reader, None)
                    for row in reader:
                        if len(row) < 3:
                            continue
                        cid = int(row[0])
                        name = row[2].strip()
                        if name in LAUGHTER_NAMES:
                            idx_map["laughter"].append(cid)
                        if name in APPLAUSE_NAMES:
                            idx_map["applause"].append(cid)
                        if name in CHEERING_NAMES:
                            idx_map["cheering"].append(cid)
                        if name in MUSIC_NAMES:
                            idx_map["music"].append(cid)
                        if name in SPEECH_NAMES:
                            idx_map["speech"].append(cid)

                opts = ort.SessionOptions()
                opts.inter_op_num_threads = 2
                opts.intra_op_num_threads = 4
                session = ort.InferenceSession(
                    model_path, sess_options=opts, providers=["CPUExecutionProvider"]
                )
                return session, idx_map
            except Exception:
                continue
    return None, {}


def run_yamnet_chunk(session, samples: np.ndarray) -> np.ndarray:
    inp = session.get_inputs()[0]
    shape = inp.shape or []
    arr = samples.astype(np.float32, copy=False)
    if len(arr) < YAMNET_FRAME_LEN:
        arr = np.pad(arr, (0, YAMNET_FRAME_LEN - len(arr)))
    if len(shape) == 2:
        arr = arr.reshape(1, -1)
    outputs = session.run(None, {inp.name: arr})
    scores = np.asarray(outputs[0], dtype=np.float32)
    if scores.ndim == 3:
        scores = scores[0]
    if scores.size > 0 and (float(scores.min()) < -0.05 or float(scores.max()) > 1.05):
        scores = 1.0 / (1.0 + np.exp(-np.clip(scores, -30.0, 30.0)))
    return scores


def compute_second_dsp_features(sec_samples: np.ndarray) -> tuple[float, float, float, float]:
    """Return (rms, zcr, spectral_flatness, mod_4_6_hz) for a 1s 16kHz mono float array."""
    n = len(sec_samples)
    if n < 512:
        rms = float(np.sqrt(np.mean(sec_samples ** 2))) if n > 0 else 0.0
        return rms, 0.0, 0.0, 0.0

    rms = float(np.sqrt(np.mean(sec_samples ** 2)))
    zcr = float(np.mean((sec_samples[:-1] * sec_samples[1:]) < 0.0))

    # Spectral flatness via 512-sample Hann-windowed FFT frames
    frame_len = 512
    num_frames = n // frame_len
    flatness = 0.0
    if num_frames > 0:
        frames = sec_samples[: num_frames * frame_len].reshape(num_frames, frame_len)
        win = np.hanning(frame_len).astype(np.float32)
        mag = np.abs(np.fft.rfft(frames * win, axis=1))[:, 1:] + 1e-10
        log_mean = np.mean(np.log(mag), axis=1)
        geom = np.exp(log_mean)
        arith = np.mean(mag, axis=1)
        flatness = float(np.median(geom / np.maximum(arith, 1e-10)))

    # 4-6 Hz modulation energy in 300-3000 Hz speech/laughter band over 20ms (320-sample) envelope frames
    mod_ratio = 0.0
    env_hop = 320  # 50 Hz envelope sample rate -> 1 Hz/bin over 50 frames (1 second)
    n_env = n // env_hop
    if n_env >= 25:
        # Bandpass 300-3000 Hz cleanly in frequency domain on this 1s slice
        spec = np.fft.rfft(sec_samples)
        freqs = np.fft.rfftfreq(n, d=1.0 / SAMPLE_RATE)
        band_mask = (freqs >= 300.0) & (freqs <= 3000.0)
        band_audio = np.fft.irfft(spec * band_mask, n=n)
        env = np.sqrt(
            np.mean(band_audio[: n_env * env_hop].reshape(n_env, env_hop) ** 2, axis=1) + 1e-12
        )
        env_mean = float(np.mean(env))
        env_cv = float(np.std(env)) / max(1e-6, env_mean)
        if env_cv >= 0.15:
            env = env - env_mean
            env_power = np.abs(np.fft.rfft(env)) ** 2
            env_freqs = np.fft.rfftfreq(n_env, d=1.0 / 50.0)
            target_mask = (env_freqs >= 3.8) & (env_freqs <= 6.5)
            band_mask_mod = (env_freqs >= 1.0) & (env_freqs <= 16.0)
            denom = float(np.sum(env_power[band_mask_mod]))
            if denom > 1e-12:
                raw_mod = float(np.sum(env_power[target_mask]) / denom)
                mod_ratio = raw_mod * min(1.0, env_cv / 0.35)

    return rms, zcr, flatness, mod_ratio


def merge_frame_events(
    frames: list[tuple[float, float, float]],
    event_type: str,
    threshold: float,
    source: str,
    max_gap_sec: float = 1.2,
    min_dur_sec: float = 0.48,
) -> list[dict[str, Any]]:
    """Merge contiguous/nearby (start, end, conf) tuples into distinct events."""
    hits = [f for f in frames if f[2] >= threshold]
    if not hits:
        return []

    merged: list[dict[str, Any]] = []
    cur_start, cur_end, cur_peak_conf = hits[0]
    cur_peak_t = (cur_start + cur_end) / 2.0

    for st, en, conf in hits[1:]:
        if st - cur_end <= max_gap_sec:
            cur_end = max(cur_end, en)
            if conf > cur_peak_conf:
                cur_peak_conf = conf
                cur_peak_t = (st + en) / 2.0
        else:
            if cur_end - cur_start >= min_dur_sec:
                merged.append({
                    "type": event_type,
                    "startSec": round(cur_start, 2),
                    "endSec": round(cur_end, 2),
                    "peakSec": round(cur_peak_t, 2),
                    "confidence": round(min(1.0, cur_peak_conf), 3),
                    "source": source,
                })
            cur_start, cur_end, cur_peak_conf = st, en, conf
            cur_peak_t = (st + en) / 2.0

    if cur_end - cur_start >= min_dur_sec:
        merged.append({
            "type": event_type,
            "startSec": round(cur_start, 2),
            "endSec": round(cur_end, 2),
            "peakSec": round(cur_peak_t, 2),
            "confidence": round(min(1.0, cur_peak_conf), 3),
            "source": source,
        })

    return merged


def load_transcript_words(transcript_path: str | None) -> list[dict[str, Any]]:
    if not transcript_path or not Path(transcript_path).exists():
        return []
    try:
        data = json.loads(Path(transcript_path).read_text(encoding="utf-8"))
        words: list[dict[str, Any]] = []
        for seg in data.get("segments", []):
            seg_words = seg.get("words") or []
            if seg_words:
                words.extend(seg_words)
            elif seg.get("text"):
                words.append({
                    "word": seg["text"],
                    "start": seg.get("start", 0.0),
                    "end": seg.get("end", 0.0),
                })
        words.sort(key=lambda w: float(w.get("start", 0.0)))
        return words
    except Exception:
        return []


def compute_speech_coverage_by_sec(words: list[dict[str, Any]], total_secs: int) -> list[float]:
    cov = [0.0] * max(1, total_secs)
    for w in words:
        s = max(0.0, float(w.get("start", 0.0)))
        e = max(s, float(w.get("end", s)))
        i0 = int(math.floor(s))
        i1 = min(len(cov) - 1, int(math.floor(e)))
        for idx in range(i0, i1 + 1):
            ov = max(0.0, min(e, idx + 1.0) - max(s, float(idx)))
            cov[idx] = min(1.0, cov[idx] + ov)
    return cov


def detect_dramatic_pauses(
    words: list[dict[str, Any]],
    energy_by_sec: list[dict[str, float]],
) -> list[dict[str, float]]:
    pauses: list[dict[str, float]] = []
    if len(words) < 2:
        return pauses

    for i in range(len(words) - 1):
        prev_w = words[i]
        next_w = words[i + 1]
        prev_end = float(prev_w.get("end", 0.0))
        next_start = float(next_w.get("start", prev_end))
        gap = next_start - prev_end
        if 0.75 <= gap <= 3.5:
            prev_text = str(prev_w.get("word", "")).strip()
            ends_sentence = prev_text.endswith((".", "!", "?"))
            sec_lo = max(0, int(math.floor(prev_end)) - 2)
            sec_hi = min(len(energy_by_sec), int(math.floor(prev_end)) + 1)
            local_peak_z = max(
                (energy_by_sec[s]["energyZ"] for s in range(sec_lo, sec_hi)),
                default=0.0,
            )
            if ends_sentence or local_peak_z >= 0.8:
                pauses.append({
                    "startSec": round(prev_end, 2),
                    "endSec": round(next_start, 2),
                    "durationSec": round(gap, 2),
                })
    return pauses[:120]


def downsample_energy_profile(
    energy_by_sec: list[dict[str, float]], max_points: int = 1200
) -> list[dict[str, float]]:
    n = len(energy_by_sec)
    if n <= max_points:
        return energy_by_sec
    step = math.ceil(n / max_points)
    out: list[dict[str, float]] = []
    for i in range(0, n, step):
        bucket = energy_by_sec[i : i + step]
        out.append({
            "t": round(float(np.mean([p["t"] for p in bucket])), 1),
            "rms": round(float(max(p["rms"] for p in bucket)), 4),
            "energyZ": round(float(max(p["energyZ"] for p in bucket)), 2),
        })
    return out


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Analyze 16kHz mono sermon audio for laughter, applause, music, pauses, energy, and waveform"
    )
    parser.add_argument("--wav", required=True, help="Input 16kHz mono PCM WAV file")
    parser.add_argument("--transcript-json", default="", help="Optional faster-whisper transcript JSON")
    parser.add_argument("--output", required=True, help="Output audio_signals.json path")
    parser.add_argument("--waveform-out", default="", help="Optional output waveform.json path")
    parser.add_argument("--disable-yamnet", action="store_true", help="Force pure DSP offline fallback")
    args = parser.parse_args()

    emit({"type": "progress", "percent": 5, "message": "Analyzing audio energy & reactions..."})

    wav_path = Path(args.wav)
    if not wav_path.exists():
        raise FileNotFoundError(f"WAV file not found: {wav_path}")

    with wave.open(str(wav_path), "rb") as wf:
        n_channels = wf.getnchannels()
        sr = wf.getframerate()
        sampwidth = wf.getsampwidth()
        total_frames = wf.getnframes()

    if n_channels != 1 or sr != SAMPLE_RATE or sampwidth != 2:
        raise RuntimeError(
            f"Expected 16kHz 16-bit mono WAV, got {sr}Hz, {n_channels}ch, {sampwidth*8}-bit"
        )

    duration_sec = total_frames / float(SAMPLE_RATE)
    total_secs = max(1, int(math.ceil(duration_sec)))

    session, idx_map = (None, {}) if args.disable_yamnet else load_yamnet_session()
    detector_mode = "yamnet+dsp" if session is not None else "dsp_fallback"
    if session is not None:
        emit({"type": "progress", "percent": 15, "message": "Running neural audience reaction detection..."})
    else:
        emit({"type": "progress", "percent": 15, "message": "Running offline acoustic reaction analysis..."})

    # Pre-allocate waveform bucket accumulators (sum of squares + count)
    wf_sum_sq = np.zeros(WAVEFORM_BUCKETS, dtype=np.float64)
    wf_counts = np.zeros(WAVEFORM_BUCKETS, dtype=np.int64)

    sec_features: list[dict[str, float]] = []
    yamnet_frames: dict[str, list[tuple[float, float, float]]] = {
        "laughter": [],
        "applause": [],
        "cheering": [],
        "music_only": [],
    }

    # Pass 1: Stream WAV in 60s blocks for DSP features + waveform buckets
    samples_per_block = SAMPLE_RATE * 60
    sample_cursor = 0
    last_pct = 15

    with wave.open(str(wav_path), "rb") as wf:
        while sample_cursor < total_frames:
            to_read = min(samples_per_block, total_frames - sample_cursor)
            raw = wf.readframes(to_read)
            if not raw:
                break
            block = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
            n_blk = len(block)

            # Update 220-bucket waveform RMS accumulators
            idx_arr = np.floor(
                ((np.arange(n_blk, dtype=np.float64) + sample_cursor) / max(1, total_frames))
                * WAVEFORM_BUCKETS
            ).astype(np.int64)
            idx_arr = np.clip(idx_arr, 0, WAVEFORM_BUCKETS - 1)
            np.add.at(wf_sum_sq, idx_arr, block.astype(np.float64) ** 2)
            np.add.at(wf_counts, idx_arr, 1)

            # Compute 1-second DSP features
            for offset in range(0, n_blk, SAMPLE_RATE):
                sec_slice = block[offset : offset + SAMPLE_RATE]
                if len(sec_slice) < 160:
                    continue
                t_sec = (sample_cursor + offset) / float(SAMPLE_RATE)
                rms, zcr, flatness, mod_ratio = compute_second_dsp_features(sec_slice)
                sec_features.append({
                    "t": round(t_sec + 0.5, 2),
                    "startSec": round(t_sec, 2),
                    "rms": rms,
                    "zcr": zcr,
                    "flatness": flatness,
                    "mod4to6": mod_ratio,
                })

            sample_cursor += n_blk
            pct = 15 + int((sample_cursor / max(1, total_frames)) * (30 if session is None else 25))
            if pct >= last_pct + 8:
                last_pct = pct
                emit({"type": "progress", "percent": pct, "message": "Scanning audio energy & texture..."})

    # Write waveform.json if requested
    if args.waveform_out:
        rms_buckets = np.sqrt(wf_sum_sq / np.maximum(1, wf_counts))
        max_rms = float(np.max(rms_buckets)) if rms_buckets.size > 0 else 1.0
        if max_rms <= 1e-6:
            max_rms = 1.0
        peaks = [round(max(0.08, min(1.0, float(v / max_rms))), 3) for v in rms_buckets]
        wf_out_path = Path(args.waveform_out)
        wf_out_path.parent.mkdir(parents=True, exist_ok=True)
        wf_out_path.write_text(
            json.dumps({"peaks": peaks, "durationSec": round(duration_sec)}),
            encoding="utf-8",
        )

    # Normalize per-second RMS to robust energyZ using median & MAD over non-silent frames
    rms_vals = np.array([f["rms"] for f in sec_features], dtype=np.float64)
    active = rms_vals[rms_vals > 0.002] if rms_vals.size > 0 else rms_vals
    if active.size == 0:
        active = rms_vals
    med_rms = float(np.median(active)) if active.size > 0 else 0.0
    mad_rms = float(np.median(np.abs(active - med_rms))) if active.size > 0 else 0.01
    scale = max(1e-4, mad_rms * 1.4826)

    energy_by_sec: list[dict[str, float]] = []
    for f in sec_features:
        ez = (f["rms"] - med_rms) / scale
        energy_by_sec.append({
            "t": f["t"],
            "rms": round(f["rms"], 5),
            "energyZ": round(float(max(-3.0, min(6.0, ez))), 2),
        })

    # Pass 2: YAMNet neural inference in aligned 58.08s chunks with 0.48s step
    if session is not None and total_frames > 0:
        step_samples = YAMNET_CHUNK_STEPS * YAMNET_HOP_LEN
        read_samples = step_samples + YAMNET_HOP_LEN
        cursor = 0
        with wave.open(str(wav_path), "rb") as wf:
            while cursor < total_frames:
                wf.setpos(cursor)
                to_read = min(read_samples, total_frames - cursor)
                raw = wf.readframes(to_read)
                if not raw:
                    break
                chunk = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
                scores = run_yamnet_chunk(session, chunk)

                # Keep only frames belonging to this chunk step so overlap frames aren't duplicated
                max_frames_for_step = (
                    len(scores)
                    if cursor + read_samples >= total_frames
                    else min(len(scores), YAMNET_CHUNK_STEPS)
                )
                for f_idx in range(max_frames_for_step):
                    st = (cursor + f_idx * YAMNET_HOP_LEN) / float(SAMPLE_RATE)
                    if st >= duration_sec:
                        break
                    en = min(duration_sec, st + (YAMNET_FRAME_LEN / float(SAMPLE_RATE)))
                    row = scores[f_idx]
                    l_score = float(np.max(row[idx_map["laughter"]])) if idx_map["laughter"] else 0.0
                    a_score = float(np.max(row[idx_map["applause"]])) if idx_map["applause"] else 0.0
                    c_score = float(np.max(row[idx_map["cheering"]])) if idx_map["cheering"] else 0.0
                    m_score = float(np.max(row[idx_map["music"]])) if idx_map["music"] else 0.0
                    s_score = float(np.max(row[idx_map["speech"]])) if idx_map["speech"] else 0.0

                    yamnet_frames["laughter"].append((st, en, l_score))
                    yamnet_frames["applause"].append((st, en, a_score))
                    yamnet_frames["cheering"].append((st, en, c_score))
                    music_only_conf = m_score if (m_score >= 0.45 and s_score < 0.30) else 0.0
                    yamnet_frames["music_only"].append((st, en, music_only_conf))

                cursor += step_samples
                pct = 40 + int((min(cursor, total_frames) / max(1, total_frames)) * 52)
                if pct >= last_pct + 8:
                    last_pct = pct
                    emit({"type": "progress", "percent": pct, "message": f"Detecting reactions ({pct}%)..."})

    words = load_transcript_words(args.transcript_json or None)
    dramatic_pauses = detect_dramatic_pauses(words, energy_by_sec)

    events: list[dict[str, Any]] = []
    music_segments: list[dict[str, float]] = []

    if session is not None:
        events.extend(merge_frame_events(yamnet_frames["laughter"], "laughter", 0.20, "yamnet"))
        events.extend(merge_frame_events(yamnet_frames["applause"], "applause", 0.24, "yamnet"))
        events.extend(merge_frame_events(yamnet_frames["cheering"], "cheering", 0.24, "yamnet"))
        raw_music = merge_frame_events(
            yamnet_frames["music_only"], "music", 0.45, "yamnet", max_gap_sec=2.0, min_dur_sec=4.0
        )
        music_segments = [{"startSec": m["startSec"], "endSec": m["endSec"]} for m in raw_music]
    else:
        # Pure DSP fallback: identify non-speech bursts with applause (flatness + ZCR) or laughter (4-6 Hz modulation)
        speech_cov = compute_speech_coverage_by_sec(words, total_secs) if words else [0.0] * len(sec_features)
        applause_frames: list[tuple[float, float, float]] = []
        laughter_frames: list[tuple[float, float, float]] = []

        for idx, f in enumerate(sec_features):
            ez = energy_by_sec[idx]["energyZ"]
            non_speech = (speech_cov[idx] < 0.35) if idx < len(speech_cov) else True
            active_energy = f["rms"] > max(0.005, med_rms * 0.25) and ez > -1.35
            st = f["startSec"]
            en = st + 1.0
            if non_speech and active_energy:
                if f["flatness"] >= 0.22 and f["zcr"] >= 0.12:
                    conf = min(0.95, 0.45 + (f["flatness"] - 0.22) * 1.4 + (f["zcr"] - 0.12) * 1.2)
                    applause_frames.append((st, en, round(conf, 3)))
                elif f["mod4to6"] >= 0.16 and 0.03 <= f["zcr"] <= 0.20:
                    conf = min(0.92, 0.40 + (f["mod4to6"] - 0.16) * 1.6)
                    laughter_frames.append((st, en, round(conf, 3)))

        events.extend(merge_frame_events(laughter_frames, "laughter", 0.40, "dsp", max_gap_sec=1.1, min_dur_sec=0.9))
        events.extend(merge_frame_events(applause_frames, "applause", 0.45, "dsp", max_gap_sec=1.5, min_dur_sec=1.0))

    events.sort(key=lambda e: e["startSec"])

    payload = {
        "detectorMode": detector_mode,
        "durationSec": round(duration_sec, 2),
        "events": events,
        "musicSegments": music_segments,
        "dramaticPauses": dramatic_pauses,
        "energyProfile": downsample_energy_profile(energy_by_sec, 1200),
    }

    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    emit({"type": "progress", "percent": 100, "message": "Audio reaction analysis complete"})


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"type": "error", "message": str(exc)}), file=sys.stderr, flush=True)
        sys.exit(1)
