// A single closed vector contour, with no CSS border segments. The
// SVG viewport clips only the stroke at its outer bounds.
export default function AttachmentContour(options) {
  return <svg class={"chat-attachment-contour" + (options.outer ? " chat-attachment-contour-outer" : "")}
    width="100%" height="100%" aria-hidden="true" focusable="false" shape-rendering="crispEdges">
    <rect x="0.5" y="0.5" width="100%" height="100%" rx={options.outer ? 11.5 : 6.5}
      fill="none" stroke-width="1" vector-effect="non-scaling-stroke" />
  </svg>;
}
