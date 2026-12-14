export type TerminalShell = "powershell" | "cmd" | "wsl" | "git-bash" | "shell";
export type TerminalStart = { id: string; cwd: string; shell: TerminalShell; cols: number; rows: number };
export type TerminalAction =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number }
  | { type: "ack" }
  | { type: "stop" };
export type TerminalEvent =
  | { type: "ready"; pid: number }
  | { type: "output"; data: string }
  | { type: "exit"; code: number; error?: string };

export interface DesktopTerminal {
  windows: boolean;
  shells(): Promise<TerminalShell[]>;
  filePath(file: unknown): string;
  home(): Promise<string>;
  shortcutFree(key: string): Promise<boolean>;
  start(options: TerminalStart): Promise<void>;
  send(id: string, action: TerminalAction): void;
  listen(callback: (id: string, event: TerminalEvent) => void): () => void;
}
