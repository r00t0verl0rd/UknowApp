import { createEffect, createSignal, Show } from "solid-js";
import { configureNativeMedia, startViewerVideo } from "../services/inlineVideo.js";
import { attachRadialAudio } from "../services/radialAudio.js";
import { bindAudioTransport } from "../services/audioTransport.js";
import { AudioGlyphs, AudioTimeline } from "./AudioTransport.jsx";
import { setPreviewRatio } from "../services/previewRatio.js";
import { originalDownloadUrl, nativeDownloadTarget } from "../services/originalDownloadUrl.js";

// Keep one native media element for the entire viewing session.
// Orientation and native presentation-mode changes must not recreate it.
export default function MediaContent(options) {
  let player, frame, wave;
  let fitVideo = () => {};
  const [failed, setFailed] = createSignal(false);
  const [playing, setPlaying] = createSignal(false);
  createEffect(() => [], () => {
    // The viewer uses the exact same native video factory and lifecycle as
    // the chat thumbnail. Audio keeps its existing dedicated viewer layout.
    const stopVideo = !options.audio && frame ? startViewerVideo(frame, {
      src: options.src, fileName: options.fileName, poster: options.poster,
      play: Boolean(options.play), onError: () => setFailed(true),
    }) : null;
    const element = options.audio ? player : frame?.querySelector("video");
    if (!element) return;
    if (options.audio) configureNativeMedia(element, true, options.fileName);
    const visualizer = options.audio ? attachRadialAudio(element, wave) : null;
    const stopTransport = options.audio ? bindAudioTransport(element, wave?.closest(".chat-audio-viewer"), visualizer, { bindToggle:true }) : null;
    const measureVideo = () => {
      if (element.videoWidth && element.videoHeight) {
        setFailed(false);
        setPreviewRatio(element, element.videoWidth, element.videoHeight);
      }
      fitVideo();
    };
    const geometryEvents = ["loadedmetadata", "loadeddata", "resize", "playing", "seeked"];
    let observer, pending = 0;
    const scheduleFit = () => {
      if (!pending) pending = requestAnimationFrame(() => { pending = 0; fitVideo(); });
    };
    const events = ["webkitendfullscreen", "webkitpresentationmodechanged", "leavepictureinpicture"];
    if (!options.audio && frame) {
      // Size only the video, never the dialog or its ancestors. Explicit
      // dimensions avoid WebKit's replaced-element/container-unit sizing
      // and the size-containment compositing boundary around decoded frames.
      fitVideo = () => {
        if (document.fullscreenElement === element || document.webkitFullscreenElement === element ||
            element.webkitDisplayingFullscreen || element.webkitPresentationMode === "fullscreen" ||
            document.pictureInPictureElement === element || element.webkitPresentationMode === "picture-in-picture") return;
        const w = frame.clientWidth, h = frame.clientHeight;
        if (!w || !h) return;
        const ratio = element.videoWidth > 0 && element.videoHeight > 0
          ? element.videoWidth / element.videoHeight : options.ratio > 0 ? options.ratio : 16 / 9;
        const width = Math.min(w, h * ratio), height = width / ratio;
        const nextWidth = width.toFixed(3) + "px", nextHeight = height.toFixed(3) + "px";
        if (element.style.width !== nextWidth) element.style.width = nextWidth;
        if (element.style.height !== nextHeight) element.style.height = nextHeight;
      };
      if (typeof ResizeObserver === "function") {
        observer = new ResizeObserver(fitVideo);
        observer.observe(frame);
      }
      window.addEventListener("resize", scheduleFit);
      window.visualViewport?.addEventListener("resize", scheduleFit);
      document.addEventListener("fullscreenchange", scheduleFit);
      document.addEventListener("webkitfullscreenchange", scheduleFit);
      for (const name of events) element.addEventListener(name, scheduleFit);
      for (const name of geometryEvents) element.addEventListener(name, measureVideo);
      measureVideo();
      scheduleFit();
    }
    if (options.audio && options.play) {
      // Only an explicit play action starts playback. A rejected request leaves
      // the native play control available, without replacing the player.
      visualizer?.prime();
      const result = element?.play();
      if (result) void result.catch(() => {});
    }
    return () => {
      observer?.disconnect();
      if (pending) cancelAnimationFrame(pending);
      window.removeEventListener("resize", scheduleFit);
      window.visualViewport?.removeEventListener("resize", scheduleFit);
      document.removeEventListener("fullscreenchange", scheduleFit);
      document.removeEventListener("webkitfullscreenchange", scheduleFit);
      for (const name of events) element.removeEventListener(name, scheduleFit);
      for (const name of geometryEvents) element.removeEventListener(name, measureVideo);
      fitVideo = () => {};
      if (stopVideo) stopVideo();
      else {
        element.pause();
        stopTransport?.();
        visualizer?.dispose();
        element.removeAttribute("src");
        element.load();
      }
    };
  });
  return <div class={"chat-media-viewer-body" + (options.audio ? " chat-audio-viewer" : " chat-video-viewer") + (playing() ? " is-playing" : "")}>
    <Show when={options.audio} fallback={
      <div ref={frame} class="chat-video-frame" />
    }>
      <div class="chat-audio-viewer-orbit">
        <a ref={wave} class="chat-audio-viewer-wave chat-radial-audio chat-native-file-link" href={originalDownloadUrl(options.src)}
          download={options.fileName} target={nativeDownloadTarget()} rel="noopener" aria-label={"Оригинал: " + options.fileName}
          onClick={event => { if (event.detail !== 0) event.preventDefault(); }} />
        <button type="button" class="chat-audio-center" aria-label={"Воспроизвести аудио: " + options.fileName}><AudioGlyphs /></button>
      </div>
      <AudioTimeline />
      <audio ref={player} preload="auto" src={options.src} aria-label={options.fileName}
        onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
        onError={() => setFailed(true)} />
    </Show>
    <Show when={failed()}><small>Этот формат не воспроизводится в браузере. Скачайте оригинал.</small></Show>
  </div>;
}
