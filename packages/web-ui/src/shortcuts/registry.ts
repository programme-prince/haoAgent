import {
  SHORTCUT_DEFINITIONS,
  SHORTCUT_DEFINITION_MAP,
  type KeyboardShortcutPreferences,
  type ShortcutActionId,
  type ShortcutDefinition,
  type ShortcutScope,
} from "@haoagent/shared";

export interface ParsedChord {
  mod: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
}

const SPECIAL_KEY_MAP: Record<string, string> = {
  "`": "Backquote",
  "~": "Backquote",
  " ": "Space",
  escape: "Escape",
  esc: "Escape",
  delete: "Delete",
  del: "Delete",
  backspace: "Backspace",
  enter: "Enter",
  tab: "Tab",
  arrowup: "ArrowUp",
  arrowdown: "ArrowDown",
  arrowleft: "ArrowLeft",
  arrowright: "ArrowRight",
  "+": "=",
};

const MODIFIER_ONLY_KEYS = new Set([
  "control",
  "ctrl",
  "shift",
  "alt",
  "meta",
  "os",
  "altgraph",
  "dead",
  "process",
]);

const RESERVED_GLOBAL_CHORDS = new Set([
  "Mod+C",
  "Mod+V",
  "Mod+X",
  "Mod+Z",
  "Mod+A",
  "Mod+Q",
]);

export function isMacPlatform(platform?: string): boolean {
  const p = (platform ?? (typeof navigator !== "undefined" ? navigator.platform : "")).toLowerCase();
  return p.includes("mac");
}

function normalizeMainKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  if (SPECIAL_KEY_MAP[lower]) return SPECIAL_KEY_MAP[lower];
  if (/^f([1-9]|1[0-2])$/i.test(trimmed)) return trimmed.toUpperCase();
  if (trimmed.length === 1) return trimmed.toUpperCase();
  if (lower === "backquote") return "Backquote";
  return trimmed;
}

export function parseChord(chord: string | null | undefined): ParsedChord | null {
  if (!chord || typeof chord !== "string") return null;
  const parts = chord
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  let mod = false;
  let ctrl = false;
  let alt = false;
  let shift = false;
  let key = "";
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === "mod" || lower === "cmdorctrl" || lower === "meta" || lower === "cmd") {
      mod = true;
    } else if (lower === "ctrl" || lower === "control") {
      ctrl = true;
    } else if (lower === "alt" || lower === "option") {
      alt = true;
    } else if (lower === "shift") {
      shift = true;
    } else {
      key = normalizeMainKey(part);
    }
  }
  if (!key) return null;
  return { mod, ctrl, alt, shift, key };
}

export function serializeChord(parsed: ParsedChord): string {
  const tokens: string[] = [];
  if (parsed.mod) tokens.push("Mod");
  if (parsed.ctrl) tokens.push("Ctrl");
  if (parsed.alt) tokens.push("Alt");
  if (parsed.shift) tokens.push("Shift");
  tokens.push(parsed.key);
  return tokens.join("+");
}

export function normalizeChordString(chord: string): string | null {
  const parsed = parseChord(chord);
  return parsed ? serializeChord(parsed) : null;
}

export function eventKeyToMainKey(event: Pick<KeyboardEvent, "key" | "code">): string | null {
  if (!event.key) return null;
  if (MODIFIER_ONLY_KEYS.has(event.key.toLowerCase())) return null;
  if (event.code === "Backquote") return "Backquote";
  if (event.code === "Equal") return "=";
  if (event.code === "Minus") return "-";
  if (event.code === "Comma") return ",";
  if (event.code === "Period") return ".";
  if (event.code === "Slash") return "/";
  if (/^Digit[0-9]$/.test(event.code)) return event.code.slice(5);
  if (/^Key[A-Z]$/.test(event.code)) return event.code.slice(3);
  return normalizeMainKey(event.key);
}

export function captureChordFromEvent(
  event: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "isComposing" | "keyCode">,
  platform?: string
): string | null {
  if (event.isComposing || event.keyCode === 229) return null;
  const key = eventKeyToMainKey(event);
  if (!key) return null;
  const mac = isMacPlatform(platform);
  const mod = mac ? event.metaKey : event.ctrlKey;
  const ctrl = mac ? event.ctrlKey : false;
  const alt = event.altKey;
  const shift = event.shiftKey;
  // Require a modifier unless it is a function/navigation key (e.g. F2, Delete).
  const isStandaloneAllowed = /^F([1-9]|1[0-2])$/.test(key) || key === "Delete" || key === "Insert";
  if (!mod && !ctrl && !alt && !isStandaloneAllowed) return null;
  // Use explicit Ctrl+Alt for cross-platform Ctrl+Alt+Key chords on non-Mac
  if (!mac && event.ctrlKey && event.altKey && !event.metaKey) {
    return serializeChord({ mod: false, ctrl: true, alt: true, shift, key });
  }
  return serializeChord({ mod, ctrl, alt, shift, key });
}

