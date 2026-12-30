import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  evaluateChannelFileAccess,
  hasProtectedWorkspaceSegment,
  isStrictlyInsideDirectory,
  type ChannelFileAccessInput,
} from "./workspace-readonly.js";

function baseInput(overrides: Partial<ChannelFileAccessInput> = {}): ChannelFileAccessInput {
  return {
    channelType: "group",
    workspaceFile: false,
    groupAttachment: false,
    isManagedReadonly: false,
    fellBackToGroupDir: false,
    dmWorkspaceWritable: true,
    insideBoundWorkspace: true,
    insideLegacyGroupSharedRoot: false,
    isSymlink: false,
    nlink: 1,
    isFile: true,
    protectedSegments: false,
    ...overrides,
  };
}

describe("evaluateChannelFileAccess", () => {
  it("allows editing ordinary files inside the bound workspace even via group/channel scope", () => {
    expect(evaluateChannelFileAccess(baseInput({ workspaceFile: false }))).toEqual({ readonly: false });
    expect(evaluateChannelFileAccess(baseInput({ workspaceFile: true }))).toEqual({ readonly: false });
  });

  it("keeps files outside the bound workspace read-only in non-workspace scope with a reason", () => {
    expect(evaluateChannelFileAccess(baseInput({ insideBoundWorkspace: false }))).toEqual({
      readonly: true,
      reason: "scope-outside-workspace",
    });
  });

  it("keeps group attachments, fallback files and managed configs read-only and prevents saving", () => {
    expect(evaluateChannelFileAccess(baseInput({ groupAttachment: true })).reason).toBe("group-attachment");
    expect(evaluateChannelFileAccess(baseInput({ fellBackToGroupDir: true, insideBoundWorkspace: false })).reason).toBe("group-fallback");
    expect(evaluateChannelFileAccess(baseInput({ isManagedReadonly: true })).reason).toBe("group-managed");
  });

  it("keeps symlinks, hardlinks and .git / drive paths read-only", () => {
    expect(evaluateChannelFileAccess(baseInput({ isSymlink: true })).reason).toBe("link-or-hardlink");
    expect(evaluateChannelFileAccess(baseInput({ nlink: 2 })).reason).toBe("link-or-hardlink");
    expect(evaluateChannelFileAccess(baseInput({ protectedSegments: true })).reason).toBe("protected-path");
    expect(hasProtectedWorkspaceSegment(["src", ".git", "config"])).toBe(true);
    expect(hasProtectedWorkspaceSegment(["C:", "foo"])).toBe(true);
    expect(hasProtectedWorkspaceSegment(["src", "index.ts"])).toBe(false);
  });

  it("rejects unbound/inferred DM workspaces in workspace scope", () => {
    expect(
      evaluateChannelFileAccess(
        baseInput({ channelType: "dm", workspaceFile: true, insideBoundWorkspace: false, dmWorkspaceWritable: false })
      )
    ).toEqual({ readonly: true, reason: "workspace-unbound" });
  });

  it("computes strict directory containment cross-platform", () => {
    const root = path.resolve("/work/app");
    expect(isStrictlyInsideDirectory(root, path.join(root, "README.md"))).toBe(true);
    expect(isStrictlyInsideDirectory(root, root)).toBe(false);
    expect(isStrictlyInsideDirectory(root, path.resolve("/work/app2/README.md"))).toBe(false);
  });
});
