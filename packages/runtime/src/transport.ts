import type { Readable, Writable } from "node:stream";

export interface ProcessSpawnSpec {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
}

/**
 * Transport-agnostic spawned process contract.
 * Compatible with Node ChildProcess consumers (StdioJsonRpcClient, PiSession)
 * as well as @anthropic-ai/claude-agent-sdk's SpawnedProcess interface.
 */
export interface SpawnedTransportProcess {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  readonly killed: boolean;
  readonly exitCode: number | null;
  readonly signalCode?: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "exit" | "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this | void;
  on(event: "error", listener: (error: Error) => void): this | void;
  once(event: "exit" | "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this | void;
  once(event: "error", listener: (error: Error) => void): this | void;
  off(event: "exit" | "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this | void;
  off(event: "error", listener: (error: Error) => void): this | void;
}

export interface ProcessTransport {
  readonly kind: "local" | "ssh" | "wsl";
  readonly hostId?: string;
  spawn(spec: ProcessSpawnSpec): SpawnedTransportProcess;
}
