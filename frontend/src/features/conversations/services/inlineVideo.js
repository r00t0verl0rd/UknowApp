// Only one native media session at a time. Never load the original until
// the user explicitly opens it; let the browser buffer and replay it.
let active = null;

export function stopActiveInlineVideo() {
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
  stopActiveInlineVideo();
  const video = audio ? document.createElement("audio") : document.createElement("video");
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
  // Keep the ended video and its buffered ranges for native Replay.
  // Inline audio retains the existing return-to-waveform behavior.
  if (inline && audio) video.addEventListener("ended", stop);
  if (inline) video.addEventListener("keydown", onKeyDown);
  video.addEventListener("playing", notifyPlaying);
  video.addEventListener("seeked", onSeeked);
  for (const event of pauseEvents) video.addEventListener(event, notifyPaused);
  // Video background/presentation behavior belongs to the browser. A page
  // visibility change is not an instruction to pause PiP or native fullscreen.
  if (audio) document.addEventListener("visibilitychange", onHidden);
  host.appendChild(video);
  video.src = src;
  // Call play in the original click/keyboard event, not a delayed effect:
  // WebKit requires this gesture for playback with sound.
  if (play) void video.play()?.catch(() => {
    // Rejected autoplay still leaves the browser's own controls available.
  });
  return stop;
}
