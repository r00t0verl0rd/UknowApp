// Stable shared controls for both inline and full-screen audio.
export function AudioGlyphs() {
  return <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path class="chat-audio-icon-play" d="M8 5L19 12L8 19Z" fill="currentColor" />
    <path class="chat-audio-icon-pause" d="M7 5H10V19H7ZM14 5H17V19H14Z" fill="currentColor" />
  </svg>;
}
export function AudioTimeline() {
  return <div class="chat-audio-timeline">
    <input type="range" min="0" max="1000" step="1" value="0" disabled aria-label="Перемотка аудио" />
    <div class="chat-audio-times"><span data-audio-current="">00:00</span><span data-audio-duration="">--:--</span></div>
  </div>;
}
