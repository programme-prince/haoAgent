import { it, expect, describe, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import ssh2, { type AnyAuthMethod, type AuthHandlerMiddleware } from "ssh2";
import { RemoteHostSchema } from "@haoagent/shared";
import { authCandidates, createAuthHandler, credentialValid, resolveAgent } from "./ssh-auth.js";
import { asSshError } from "./ssh-errors.js";

const host = RemoteHostSchema.parse({ id: "rh_000000000001", host: "example.test", label: "Test", username: "unit",
  createdAt: "", updatedAt: "", authMethod: "password" });
const next = (handler: AuthHandlerMiddleware, allowed: string[] | null) =>
  new Promise<AnyAuthMethod | false>(resolve => handler(allowed as never, false, resolve as never));

describe("SSH authentication", () => {
  it("filters ordered candidates and honors IdentitiesOnly", () => {
    const all = { ...host, authMethod: "agent" as const, identityFile: "/test/key", identityAgent: process.platform === "win32" ? "\\\\.\\pipe\\test" : "/test/agent" };
    expect(authCandidates(all, { password: "fixture" })).toEqual(["none", "password", "publickey", "agent", "keyboard-interactive"]);
    expect(authCandidates({ ...all, identitiesOnly: true }, {})).toEqual(["none", "publickey", "keyboard-interactive"]);
    expect(resolveAgent("none")).toBeUndefined();
    expect(() => resolveAgent("relative/socket")).toThrow("IdentityAgent");
  });
  it("consumes the automatic response once and never loops after a rejection", async () => {
    const ask = vi.fn().mockResolvedValue("new");
    const cache = { password: "old" };
    const handler = createAuthHandler(host, cache, ask, new AbortController().signal, vi.fn());
    expect(await next(handler, null)).toMatchObject({ type: "none" });
    expect(await next(handler, ["password"])).toMatchObject({ password: "old" });
    expect(await next(handler, ["password"])).toMatchObject({ password: "new" });
    expect(await next(handler, ["password"])).toBe(false);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(cache).toEqual({});
  });
  it("reports cancellation instead of answering with an empty password", async () => {
    const failure = vi.fn();
    const handler = createAuthHandler(host, {}, async () => null, new AbortController().signal, failure);
    const callback = vi.fn();
    handler(["password"], false, callback);
    await vi.waitFor(() => expect(failure).toHaveBeenCalledWith(expect.objectContaining({ kind: "cancelled" })));
    expect(callback).not.toHaveBeenCalled();
  });
  it("opens only the selected encrypted identity, does not overwrite or copy it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ssh-identity-"));
    try {
      const passphrase = randomUUID();
      const identityFile = join(dir, "identity");
      const key = ssh2.utils.generateKeyPairSync("ed25519", { cipher: "aes256-ctr", passphrase });
      writeFileSync(identityFile, key.private, { mode: 0o600 });
      const mtime = statSync(identityFile).mtimeMs;
      const ask = vi.fn().mockResolvedValue(passphrase);
      const handler = createAuthHandler({ ...host, authMethod: "key", identityFile }, {}, ask,
        new AbortController().signal, vi.fn());
      const chosen = await next(handler, ["publickey", "password"]);
      expect(chosen && chosen.type).toBe("publickey");
      expect(ask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "passphrase", echo: false }), expect.anything());
      expect(statSync(identityFile).mtimeMs).toBe(mtime);
      expect(readFileSync(identityFile, "utf8") === key.private).toBe(true);
      expect(readdirSync(dir)).toEqual(["identity"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
  it("keeps keyboard prompts in order and uses each requested echo flag", async () => {
    const ask = vi.fn().mockResolvedValueOnce("first").mockResolvedValueOnce("second");
    const handler = createAuthHandler({ ...host, authMethod: "keyboard-interactive" }, {}, ask,
      new AbortController().signal, vi.fn());
    const chosen = await next(handler, ["keyboard-interactive"]);
    if (!chosen || chosen.type !== "keyboard-interactive") throw new Error("Expected keyboard challenge");
    const result = await new Promise(resolve => chosen.prompt("", "", "", [
      { prompt: "Name", echo: true }, { prompt: "Code", echo: false },
    ], resolve));
    expect(result).toEqual(["first", "second"]);
    expect(ask.mock.calls.map(([req]) => [req.detail, req.echo])).toEqual([["Name", true], ["Code", false]]);
  });
  it("rejects oversized responses and maps errors without relaying data", () => {
    expect(credentialValid("字".repeat(6000))).toBe(false);
    expect(asSshError({ message: "fixture", level: "client-authentication", code: "ECONNRESET" }).kind).toBe("auth");
    expect(asSshError(new Error("fixture")).message).not.toContain("fixture");
  });
});
