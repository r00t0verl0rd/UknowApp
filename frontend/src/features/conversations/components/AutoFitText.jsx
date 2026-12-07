// Names respect the browser's zoom. Narrow panels clip with an ellipsis
// rather than counter-scaling the text or distorting its proportions.
export default function AutoFitText(options) {
  return (
    <span class={"chat-name-fit" + (options.class ? " " + options.class : "")}
      title={options.text} aria-label={options.text}>
      <span class="chat-name-fit-content" style={{ "font-size": (options.baseSize ?? 14) + "px" }}>{options.children}</span>
    </span>
  );
}
