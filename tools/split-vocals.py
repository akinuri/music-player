"""Splits songs into vocals with Demucs, for the lyrics editor's vocals lane.

Drop songs on this file, or run: python split-vocals.py song.mp3 [more.mp3 ...]
Each song gets a "<song>.vocals.mp3" next to it.
Needs Demucs (pip install demucs), in this Python or the one DEMUCS_PYTHON names, e.g.
setx DEMUCS_PYTHON "C:\\path\\to\\venv\\Scripts\\python.exe"
"""
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

PYTHON = os.environ.get("DEMUCS_PYTHON") or sys.executable


def split(song: Path) -> bool:
    print(f"Splitting {song.name}", flush=True)
    with tempfile.TemporaryDirectory(prefix="split-vocals-") as work:
        result = subprocess.run([
            PYTHON, "-m", "demucs", "--two-stems=vocals", "--mp3", "--mp3-bitrate", "64",
            "-o", work, "--filename", "{stem}.{ext}", str(song),
        ])
        vocals = Path(work, "htdemucs", "vocals.mp3")
        if result.returncode != 0 or not vocals.exists():
            print(f"Couldn't split {song.name}")
            return False
        shutil.move(vocals, song.with_name(f"{song.stem}.vocals.mp3"))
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
    code = main()
    if code:
        input("Press Enter to close.")
    sys.exit(code)
