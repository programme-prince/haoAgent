import { z } from "zod";

export type TerminalGpuAcceleration = "auto" | "on" | "off";
export type TerminalContrastMode = "auto" | "off" | "custom";
export type TerminalThemeMode = "dark" | "light";
export type TerminalPowerShellVersion = "auto" | "windows-powershell" | "pwsh";
export type TerminalQuickCommandScope = "global" | "project" | "host";

export interface TerminalQuickCommand {
  id: string;
  label: string;
  command: string;
  scope: TerminalQuickCommandScope;
  scopeId?: string;
  autoRun?: boolean;
  createdAt: number;
}

export interface TerminalPreferencesConfig {
  defaultDirectory: string;
  defaultShell: string;
  theme: TerminalThemeMode;
  fontFamily: string;
  fontSize: number;
  gpuAcceleration: TerminalGpuAcceleration;
  contrastMode: TerminalContrastMode;
  customContrastRatio: number;
  drawBoldTextInBrightColors: boolean;
  paneHeaderImagePreview: boolean;
  scrollSensitivity: number;
  fastScrollSensitivity: number;
  tuiScrollMultiplier: number;
  scrollOnUserInput: boolean;
  rightClickPaste: boolean;
  focusFollowsMouse: boolean;
  copyOnSelect: boolean;
  dedentOnCopy: boolean;
  allowOsc52Clipboard: boolean;
  scrollback: number;
  maxTerminals: number;
  wordSeparator: string;
  workspaceShellHistory: boolean;
  powershellVersion: TerminalPowerShellVersion;
  quickCommands: TerminalQuickCommand[];
}

export const DEFAULT_TERMINAL_PREFERENCES_CONFIG: TerminalPreferencesConfig = {
  defaultDirectory: "",
  defaultShell: "",
  theme: "dark",
  fontFamily: "",
  fontSize: 13,
  gpuAcceleration: "auto",
  contrastMode: "auto",
  customContrastRatio: 5,
  drawBoldTextInBrightColors: true,
  paneHeaderImagePreview: true,
  scrollSensitivity: 1.15,
  fastScrollSensitivity: 5,
  tuiScrollMultiplier: 1,
  scrollOnUserInput: true,
  rightClickPaste: false,
  focusFollowsMouse: false,
  copyOnSelect: false,
  dedentOnCopy: false,
  allowOsc52Clipboard: true,
  scrollback: 10000,
  maxTerminals: 32,
  wordSeparator: " ()[]{}',\"`",
  workspaceShellHistory: false,
  powershellVersion: "auto",
  quickCommands: [],
};

export function cloneDefaultTerminalPreferences(): TerminalPreferencesConfig {
  return {
    ...DEFAULT_TERMINAL_PREFERENCES_CONFIG,
    quickCommands: [],
  };
}

const TerminalQuickCommandSchema = z.object({
  id: z.string().min(1).max(80),
  label: z.string().min(1).max(120),
  command: z.string().min(1).max(2000),
  scope: z.enum(["global", "project", "host"]),
  scopeId: z.string().max(120).optional(),
  autoRun: z.boolean().optional(),
  createdAt: z.number(),
});

export const TerminalPreferencesPatchSchema = z.object({
  defaultDirectory: z.string().max(500).optional(),
  defaultShell: z.string().max(260).optional(),
  theme: z.enum(["dark", "light"]).optional(),
  fontFamily: z.string().max(200).optional(),
  fontSize: z.number().min(10).max(28).optional(),
  gpuAcceleration: z.enum(["auto", "on", "off"]).optional(),
  contrastMode: z.enum(["auto", "off", "custom"]).optional(),
  customContrastRatio: z.number().min(1).max(21).optional(),
  drawBoldTextInBrightColors: z.boolean().optional(),
  paneHeaderImagePreview: z.boolean().optional(),
  scrollSensitivity: z.number().min(0.5).max(3).optional(),
  fastScrollSensitivity: z.number().min(1).max(10).optional(),
  tuiScrollMultiplier: z.number().min(1).max(10).optional(),
  scrollOnUserInput: z.boolean().optional(),
  rightClickPaste: z.boolean().optional(),
  focusFollowsMouse: z.boolean().optional(),
  copyOnSelect: z.boolean().optional(),
  dedentOnCopy: z.boolean().optional(),
  allowOsc52Clipboard: z.boolean().optional(),
  scrollback: z.number().int().min(500).max(100000).optional(),
  maxTerminals: z.number().int().min(4).max(256).optional(),
  wordSeparator: z.string().max(64).optional(),
  workspaceShellHistory: z.boolean().optional(),
  powershellVersion: z.enum(["auto", "windows-powershell", "pwsh"]).optional(),
  quickCommands: z.array(TerminalQuickCommandSchema).max(200).optional(),
});
export type TerminalPreferencesPatch = z.infer<typeof TerminalPreferencesPatchSchema>;

