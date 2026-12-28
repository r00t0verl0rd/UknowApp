import { omit } from "solid-js";
import ToolbarSelect from "./ToolbarSelect.jsx";

// Same native picker and icon for chat filters and other compact sort controls.
export default function IconFilterSelect(options) {
  const props = omit(options, "title", "children");
  return (
    <label class="ui-chat-head-action ui-icon-select" title={options.title}>
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor"
        stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M4 7h16M7 12h10M10 17h4" />
      </svg>
      <ToolbarSelect {...props} class="ui-icon-select-field">{options.children}</ToolbarSelect>
    </label>
  );
}
