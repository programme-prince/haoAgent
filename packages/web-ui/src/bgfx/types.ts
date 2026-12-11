export type BgFxMode = "code" | "coins" | "koi" | "lollipops" | "text" | "hearts";

export type BgFxIntensity = "soft" | "normal";

export interface BgFxPrefs {
  enabled: boolean;
  mode: BgFxMode;
  text: string;
  intensity: BgFxIntensity;
  dimReadingColumn: boolean;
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
}

export interface EngineHandle {
  setText(text: string): void;
  triggerHeart(): void;
  yieldFor(ms: number): void;
  dispose(): void;
}

export type MountFn = (opts: MountOptions) => EngineHandle;
