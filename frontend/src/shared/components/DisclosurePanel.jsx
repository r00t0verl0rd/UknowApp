export default function DisclosurePanel(props) {
  return (
    <div class="ui-disclosure-panel" data-open={props.open ? "true" : "false"} data-instant={props.instant ? "true" : undefined} inert={!props.open}>
      <div class="ui-disclosure-content">{props.children}</div>
    </div>
  );
}
