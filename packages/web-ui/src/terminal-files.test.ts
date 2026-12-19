import { expect, it } from "vitest";
import { clipboardImageFile, quotedPath } from "./terminal-files.js";

it("quotes dragged paths as one argument per shell without submitting", () => {
  const path = "D:\\项目 repo\\it's $x.txt";
  expect(quotedPath(path, "powershell")).toBe("'D:\\项目 repo\\it''s $x.txt'");
  expect(quotedPath(path, "cmd")).toBe(`"${path}"`);
  expect(quotedPath(path, "wsl")).toBe("'/mnt/d/项目 repo/it'\\''s $x.txt'");
  expect(quotedPath(path, "git-bash")).toBe("'/d/项目 repo/it'\\''s $x.txt'");
  expect(quotedPath("C:\\%path%", "cmd")).toBe("");
  expect(quotedPath("bad\rpath", "shell")).toBe("");
});

const image = (type: string) => ({ type, name: `clip.${type.split("/")[1]}` }) as unknown as File;

it("finds a pasted clipboard image in files or items and ignores non-images", () => {
  const png = image("image/png");
  expect(clipboardImageFile({ files: [png] })).toBe(png);
  // Browsers often expose a screenshot only through items.
  expect(clipboardImageFile({ items: [{ kind: "file", type: "image/png", getAsFile: () => png } as unknown as DataTransferItem] })).toBe(png);
  expect(clipboardImageFile({ files: [image("text/plain")], items: [{ kind: "string", type: "text/plain" } as unknown as DataTransferItem] })).toBeNull();
  expect(clipboardImageFile({ files: [image("image/svg+xml")] })).toBeNull();
  // An item that yields no file (e.g. a screenshot not actually exposed as one) is not an image.
  expect(clipboardImageFile({ items: [{ kind: "file", type: "image/png", getAsFile: () => null } as unknown as DataTransferItem] })).toBeNull();
  expect(clipboardImageFile(null)).toBeNull();
  expect(clipboardImageFile({})).toBeNull();
});
