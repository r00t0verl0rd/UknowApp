import { omit, Show } from "solid-js";
import CountBadge from "./CountBadge.jsx";
export default function ToolbarSelect(options) {
  const props = omit(options, "class", "selectClassName", "children", "count");
  return (
    <span class={["ui-toolbar-select", options.class]}>
      <select
        {...props}
        class={["ui-toolbar-control", "ui-toolbar-select-native", options.selectClassName]}
      >
        {options.children}
      </select>
      <Show when={options.count != null}><CountBadge value={options.count} label="выбрано" /></Show>
    </span>
  );
}
