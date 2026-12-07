import { appleTouch } from "./originalDownloadUrl.js";

// Only one native media session plays at a time. At most one detached video
// may warm its metadata before a gesture; never preload an entire gallery.
let active = null;
let warm = null;

export function releaseWarmInlineVideo(src) {
  if (!warm || (src && warm.src !== src)) return;
  const entry = warm;
  warm = null;
  clearTimeout(entry.timer);
  document.removeEventListener("visibilitychange", entry.hidden);
  entry.element.removeAttribute("src");
  entry.element.load();
}

export function prepareInlineVideo(src, priority = true) {
  const network = globalThis.navigator?.connection;
  // WebKit on iOS should load its video in the live document, not a detached player.
  if (!src || active || document.hidden || appleTouch() || network?.saveData ||
      ["slow-2g", "2g"].includes(network?.effectiveType)) return;
  if (warm?.src === src || (warm && !priority)) return;
  releaseWarmInlineVideo();
  const element = document.createElement("video");
  element.playsInline = true;
  element.preload = "metadata";
  const entry = { src, element, timer: null,
    hidden: () => { if (document.hidden && warm?.element === element) releaseWarmInlineVideo(src); } };
  warm = entry;
  document.addEventListener("visibilitychange", entry.hidden);
  entry.timer = setTimeout(() => {
    if (warm === entry) releaseWarmInlineVideo(src);
  }, 15000);
  element.src = src;
}

const candidates = new WeakMap();
let warmObserver;
export function observeInlineVideo(element, src) {
  if (!element || typeof IntersectionObserver !== "function") return () => {};
  let timer;
  const update = entry => {
    clearTimeout(timer);
    if (entry.isIntersecting && entry.intersectionRatio >= .6) {
      timer = setTimeout(() => prepareInlineVideo(src, false), 300);
    } else releaseWarmInlineVideo(src);
  };
  warmObserver ??= new IntersectionObserver(entries => {
    for (const entry of entries) candidates.get(entry.target)?.(entry);
  }, { threshold: .6 });
  candidates.set(element, update);
  warmObserver.observe(element);
  return () => {
    clearTimeout(timer);
    if (candidates.get(element) !== update) return;
    candidates.delete(element);
    warmObserver.unobserve(element);
    releaseWarmInlineVideo(src);
  };
}

function takeWarmVideo(src) {
  if (warm?.src !== src) return null;
  const entry = warm;
  warm = null;
  clearTimeout(entry.timer);
  document.removeEventListener("visibilitychange", entry.hidden);
  return entry.element;
}

export function stopActiveInlineVideo(keepWarmSrc) {
  if (!keepWarmSrc || warm?.src !== keepWarmSrc) releaseWarmInlineVideo();
  active?.stop();
}

export function startInlineAudio(host, options) {
  return startInlineMedia(host, options, true);
}

export function startInlineVideo(host, options) {
  return startInlineMedia(host, options, false);
}

export function startViewerVideo(host, options) {
  return startInlineMedia(host, options, false, false);
}

// Native settings shared by inline playback and the fullscreen viewer.
export function configureNativeMedia(video, audio, fileName) {
  video.controls = true;
  video.preload = "auto";
  video.setAttribute("aria-label", fileName);
  if (!audio) {
    video.playsInline = true;
    video.setAttribute("playsinline", "");
    video.disablePictureInPicture = false;
    video.removeAttribute("disablepictureinpicture");
  }
}

// Audio and video share the same playback owner, cleanup and user gesture.
function startInlineMedia(host, { src, poster, fileName, onStop, onError, onPlaybackChange, play = true }, audio, inline = true) {
  // Promote the exact same native element: setting src again would discard
  // metadata and buffered bytes, forcing a second request.
  const prepared = audio ? null : takeWarmVideo(src);
  stopActiveInlineVideo();
  const video = prepared || (audio ? document.createElement("audio") : document.createElement("video"));
  video.className = audio ? "chat-inline-audio" : inline ? "chat-inline-video" : "chat-native-viewer-video";
  configureNativeMedia(video, audio, fileName);
  if (!audio) video.poster = poster || src + (src.includes("?") ? "&" : "?") + "preview=true";
  const notifyPlaying = () => onPlaybackChange?.(true);
  const notifyPaused = () => onPlaybackChange?.(false);
  const onSeeked = () => {
    if (!video.paused && !video.ended && video.readyState >= 3) notifyPlaying();
  };
  const pauseEvents = ["pause", "waiting", "seeking", "emptied"];
  const fail = () => { notifyPaused(); onError?.(); };
  const onHidden = () => {
    if (document.hidden) video.pause();
  };
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (active?.stop === stop) active = null;
    document.removeEventListener("visibilitychange", onHidden);
    video.removeEventListener("error", fail);
    video.removeEventListener("ended", stop);
    video.removeEventListener("keydown", onKeyDown);
    video.removeEventListener("playing", notifyPlaying);
    video.removeEventListener("seeked", onSeeked);
    for (const event of pauseEvents) video.removeEventListener(event, notifyPaused);
    notifyPaused();
    video.pause();
    video.removeAttribute("src");
    video.load();
    video.remove();
    onStop?.();
  };
  const onKeyDown = event => {
    // Let the browser exit its own fullscreen presentation first.
    if (event.key === "Escape" && !document.fullscreenElement && !document.webkitFullscreenElement &&
        !video.webkitDisplayingFullscreen && video.webkitPresentationMode !== "fullscreen" &&
        document.pictureInPictureElement !== video && video.webkitPresentationMode !== "picture-in-picture") {
      stop();
    }
  };
  active = { stop };
  video.addEventListener("error", fail);
  if (inline) {
    video.addEventListener("ended", stop);
    video.addEventListener("keydown", onKeyDown);
  }
  video.addEventListener("playing", notifyPlaying);
  video.addEventListener("seeked", onSeeked);
  for (const event of pauseEvents) video.addEventListener(event, notifyPaused);
  // Video background/presentation behavior belongs to the browser. A page
  // visibility change is not an instruction to pause PiP or native fullscreen.
  if (audio) document.addEventListener("visibilitychange", onHidden);
  host.appendChild(video);
  if (!prepared) video.src = src;
  // Call play in the original click/keyboard event, not a delayed effect:
  // WebKit requires this gesture for playback with sound.
  if (play) void video.play()?.catch(() => {
    // Rejected autoplay still leaves the browser's own controls available.
  });
  return stop;
}
