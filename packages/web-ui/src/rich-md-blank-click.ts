/**
 * Pure decision logic for clicks on the empty `.rich-md-scroll` margin around the
 * rich text column. Left/right horizontal gutters must never jump to document end;
 * only clicks vertically above/below the prose may focus the document start/end.
 */
export type RichMdBlankClickAction = "none" | "start" | "end";

export function resolveRichMdBlankClickAction(opts: {
  clientX: number;
  clientY: number;
  proseLeft: number;
  proseRight: number;
  proseTop: number;
  proseBottom: number;
}): RichMdBlankClickAction {
  if (opts.clientX < opts.proseLeft || opts.clientX > opts.proseRight) return "none";
  if (opts.clientY < opts.proseTop) return "start";
  if (opts.clientY > opts.proseBottom) return "end";
  return "none";
}
