export type TerminalLayoutSize = {
  width: number;
  height: number;
};

export function isStableTerminalLayout(
  previous: TerminalLayoutSize | null,
  current: TerminalLayoutSize,
): boolean {
  return Boolean(
    previous &&
      previous.width > 0 &&
      previous.height > 0 &&
      current.width > 0 &&
      current.height > 0 &&
      previous.width === current.width &&
      previous.height === current.height,
  );
}
