// A single native inline player, mounted only by an explicit user gesture.
// Keep the original URL (Range requests, browser decoding and native controls).
let active = null;

export function stopActiveInlineVideo() {
  active?.stop();
}

export function startInlineVideo(host, { src, poster, fileName, onStop, onError }) {
  stopActiveInlineVideo();
  const video = document.createElement("video");
  video.className = "chat-inline-video";
  video.controls = true;
  video.playsInline = true;
  video.setAttribute("playsinline", "");
  video.preload = "auto";
  video.setAttribute("aria-label", fileName);
  if (poster) video.poster = poster;
  const fail = () => onError?.();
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
