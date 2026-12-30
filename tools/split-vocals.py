"""Splits songs into vocals with Demucs, for the lyrics editor's vocals lane.

Drop songs on this file, or run: python split-vocals.py song.mp3 [more.mp3 ...]
Each song gets a "<song>.vocals.mp3" next to it.
Needs Demucs (pip install demucs), in this Python or the one DEMUCS_PYTHON names, e.g.
setx DEMUCS_PYTHON "C:\\path\\to\\venv\\Scripts\\python.exe"
"""
import os
import subprocess
import sys
import tempfile
import wave
from pathlib import Path

PYTHON = os.environ.get("DEMUCS_PYTHON") or sys.executable
# Small files are plenty for the lane: 64 kb/s at 24 kHz.
BIT_RATE = 64
OUT_RATE = 24000
# LAME starts its output this many samples (at OUT_RATE) late: its 576-sample encoder delay plus the decoder's 529.
# Its plain MP3 stream has no header that tells players to skip them, so they're cut from the input instead, or the
# lane is drawn 46 ms late.
ENCODER_DELAY = 576 + 529


def encode(wav_path: Path, mp3_path: Path) -> None:
    import lameenc

    with wave.open(str(wav_path)) as wav:
        rate, channels = wav.getframerate(), wav.getnchannels()
        wav.readframes(round(ENCODER_DELAY * rate / OUT_RATE))
        pcm = wav.readframes(wav.getnframes())
    encoder = lameenc.Encoder()
    encoder.set_bit_rate(BIT_RATE)
    encoder.set_in_sample_rate(rate)
    encoder.set_out_sample_rate(OUT_RATE)
    encoder.set_channels(channels)
    encoder.set_quality(2)
    encoder.silence()
    mp3_path.write_bytes(encoder.encode(pcm) + encoder.flush())


def split(song: Path) -> bool:
    print(f"Splitting {song.name}", flush=True)
    with tempfile.TemporaryDirectory(prefix="split-vocals-") as work:
        result = subprocess.run([
            sys.executable, "-m", "demucs", "--two-stems=vocals",
            "-o", work, "--filename", "{stem}.{ext}", str(song),
        ])
        vocals = Path(work, "htdemucs", "vocals.wav")
        if result.returncode != 0 or not vocals.exists():
            print(f"Couldn't split {song.name}")
            return False
        encode(vocals, song.with_name(f"{song.stem}.vocals.mp3"))
    return True


def main() -> int:
    songs = [Path(arg) for arg in sys.argv[1:]]
    if not songs:
        print("Drop songs on this file to split them.")
        return 1
    failed = [song for song in songs if not split(song)]
    if failed:
        print("Couldn't split: " + ", ".join(song.name for song in failed))
        return 1
    print("Done.")
    return 0


if __name__ == "__main__":
    if Path(PYTHON).resolve() != Path(sys.executable).resolve():
        # Dropped on, this runs in the default Python: carry on in the one with Demucs (which leaves the pause to this one).
        code = subprocess.run([PYTHON, __file__, *sys.argv[1:]], env={**os.environ, "SPLIT_VOCALS_INNER": "1"}).returncode
    else:
        code = main()
    if code and not os.environ.get("SPLIT_VOCALS_INNER"):
        input("Press Enter to close.")
    sys.exit(code)
