export type TerminalLayoutSize = {
  width: number;
  height: number;
};

export const MIN_AGENT_TERMINAL_WIDTH = 400;
export const AGENT_TERMINAL_WIDTH_WAIT_MS = 1500;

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

export function shouldWaitForAgentWidth(
  current: TerminalLayoutSize,
  isAgent: boolean,
  elapsedMs: number,
): boolean {
  return isAgent && current.width > 0 && current.width < MIN_AGENT_TERMINAL_WIDTH && elapsedMs < AGENT_TERMINAL_WIDTH_WAIT_MS;
}