function clampNum(v: unknown, min: number, max: number, fallback: number, round?: boolean): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.max(min, Math.min(max, n));
  return round ? Math.round(clamped) : Math.round(clamped * 100) / 100;
}

export function normalizeTerminalPreferences(raw: unknown): TerminalPreferencesConfig {
  const d = cloneDefaultTerminalPreferences();
  if (!raw || typeof raw !== "object") return d;
  const o = raw as Record<string, unknown>;
  return {
    defaultDirectory: typeof o.defaultDirectory === "string" ? o.defaultDirectory.trim() : d.defaultDirectory,
    defaultShell: typeof o.defaultShell === "string" ? o.defaultShell.trim() : d.defaultShell,
    theme: o.theme === "light" ? "light" : "dark",
    fontFamily: typeof o.fontFamily === "string" ? o.fontFamily.trim() : d.fontFamily,
    fontSize: clampNum(o.fontSize, 10, 28, d.fontSize, true),
    gpuAcceleration:
      o.gpuAcceleration === "on" || o.gpuAcceleration === "off" ? o.gpuAcceleration : "auto",
    contrastMode:
      o.contrastMode === "off" || o.contrastMode === "custom" ? o.contrastMode : "auto",
    customContrastRatio: clampNum(o.customContrastRatio, 1, 21, d.customContrastRatio),
    drawBoldTextInBrightColors:
      typeof o.drawBoldTextInBrightColors === "boolean"
        ? o.drawBoldTextInBrightColors
        : d.drawBoldTextInBrightColors,
    paneHeaderImagePreview:
      typeof o.paneHeaderImagePreview === "boolean"
        ? o.paneHeaderImagePreview
        : d.paneHeaderImagePreview,
    scrollSensitivity: clampNum(o.scrollSensitivity, 0.5, 3, d.scrollSensitivity),
    fastScrollSensitivity: clampNum(o.fastScrollSensitivity, 1, 10, d.fastScrollSensitivity),
    tuiScrollMultiplier: clampNum(o.tuiScrollMultiplier, 1, 10, d.tuiScrollMultiplier, true),
    scrollOnUserInput:
      typeof o.scrollOnUserInput === "boolean" ? o.scrollOnUserInput : d.scrollOnUserInput,
    rightClickPaste:
      typeof o.rightClickPaste === "boolean" ? o.rightClickPaste : d.rightClickPaste,
    focusFollowsMouse:
      typeof o.focusFollowsMouse === "boolean" ? o.focusFollowsMouse : d.focusFollowsMouse,
    copyOnSelect: typeof o.copyOnSelect === "boolean" ? o.copyOnSelect : d.copyOnSelect,
    dedentOnCopy: typeof o.dedentOnCopy === "boolean" ? o.dedentOnCopy : d.dedentOnCopy,
    allowOsc52Clipboard:
      typeof o.allowOsc52Clipboard === "boolean"
        ? o.allowOsc52Clipboard
        : d.allowOsc52Clipboard,
    scrollback: clampNum(o.scrollback, 500, 100000, d.scrollback, true),
    maxTerminals: clampNum(o.maxTerminals, 4, 256, d.maxTerminals, true),
    wordSeparator: typeof o.wordSeparator === "string" ? o.wordSeparator : d.wordSeparator,
    workspaceShellHistory:
      typeof o.workspaceShellHistory === "boolean"
        ? o.workspaceShellHistory
        : d.workspaceShellHistory,
    powershellVersion:
      o.powershellVersion === "windows-powershell" || o.powershellVersion === "pwsh"
        ? o.powershellVersion
        : "auto",
    quickCommands: Array.isArray(o.quickCommands)
      ? o.quickCommands.filter((x): x is TerminalQuickCommand =>
          Boolean(
            x &&
              typeof x === "object" &&
              typeof (x as TerminalQuickCommand).id === "string" &&
              typeof (x as TerminalQuickCommand).command === "string"
          )
        )
      : [],
  };
}

export function mergeTerminalPreferences(
  base: TerminalPreferencesConfig,
  patch: TerminalPreferencesPatch
): TerminalPreferencesConfig {
  return normalizeTerminalPreferences({
    ...base,
    ...patch,
    quickCommands: patch.quickCommands ?? base.quickCommands,
  });
}

export function resolveTerminalContrastRatio(prefs: Pick<TerminalPreferencesConfig, "contrastMode" | "customContrastRatio">): number {
  if (prefs.contrastMode === "off") return 1;
  if (prefs.contrastMode === "custom") return prefs.customContrastRatio;
  return 4.5;
}
