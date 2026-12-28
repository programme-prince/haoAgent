import { describe, expect, it } from "vitest";
import { isToolImagePath, normalizeToolPath, resolveToolImage } from "./tool-image.js";

const roots = {
  botsDir: "C:\\Users\\me\\.haoagent\\bots",
  groupsDir: "C:\\Users\\me\\.haoagent\\groups",
  channelId: "ch_dm_maomao",
  workspace: "D:\\Desktop\\Agent\\haoAgent",
};

describe("resolveToolImage", () => {
  it("serves an image read from the bot uploads directory through the bot raw route", () => {
    const target = resolveToolImage(
      "C:\\Users\\me\\.haoagent\\bots\\maomao\\workspace\\uploads\\screenshot-20261216-165609.png",
      roots
    );
    expect(target).toEqual({
      name: "screenshot-20261216-165609.png",
      path: "C:/Users/me/.haoagent/bots/maomao/workspace/uploads/screenshot-20261216-165609.png",
      url: "http://127.0.0.1:18790/api/v1/bots/maomao/file/raw?path=workspace%2Fuploads%2Fscreenshot-20261216-165609.png",
    });
  });

  it("serves group workspace images through the channel raw route", () => {
    const target = resolveToolImage(
      "C:\\Users\\me\\.haoagent\\groups\\grp_1\\workspace\\uploads\\chart.jpg",
      roots
    );
    expect(target?.url).toBe(
      "http://127.0.0.1:18790/api/v1/channels/grp_1/file/raw?path=workspace%2Fuploads%2Fchart.jpg"
    );
  });

  it("serves project files through the workspace-scoped channel route", () => {
    const target = resolveToolImage("D:\\Desktop\\Agent\\haoAgent\\docs\\figure.png", roots);
    expect(target?.url).toBe(
      "http://127.0.0.1:18790/api/v1/channels/ch_dm_maomao/file/raw?path=docs%2Ffigure.png&scope=workspace"
    );
  });

  it("resolves workspace-relative paths against the session workspace", () => {
    const target = resolveToolImage("./docs/figure.png", roots);
    expect(target?.url).toBe(
      "http://127.0.0.1:18790/api/v1/channels/ch_dm_maomao/file/raw?path=docs%2Ffigure.png&scope=workspace"
    );
  });

  it("marks SSH workspace images for authorized loads while leaving bot file URLs local", () => {
    const remoteRoots = { ...roots, workspace: "/srv/project", remoteWorkspace: true };
    expect(resolveToolImage("./docs/figure.png", remoteRoots)?.remote).toBe(true);
    expect(resolveToolImage("C:/Users/me/.haoagent/bots/maomao/workspace/uploads/shot.png", remoteRoots)?.remote)
      .toBeUndefined();
  });

  it("accepts file URLs, forward slashes, and line suffixes", () => {
    expect(normalizeToolPath("file:///D:/Desktop/Agent/haoAgent/docs/figure.png")).toBe(
      "D:/Desktop/Agent/haoAgent/docs/figure.png"
    );
    expect(normalizeToolPath("D:/Desktop/Agent/haoAgent/docs/figure.png:12")).toBe(
      "D:/Desktop/Agent/haoAgent/docs/figure.png"
    );
    expect(resolveToolImage("D:/Desktop/Agent/haoAgent/docs/figure.png", roots)).toBeTruthy();
  });

  it("ignores non-images, missing roots, and paths outside every root", () => {
    expect(isToolImagePath("src/app.tsx")).toBe(false);
    expect(isToolImagePath("docs/figure.PNG")).toBe(true);
    expect(resolveToolImage("D:\\Desktop\\Agent\\haoAgent\\src\\app.tsx", roots)).toBeUndefined();
    expect(resolveToolImage("D:\\elsewhere\\figure.png", roots)).toBeUndefined();
    expect(resolveToolImage("D:\\Desktop\\Agent\\haoAgent\\docs\\figure.png", { ...roots, channelId: undefined }))
      .toBeUndefined();
    expect(resolveToolImage("", roots)).toBeUndefined();
  });
});
