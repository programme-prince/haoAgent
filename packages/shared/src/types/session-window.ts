export interface WindowWorkspace {
  channelId: string;
  cwd: string;
  dirty: boolean;
  terminal?: boolean;
}

export interface WindowInventory {
  type: "desktop_windows";
  sequence: number;
  probe?: string;
  windows: {
    id: string;
    channelId: string;
    ready: boolean;
    workspaces: WindowWorkspace[];
  }[];
}

export interface WindowHandoff {
  channelId: string;
  payload: unknown;
  terminals: string[];
}

export type WindowEvent =
  | { action: "owners"; detached: string[] }
  | { action: "restore"; handoff: WindowHandoff; crashed: boolean }
  | { action: "collect" | "return"; probe?: string };

export interface DesktopSessionWindow {
  id: string;
  channelId: string;
  detached: string[];
  initial?: WindowHandoff;
  listen(callback: (event: WindowEvent) => void): () => void;
  report(workspaces: WindowWorkspace[] | null, probe?: string): void;
  backup(data: WindowHandoff): void;
  open(data: WindowHandoff): Promise<void>;
  focus(channelId: string): void;
  recall(channelId: string): void;
  release(data: WindowHandoff): Promise<void>;
}