export function matchShortcutEvent(
  event: Pick<
    KeyboardEvent,
    "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "isComposing" | "keyCode" | "getModifierState"
  >,
  chord: string | null | undefined,
  platform?: string
): boolean {
  if (event.isComposing || event.keyCode === 229) return false;
  if (typeof event.getModifierState === "function" && event.getModifierState("AltGraph")) {
    return false;
  }
  const parsed = parseChord(chord);
  if (!parsed) return false;
  const mac = isMacPlatform(platform);

  const expectCtrl = parsed.ctrl || (!mac && parsed.mod);
  const expectMeta = mac && parsed.mod;
  if (Boolean(event.ctrlKey) !== expectCtrl) return false;
  if (Boolean(event.metaKey) !== expectMeta) return false;
  if (Boolean(event.altKey) !== parsed.alt) return false;
  if (Boolean(event.shiftKey) !== parsed.shift) return false;

  const actualKey = eventKeyToMainKey(event);
  if (!actualKey) return false;
  return actualKey.toLowerCase() === parsed.key.toLowerCase();
}

export function resolveShortcutChord(
  actionId: ShortcutActionId,
  prefs?: KeyboardShortcutPreferences | null
): string | null {
  const override = prefs?.bindings?.[actionId];
  if (override === null) return null;
  if (typeof override === "string" && override.trim()) return override.trim();
  return SHORTCUT_DEFINITION_MAP[actionId].defaultChord;
}

export function formatShortcutKeycaps(chord: string | null | undefined, platform?: string): string[] {
  const parsed = parseChord(chord);
  if (!parsed) return [];
  const mac = isMacPlatform(platform);
  const caps: string[] = [];
  if (parsed.mod) caps.push(mac ? "⌘" : "Ctrl");
  if (parsed.ctrl) caps.push(mac ? "⌃" : "Ctrl");
  if (parsed.alt) caps.push(mac ? "⌥" : "Alt");
  if (parsed.shift) caps.push(mac ? "⇧" : "Shift");
  const keyLabel =
    parsed.key === "Backquote"
      ? "`"
      : parsed.key === "Delete"
        ? "Del"
        : parsed.key;
  caps.push(keyLabel);
  return caps;
}

export function formatShortcutLabel(chord: string | null | undefined, platform?: string): string {
  const caps = formatShortcutKeycaps(chord, platform);
  if (caps.length === 0) return "";
  return isMacPlatform(platform) ? caps.join(" ") : caps.join("+");
}

function scopesOverlap(a: ShortcutScope, b: ShortcutScope): boolean {
  if (a === b) return true;
  if (a === "global" || b === "global") return true;
  return false;
}

export interface ShortcutConflict {
  actionId: ShortcutActionId;
  conflictingWith: ShortcutActionId[];
  chord: string;
}

export function isReservedChordForScope(chord: string, scope: ShortcutScope): boolean {
  const norm = normalizeChordString(chord);
  if (!norm) return false;
  if (scope === "global" || scope === "chat") {
    return RESERVED_GLOBAL_CHORDS.has(norm);
  }
  return false;
}

export function findConflictsForCandidate(
  actionId: ShortcutActionId,
  candidateChord: string,
  prefs?: KeyboardShortcutPreferences | null,
  platform?: string
): ShortcutActionId[] {
  const norm = normalizeChordString(candidateChord);
  if (!norm) return [];
  const targetDef = SHORTCUT_DEFINITION_MAP[actionId];
  const mac = isMacPlatform(platform);
  const canonical = (c: string) => {
    const p = parseChord(c);
    if (!p) return "";
    const ctrl = p.ctrl || (!mac && p.mod);
    const meta = mac && p.mod;
    return `${ctrl ? "C" : ""}${meta ? "M" : ""}${p.alt ? "A" : ""}${p.shift ? "S" : ""}:${p.key.toLowerCase()}`;
  };
  const targetKey = canonical(norm);
  const conflicts: ShortcutActionId[] = [];
  for (const def of SHORTCUT_DEFINITIONS) {
    if (def.id === actionId) continue;
    if (!scopesOverlap(targetDef.scope, def.scope)) continue;
    const otherChord = resolveShortcutChord(def.id, prefs);
    if (!otherChord) continue;
    if (canonical(otherChord) === targetKey) {
      conflicts.push(def.id);
    }
  }
  return conflicts;
}

export function detectShortcutConflicts(
  prefs?: KeyboardShortcutPreferences | null,
  platform?: string
): Map<ShortcutActionId, ShortcutConflict> {
  const map = new Map<ShortcutActionId, ShortcutConflict>();
  for (const def of SHORTCUT_DEFINITIONS) {
    const chord = resolveShortcutChord(def.id, prefs);
    if (!chord) continue;
    const conflictingWith = findConflictsForCandidate(def.id, chord, prefs, platform);
    if (conflictingWith.length > 0) {
      map.set(def.id, { actionId: def.id, conflictingWith, chord });
    }
  }
  return map;
}

export function getBrowserShortcutBindings(
  prefs?: KeyboardShortcutPreferences | null
): Record<string, string | null> {
  const actions: Array<[ShortcutActionId, string]> = [
    ["browser.find", "find"],
    ["browser.hardReload", "hard-reload"],
    ["browser.toggleGrab", "toggle-grab"],
    ["browser.zoomIn", "zoom-in"],
    ["browser.zoomOut", "zoom-out"],
    ["browser.zoomReset", "zoom-reset"],
  ];
  const out: Record<string, string | null> = {};
  for (const [id, wire] of actions) {
    out[wire] = resolveShortcutChord(id, prefs);
  }
  return out;
}

export function getShortcutDefinitionsByScope(): Array<{ scope: ShortcutScope; items: ShortcutDefinition[] }> {
  const order: ShortcutScope[] = ["global", "chat", "terminal", "browser", "file-tree"];
  return order.map((scope) => ({
    scope,
    items: SHORTCUT_DEFINITIONS.filter((def) => def.scope === scope),
  }));
}
