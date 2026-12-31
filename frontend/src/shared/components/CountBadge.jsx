import { dynamic } from "@solidjs/web";
import { Show } from "solid-js";

export default function CountBadge(props) {
  const count = () => Math.max(0, Number(props.value) || 0);
  const Badge = dynamic(() => (props.as === "b" ? "b" : "span"));

  return (
    <Show when={!props.hideWhenZero || count() > 0}>
      <Badge
        class={props.unread ? "ui-count-badge ui-count-badge--unread" : "ui-count-badge"}
        title={props.title}
        aria-label={props.label ? `${count()} ${props.label}` : undefined}
      >
        <span class="ui-count-value">{props.prefix}{count()}</span>
      </Badge>
    </Show>
  );
}
