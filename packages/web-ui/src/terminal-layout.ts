export type Axis = "x" | "y";
export type Layout = string | { id: string; axis: Axis; ratio: number; first: Layout; second: Layout };
export type Box = { left: number; top: number; width: number; height: number };

export function splitPane(tree: Layout, target: string, id: string, axis: Axis): Layout {
  if (typeof tree === "string") return tree === target ? { id, axis, ratio: 0.5, first: tree, second: id } : tree;
  return { ...tree, first: splitPane(tree.first, target, id, axis), second: splitPane(tree.second, target, id, axis) };
}
export function removePane(tree: Layout, target: string): Layout | null {
  if (typeof tree === "string") return tree === target ? null : tree;
  const first = removePane(tree.first, target), second = removePane(tree.second, target);
  return first && second ? { ...tree, first, second } : first ?? second;
}
export function resizeSplit(tree: Layout, id: string, ratio: number): Layout {
  if (typeof tree === "string") return tree;
  if (tree.id === id) return { ...tree, ratio: Math.min(.9, Math.max(.1, ratio)) };
  return { ...tree, first: resizeSplit(tree.first, id, ratio), second: resizeSplit(tree.second, id, ratio) };
}

// Project the tree onto a single layer. Reparenting xterm nodes would discard
// their buffers and tear down the corresponding PTYs on every split/merge.
export function arrange(tree: Layout | undefined, width: number, height: number) {
  const boxes = new Map<string, Box>();
  const dividers: { id: string; axis: Axis; box: Box; start: number; span: number; ratio: number }[] = [];
  const sizes = new Map<Layout, { width: number; height: number }>();
  function measure(node: Layout): { width: number; height: number } {
    if (typeof node === "string") return { width: 148, height: 76 };
    const a = measure(node.first), b = measure(node.second);
    const size = node.axis === "x" ? { width: a.width + b.width + 6, height: Math.max(a.height, b.height) }
      : { width: Math.max(a.width, b.width), height: a.height + b.height + 6 };
    sizes.set(node, size);
    return size;
  }
  function place(node: Layout, box: Box) {
    if (typeof node === "string") return void boxes.set(node, box);
    const { axis, ratio, first, second, id } = node;
    const pos = axis === "x" ? "left" : "top", size = axis === "x" ? "width" : "height";
    const span = box[size] - 6;
    const a = sizes.get(first) ?? measure(first), b = sizes.get(second) ?? measure(second);
    const offset = Math.max(a[size], Math.min(span - b[size], Math.round(span * ratio)));
    dividers.push({ id, axis, start: box[pos], span, ratio, box: { ...box, [pos]: box[pos] + offset, [size]: 6 } });
    place(first, { ...box, [size]: offset });
    place(second, { ...box, [pos]: box[pos] + offset + 6, [size]: span - offset });
  }
  if (tree) {
    const min = measure(tree);
    place(tree, { left: 0, top: 0, width: Math.max(width, min.width), height: Math.max(height, min.height) });
  }
  return { boxes, dividers };
}
