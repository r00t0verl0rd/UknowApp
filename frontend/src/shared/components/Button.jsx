import { omit } from "solid-js";
const VARIANT_CLASSES = Object.freeze({
  primary: "primary",
  action: "ui-action-button ui-menu-control",
  outline: "outline",
  ghost: "ghost",
  danger: "danger",
  success: "success",
});
const SIZE_CLASSES = Object.freeze({
  small: "small",
});
export default function Button(options) {
  const props = omit(options, "variant", "size", "class", "type", "children");
  const classes = () =>
    [options.variant !== "action" && "btn", VARIANT_CLASSES[options.variant], SIZE_CLASSES[options.size], options.class ?? ""]
      .filter(Boolean)
      .join(" ");
  return (
    <button {...props} type={options.type ?? "button"} class={classes()}>
      {options.children}
    </button>
  );
}
