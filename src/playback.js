import { getTrackFile } from "./filesystem.js";
import { isVbrMp3 } from "./mediainfo.js";

// A VBR MP3 is fed to the audio element through Media Source, which reads every frame and so jumps exactly; played
// directly, the browser jumps by the file's rough table of contents and can be up to a second off from the time it
// reports (so lyrics and the visualizer would run off). Anything Media Source won't take plays directly.
async function sourceFor(file) {
  if (typeof MediaSource === "undefined" || !MediaSource.isTypeSupported("audio/mpeg")) return { url: URL.createObjectURL(file) };
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!isVbrMp3(bytes)) return { url: URL.createObjectURL(file) };
  const source = new MediaSource();
  return { url: URL.createObjectURL(source), source, bytes };
}

export class Playback {
  constructor({ onChange, onEnded, onError }) {
    this.audio = new Audio();
    this.path = null;
    this.pendingPath = null;
    this.url = null;
    this.request = 0;
    this.onChange = onChange;
    for (const event of ["play", "pause", "timeupdate", "durationchange", "loadedmetadata"]) {
      this.audio.addEventListener(event, onChange);
    }
    this.audio.addEventListener("ended", onEnded);
    this.audio.addEventListener("error", () => {
      if (this.path && this.audio.error) onError(new Error("The audio file could not be decoded or played."));
    });
  }

  stop() {
    this.request++;
    this.audio.pause();
    this.audio.removeAttribute("src");
    this.audio.load();
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
    this.path = null;
    this.pendingPath = null;
    this.onChange();
  }

  // `path` identifies the track (what `this.path` reports); `filePath` locates it inside `directory` when they differ.
  // `file` plays a File directly (e.g. dropped music that isn't in any folder source).
  async play(directory, path, { startAt = 0, autoplay = true, filePath = path, file: given = null } = {}) {
    this.stop();
    const request = this.request;
    this.pendingPath = path;
    try {
      const file = given || await getTrackFile(directory, filePath);
      if (request !== this.request) return;
      const { url, source, bytes } = await sourceFor(file);
      if (request !== this.request) {
        URL.revokeObjectURL(url);
        return;
      }
      this.pendingPath = null;
      this.url = url;
      this.path = path;
      if (source) {
        source.addEventListener("sourceopen", () => {
          if (request !== this.request) return;
          try {
            const buffer = source.addSourceBuffer("audio/mpeg");
            buffer.addEventListener("updateend", () => {
              if (source.readyState === "open") source.endOfStream();
            }, { once: true });
            buffer.appendBuffer(bytes);
          } catch (error) {
            // Too big for Media Source's buffer, say: play the file directly after all.
            console.warn("Playing directly, without exact seeking:", error);
            URL.revokeObjectURL(this.url);
            this.url = URL.createObjectURL(file);
            this.audio.src = this.url;
            if (autoplay) this.audio.play().catch(() => {});
          }
        }, { once: true });
      }
      if (startAt > 0) {
        this.audio.addEventListener("loadedmetadata", () => {
          if (request === this.request && startAt < this.audio.duration) this.audio.currentTime = startAt;
        }, { once: true });
      }
      this.audio.src = this.url;
      this.onChange();
      if (autoplay) await this.audio.play();
    } catch (error) {
      if (request !== this.request) return;
      this.pendingPath = null;
      throw error;
    }
  }
}
