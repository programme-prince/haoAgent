import { afterEach, describe, expect, it, vi } from "vitest";
import { uploadSshDroppedFiles, type UploadToRemoteFn } from "./ssh-terminal-drop.js";
import { quotedPath } from "./terminal-files.js";

describe("uploadSshDroppedFiles", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uploads files to preferred remote cwd and returns quoted remote paths without Enter", async () => {
    class FakeReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(file: { content: string }) {
        this.result = `data:application/octet-stream;base64,${Buffer.from(file.content).toString("base64")}`;
        this.onload?.();
      }
    }
    vi.stubGlobal("FileReader", FakeReader);
    const file = (name: string) => ({ name, size: 5, content: "hello" }) as unknown as File;

    const upload = vi.fn<UploadToRemoteFn>(async (dir, files) => ({
      dir: dir ?? "/tmp",
      paths: files.map(f => `${dir ?? "/tmp"}/${f.name}`),
    }));
    const res = await uploadSshDroppedFiles(
      [file("测试 a b.txt"), file("it's ok.md")],
      "/home/dev/project",
      upload
    );
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0][0]).toBe("/home/dev/project");
    expect(res.paths).toEqual(["/home/dev/project/测试 a b.txt", "/home/dev/project/it's ok.md"]);
    expect(res.quotedText).toBe("'/home/dev/project/测试 a b.txt' '/home/dev/project/it'\\''s ok.md'");
    expect(res.quotedText).not.toContain("\n");
    expect(res.quotedText).not.toContain("\r");
  });

  it("falls back to /tmp when preferred cwd is not writable on remote host", async () => {
    class FakeReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL() {
        this.result = "data:application/octet-stream;base64," + Buffer.from("x").toString("base64");
        this.onload?.();
      }
    }
    vi.stubGlobal("FileReader", FakeReader);
    const upload = vi.fn<UploadToRemoteFn>(async (dir) => {
      if (dir === "/root/private") throw new Error("permission denied");
      return { dir: "/tmp", paths: ["/tmp/a.txt"] };
    });
    const res = await uploadSshDroppedFiles([{ name: "a.txt", size: 1 } as unknown as File], "/root/private", upload);
    expect(upload).toHaveBeenCalledTimes(2);
    expect(res.quotedText).toBe(quotedPath("/tmp/a.txt", "shell"));
  });
});
