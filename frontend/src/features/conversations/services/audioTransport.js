export function formatAudioTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "--:--";
  const n = Math.floor(seconds);
  const two = v => String(v).padStart(2,"0");
  return n >= 3600 ? Math.floor(n/3600)+":"+two(Math.floor(n/60)%60)+":"+two(n%60)
    : two(Math.floor(n/60))+":"+two(n%60);
}
export function toggleAudio(media) {
  if (!media) return;
  if (media.paused || media.ended) {
    if (media.ended) media.currentTime = 0;
    void media.play()?.catch(()=>{});
  } else media.pause();
}
export function bindAudioTransport(media, root, visualizer, { bindToggle = false, onEscape } = {}) {
  const button = root?.querySelector(".chat-audio-center");
  const timeline = root?.querySelector(".chat-audio-timeline");
  const range = timeline?.querySelector("input");
  if (!button || !range) return () => {};
  const current = timeline.querySelector("[data-audio-current]");
  const total = timeline.querySelector("[data-audio-duration]");
  const name = media.getAttribute("aria-label") || "";
  const sync = () => {
    const duration = Number.isFinite(media.duration) && media.duration>0 ? media.duration : 0;
    const time = Math.max(0,Math.min(duration,media.currentTime||0));
    const progress = duration ? time/duration : 0;
    const playing = !media.paused && !media.ended;
    button.toggleAttribute("data-playing",playing);
    button.setAttribute("aria-label",(playing?"Приостановить аудио: ":"Воспроизвести аудио: ")+name);
    range.disabled = !duration;
    range.value = String(progress*1000);
    range.style.setProperty("--audio-progress", (progress*100)+"%");
    range.setAttribute("aria-valuetext",formatAudioTime(time)+" / "+formatAudioTime(media.duration));
    current.textContent = formatAudioTime(time);
    total.textContent = formatAudioTime(media.duration);
  };
  const seek = () => {
    if (Number.isFinite(media.duration) && media.duration>0) media.currentTime = Number(range.value)/1000*media.duration;
    sync();
  };
  const prime = () => visualizer?.prime();
  const click = event => { event.preventDefault(); prime(); toggleAudio(media); };
  const key = event => {
    if (event.key==="Escape" && onEscape) { event.stopPropagation(); onEscape(); }
    else if (event.key==="Enter" || event.key===" ") prime();
  };
  const events = ["loadedmetadata","durationchange","timeupdate","play","pause","ended","seeked","emptied","error"];
  for (const event of events) media.addEventListener(event,sync);
  range.addEventListener("input",seek);
  button.addEventListener("pointerdown",prime);
  button.addEventListener("keydown",key);
  range.addEventListener("keydown",key);
  if (bindToggle) button.addEventListener("click",click);
  // Keep the native audio engine and its buffering; the visible UI is custom.
  media.controls = false;
  sync();
  return () => {
    for (const event of events) media.removeEventListener(event,sync);
    range.removeEventListener("input",seek);
    button.removeEventListener("pointerdown",prime);
    button.removeEventListener("keydown",key);
    range.removeEventListener("keydown",key);
    if (bindToggle) button.removeEventListener("click",click);
    button.removeAttribute("data-playing");
    button.setAttribute("aria-label","Воспроизвести аудио: "+name);
    range.disabled = true; range.value = "0";
    range.style.setProperty("--audio-progress","0%");
    current.textContent = "00:00"; total.textContent = "--:--";
  };
}
