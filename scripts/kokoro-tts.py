# /// script
# requires-python = ">=3.10"
# dependencies = ["kokoro-onnx>=0.6"]
# ///
"""Kokoro as Henry's voice: text on stdin, a WAV on stdout.

The daemon's `voice.tts` runs one process per answer, so this has to be cheap to start. The
inline metadata above lets uv own the environment (`uv run scripts/kokoro-tts.py`): the first
run installs kokoro-onnx and onnxruntime into uv's cache, every run after that is a warm start.
On a CPU an answer costs about half a second of startup, a second and a half to load the model
and then roughly a quarter of the audio's length to render it.

The model files are not fetched here. Download `kokoro-v1.0.onnx` and `voices-v1.0.bin` from
https://github.com/thewh1teagle/kokoro-onnx/releases into --dir (default:
%LOCALAPPDATA%/Programs/kokoro on Windows, ~/.local/share/kokoro elsewhere). The int8 model is
not a shortcut: on a CPU it is ten times slower than the full one. With an NVIDIA card, use
kokoro-tts-cuda.py beside this instead.

config.json:  "tts": "uv run C:/path/to/henry/scripts/kokoro-tts.py --voice am_michael"

With --serve it loads once and answers until its stdin closes, which is what `voice.ttsServe`
runs while talk mode is on: the same line with --serve on the end.
"""
import argparse
import base64
import io
import json
import os
import sys
import wave
from pathlib import Path


def default_dir() -> Path:
    if sys.platform == "win32":
        return Path(os.environ["LOCALAPPDATA"]) / "Programs" / "kokoro"
    return Path.home() / ".local" / "share" / "kokoro"


def main(model_name: str = "kokoro-v1.0.onnx", open_session=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--voice", default="af_heart", help="af_heart, af_sarah, af_bella, am_michael, am_adam, bf_emma, bm_george, ...")
    ap.add_argument("--speed", type=float, default=1.0, help="multiplier around 1.0")
    ap.add_argument("--dir", type=Path, default=default_dir(), help="folder holding the model and voices files")
    ap.add_argument("--serve", action="store_true", help="stay loaded: a line of {\"text\": ...} in, a line of base64 WAV out (voice.ttsServe)")
    args = ap.parse_args()

    text = "" if args.serve else sys.stdin.read().strip()
    if not text and not args.serve:
        print("kokoro-tts: no text on stdin", file=sys.stderr)
        return 1
    model, voices = args.dir / model_name, args.dir / "voices-v1.0.bin"
    for f in (model, voices):
        if not f.exists():
            print(f"kokoro-tts: {f} is missing (see the header of {Path(sys.argv[0]).name})", file=sys.stderr)
            return 1

    # Imported after the checks so a missing model file is reported in a millisecond rather
    # than after onnxruntime has loaded.
    import numpy as np
    from kokoro_onnx import Kokoro

    if open_session is None:
        kokoro = Kokoro(str(model), str(voices))
    else:
        kokoro = Kokoro.from_session(open_session(str(model)), str(voices))

    def render(text: str) -> bytes:
        samples, rate = kokoro.create(text, voice=args.voice, speed=args.speed, lang="en-us")
        pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2").tobytes()
        # Built in memory: wave patches the header sizes by seeking, and a pipe cannot seek.
        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(rate)
            w.writeframes(pcm)
        return buf.getvalue()

    if not args.serve:
        sys.stdout.buffer.write(render(text))
        sys.stdout.buffer.flush()
        return 0

    # One answer per line, until the daemon closes stdin. Anything a library prints goes to
    # stderr from here on: a stray line on stdout would be taken for an answer.
    out = os.fdopen(os.dup(1), "w")
    os.dup2(2, 1)
    for line in sys.stdin:
        try:
            answer = base64.b64encode(render(json.loads(line)["text"].strip())).decode()
        except Exception as e:  # the daemon renders this one the slow way
            answer = "!" + str(e).replace("\n", " ")
        out.write(answer + "\n")
        out.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
