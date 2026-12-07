import { createEffect, createSignal, Show } from "solid-js";
import { IconPlay as Play } from "../../../shared/components/Icons.jsx";
import { setPreviewRatio } from "../services/previewRatio.js";
import { originalDownloadUrl, nativeDownloadTarget } from "../services/originalDownloadUrl.js";

// Keep one native media element for the entire viewing session.
// Orientation and native presentation-mode changes must not recreate it.
export default function MediaContent(options) {
  let player, frame;
  let fitVideo = () => {};
  const [failed, setFailed] = createSignal(false);
  const [playing, setPlaying] = createSignal(false);
  const [started, setStarted] = createSignal(false);
  // A 320px history poster is not a full-screen frame. Let the native video
  // decode its original at full resolution; never stretch the history JPEG.
  const startVideo = () => {
    if (!player) return;
    void player.play()?.catch(() => {});
  };
  const measureVideo = event => {
    const video = event.currentTarget;
    setPreviewRatio(video, video.videoWidth, video.videoHeight);
    fitVideo();
  };
  createEffect(() => [], () => {
    const element = player;
    if (!element) return;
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
            element.webkitDisplayingFullscreen || element.webkitPresentationMode === "fullscreen") return;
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
      document.addEventListener("fullscreenchange", scheduleFit);
      document.addEventListener("webkitfullscreenchange", scheduleFit);
      for (const name of events) element.addEventListener(name, scheduleFit);
      fitVideo();
      scheduleFit();
    }
    if (options.play) {
      // Only an explicit play action starts playback. A rejected request leaves
      // the native play control available, without replacing the player.
      const result = element?.play();
      if (result) void result.catch(() => {});
    }
    return () => {
      observer?.disconnect();
      if (pending) cancelAnimationFrame(pending);
      window.removeEventListener("resize", scheduleFit);
      document.removeEventListener("fullscreenchange", scheduleFit);
      document.removeEventListener("webkitfullscreenchange", scheduleFit);
      for (const name of events) element.removeEventListener(name, scheduleFit);
      fitVideo = () => {};
      element.pause();
      element.removeAttribute("src");
      element.load();
    };
  });
  return <div class={"chat-media-viewer-body" + (options.audio ? " chat-audio-viewer" : " chat-video-viewer") + (playing() ? " is-playing" : "")}>
    <Show when={options.audio} fallback={
      <div ref={frame} class="chat-video-frame">
        <video ref={player} controls playsInline preload="auto" src={options.src}
          onPlay={() => setStarted(true)} onPlaying={() => setStarted(true)}
          aria-label={options.fileName} onLoadedMetadata={event => {
            setFailed(false);
            measureVideo(event);
          }} onLoadedData={measureVideo} onResize={measureVideo} onError={() => setFailed(true)} />
        <Show when={!started() && !failed()}>
          <button type="button" class="chat-viewer-start-video" aria-label="Воспроизвести видео" onClick={startVideo}><Play size={26} /></button>
        </Show>
      </div>
    }>
      <a class="chat-audio-viewer-wave chat-native-file-link" href={originalDownloadUrl(options.src)}
        download={options.fileName} target={nativeDownloadTarget()} rel="noopener" aria-label={"Оригинал: " + options.fileName}
        onClick={event => { if (event.detail !== 0) event.preventDefault(); }}>
        {[12, 19, 31, 16, 43, 26, 54, 37, 21, 48, 65, 33, 17, 47, 28, 57, 34, 20, 42, 25, 50, 34, 15, 29, 19].map((height, index) =>
          <span style={{ height: height + "%", "--bar-index": index }} />)}
      </a>
      <audio ref={player} controls preload="auto" src={options.src} aria-label={options.fileName}
        onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
        onError={() => setFailed(true)} />
    </Show>
    <Show when={failed()}><small>Этот формат не воспроизводится в браузере. Скачайте оригинал.</small></Show>
  </div>;
}
