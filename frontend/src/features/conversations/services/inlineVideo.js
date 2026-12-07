// A single native inline player, mounted only by an explicit user gesture.
// Keep the original URL (Range requests, browser decoding and native controls).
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

// Audio and video share the same playback owner, cleanup and user gesture.
function startInlineMedia(host, { src, poster, fileName, onStop, onError, onPlaybackChange }, audio) {
  stopActiveInlineVideo();
  const video = audio ? document.createElement("audio") : document.createElement("video");
  video.className = audio ? "chat-inline-audio" : "chat-inline-video";
  video.controls = true;
  if (!audio) {
    video.playsInline = true;
    video.setAttribute("playsinline", "");
    if (poster) video.poster = poster;
  }
  video.preload = "auto";
  video.setAttribute("aria-label", fileName);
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
  video.addEventListener("ended", stop);
  video.addEventListener("keydown", onKeyDown);
  video.addEventListener("playing", notifyPlaying);
  video.addEventListener("seeked", onSeeked);
  for (const event of pauseEvents) video.addEventListener(event, notifyPaused);
  document.addEventListener("visibilitychange", onHidden);
  video.src = src;
  host.appendChild(video);
  // Call play in the original click/keyboard event, not a delayed effect:
  // WebKit requires this gesture for playback with sound.
  void video.play()?.catch(() => {
    // Rejected autoplay still leaves the browser's own controls available.
  });
  return stop;
}
