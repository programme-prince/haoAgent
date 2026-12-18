export type BgFxMode = "code" | "coins" | "koi" | "lollipops" | "text" | "hearts";

export type BgFxIntensity = "soft" | "normal";

export type BgFxScope = "chat" | "workbench";

export type BgFxFileViewMode = "off" | "sides" | "translucent";

export interface BgFxAvoidRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface BgFxPrefs {
  enabled: boolean;
  mode: BgFxMode;
  text: string;
  intensity: BgFxIntensity;
  dimReadingColumn: boolean;
  scope: BgFxScope;
  fileViewMode: BgFxFileViewMode;
}

export interface BgTextGlyphs {
  ordered: string[];
  solid: string[];
  hasWide: boolean;
}

export interface BgTheme {
  isDark: boolean;
  codePalette: string[];
  textPalette: string[];
}

export interface MountOptions {
  stage: HTMLElement;
  floorCanvas: HTMLCanvasElement;
  canvas: HTMLCanvasElement;
  mode: BgFxMode;
  text: string;
  isFeedTarget: (target: EventTarget | null) => boolean;
  getFrameBudget: () => number;
  getAvoidRect?: () => BgFxAvoidRect | null;
}

export interface EngineHandle {
  setText(text: string): void;
  triggerHeart(): void;
  yieldFor(ms: number): void;
  setPaused?(paused: boolean): void;
  dispose(): void;
}

export type MountFn = (opts: MountOptions) => EngineHandle;
