import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitWorkspace } from "@haoagent/shared";
import i18n from "i18next";

const hookState = vi.hoisted(() => {
  type Slot = { value?: unknown; deps?: unknown[]; cleanup?: () => void; effect?: () => void | (() => void) };
  const slots: Slot[] = [];
  let cursor = 0;
  let pendingEffects: Slot[] = [];
  const depsEqual = (a?: unknown[], b?: unknown[]) =>
    Boolean(a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])));

  const useState = (initial: unknown) => {
    const i = cursor++;
    if (!slots[i]) slots[i] = { value: typeof initial === "function" ? (initial as () => unknown)() : initial };
    const setState = (next: unknown) => {
      const slot = slots[i]!;
      slot.value = typeof next === "function" ? (next as (v: unknown) => unknown)(slot.value) : next;
    };
    return [slots[i]!.value, setState] as const;
  };
  const useReducer = (reducer: (s: unknown, a: unknown) => unknown, initial: unknown) => {
    const i = cursor++;
    if (!slots[i]) slots[i] = { value: initial };
    const dispatch = (action: unknown) => {
      const slot = slots[i]!;
      slot.value = reducer(slot.value, action);
    };
    return [slots[i]!.value, dispatch] as const;
  };
  const useRef = (initial: unknown) => {
    const i = cursor++;
    if (!slots[i]) slots[i] = { value: { current: initial } };
    return slots[i]!.value as { current: unknown };
  };
  const useMemo = (fn: () => unknown, deps: unknown[]) => {
    const i = cursor++;
    const prev = slots[i];
    if (!prev || !depsEqual(prev.deps, deps)) slots[i] = { value: fn(), deps };
    return slots[i]!.value;
  };
  const useCallback = (fn: unknown, deps: unknown[]) => useMemo(() => fn, deps);
  const useEffect = (fn: () => void | (() => void), deps?: unknown[]) => {
    const i = cursor++;
    const prev = slots[i];
    if (!prev || !depsEqual(prev.deps, deps)) {
      if (prev) prev.cleanup?.();
      const slot: Slot = { deps, effect: fn };
      slots[i] = slot;
      pendingEffects.push(slot);
    }
  };

  const flush = async () => {
    for (let round = 0; round < 6; round++) {
      const toRun = pendingEffects;
      pendingEffects = [];
      for (const slot of toRun) {
        const cleanup = slot.effect?.();
        slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
      }
      await Promise.resolve();
      await Promise.resolve();
    }
  };

  const reset = () => {
    for (const slot of slots) slot?.cleanup?.();
    slots.length = 0;
    pendingEffects = [];
    cursor = 0;
  };
  const begin = () => {
    cursor = 0;
    pendingEffects = [];
  };

  return { state: { useState, useReducer, useRef, useMemo, useCallback, useEffect }, flush, reset, begin };
});

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    ...hookState.state,
    default: { ...actual, ...hookState.state },
  };
});

import { GitPanel, useGitWorkspace } from "./GitPanel.js";
import { GitChangesPane } from "./GitChangesPane.js";
import { api, ApiError } from "../api.js";

function nonRepoWorkspace(dir: string): GitWorkspace {
  return { hasGit: false, directory: dir, branch: "", ahead: 0, behind: 0, worktrees: [], changes: [] };
}

function panelProps(git?: GitWorkspace, error?: string) {
  return {
    data: { git, error, refresh: vi.fn(), applyGit: vi.fn(), marks: new Map() },
    channelId: "ch_1",
    pr: false,
    onWorktree: vi.fn(),
    onFile: vi.fn(),
  };
}

describe("non-Git repository Git UI", () => {
  let focusHandlers: (() => void)[];

  beforeEach(() => {
    hookState.reset();
    focusHandlers = [];
    vi.stubGlobal("window", {
      addEventListener: (type: string, cb: () => void) => {
        if (type === "focus") focusHandlers.push(cb);
      },
      removeEventListener: (type: string, cb: () => void) => {
        if (type === "focus") focusHandlers = focusHandlers.filter((h) => h !== cb);
      },
      localStorage: { getItem: () => null, setItem: () => {} },
    });
  });

  afterEach(() => {
    hookState.reset();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders GitPanel cleanly (null, no error alert) when git.hasGit is false", () => {
    const html = renderToStaticMarkup(<GitPanel {...panelProps(nonRepoWorkspace("/plain"))} />);
    expect(html).toBe("");
    expect(html).not.toContain("role=\"alert\"");
  });

  it("renders a friendly non-Git message in GitChangesPane instead of an error banner", () => {
    const gitData = { ...panelProps(nonRepoWorkspace("/plain")).data };
    const html = renderToStaticMarkup(
      <GitChangesPane channelId="ch_1" git={gitData as never} scope="all" hidden={false} onOpenFile={() => {}} />,
    );
    expect(html).not.toContain("git-error-banner");
    expect(html).not.toContain(i18n.t("panel.readingStatus", { ns: "git" }));
    expect(html).toContain(i18n.t("changesPane.notGitRepository", { ns: "git" }));
  });

  it("stores hasGit:false result without error and debounces focus refreshes", async () => {
    const spy = vi.spyOn(api, "gitWorkspace").mockResolvedValue(nonRepoWorkspace("/plain"));
    const view = () => {
      hookState.begin();
      return useGitWorkspace("ch_1", "/plain", "");
    };
    hookState.begin();
    view();
    await hookState.flush();

    expect(spy).toHaveBeenCalledTimes(1);
    expect(view().git?.hasGit).toBe(false);
    expect(view().error).toBeUndefined();

    // Rapid focus storms within 1s coalesce to at most one refresh after mount.
    for (const cb of [...focusHandlers]) cb();
    for (const cb of [...focusHandlers]) cb();
    for (const cb of [...focusHandlers]) cb();
    await hookState.flush();
    expect(spy.mock.calls.length).toBe(2);
    expect(view().git?.hasGit).toBe(false);
    expect(view().error).toBeUndefined();
  });

  it("fails closed without error on 403 (remote Git desktop-only) and skips fetch when disabled", async () => {
    const spy = vi.spyOn(api, "gitWorkspace").mockRejectedValue(new ApiError(403, "desktop only", "server.remoteGitDesktopOnly"));
    const view = (enabled: boolean) => {
      hookState.begin();
      return useGitWorkspace("ch_remote", "/srv", "", enabled);
    };
    hookState.begin();
    view(true);
    await hookState.flush();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(view(true).error).toBeUndefined();
    expect(view(true).git).toBeUndefined();

    view(false);
    for (const cb of [...focusHandlers]) cb();
    await hookState.flush();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(focusHandlers).toHaveLength(0);
  });
});
