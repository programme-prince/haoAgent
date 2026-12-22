import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RemoteHostSchema, type CreateRemoteHostInput } from "@haoagent/shared";
import { SshConfigResolver } from "./ssh-config-resolver.js";

let home: string, dir: string, resolver: SshConfigResolver;
const save = (content: string, name = "config") => writeFileSync(path.join(dir, name), content);
const host = (input: CreateRemoteHostInput) => RemoteHostSchema.parse({ ...input, id: "rh_000000000001", createdAt: "", updatedAt: "" });
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "haoagent-config-"));
  dir = path.join(home, ".ssh");
  mkdirSync(dir);
  resolver = new SshConfigResolver(home);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("SSH config resolver", () => {
  it("returns no entries when unconfigured and ignores local configuration for manual addresses", async () => {
    expect(await resolver.list()).toEqual([]);
    save("Host *\n  User global\n  Port 999\n  ProxyJump jump");
    const manual = host({ label: "unit", host: "host.test", username: "local" });
    expect(await resolver.resolve(manual)).toEqual({ host: manual });
  });
  it("expands Includes in order, terminates cycles, respects the first value, and never writes config", async () => {
    mkdirSync(path.join(dir, "local hosts"));
    const original = 'Include "local hosts/*.conf" missing.conf\nHost *\n User fallback\n Port 22';
    save(original);
    save("Include config\nHost build\n HostName=build.example\n User first\n Port = 2022", "local hosts/a.conf");
    save("Host build\n User last\nHost test\n HostName test.example", "local hosts/b.conf");
    const file = path.join(dir, "config");
    const before = statSync(file).mtimeMs;
    const list = await resolver.list();
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ configHost: "build", host: "build.example", port: 2022, username: "first", source: "ssh-config" });
    expect(list[1]).toMatchObject({ configHost: "test", host: "test.example", port: 22, username: "fallback" });
    expect(statSync(file).mtimeMs).toBe(before);
    expect(readFileSync(file, "utf8")).toBe(original);
  });
  it("enumerates literal aliases only and matches wildcard, negation and case independently", async () => {
    save([
      "Host b?ild *.test !beta.test", "  Port 455", "Host Alpha.test beta.test BUILD", "  User dev",
      "Host BUILD hidden !hidden", "  User should-not-win", "Host *", "  Port 123",
    ].join("\n"));
    const list = await resolver.list();
    expect(list.map(row => [row.configHost, row.port, row.username])).toEqual([
      ["Alpha.test", 455, "dev"], ["beta.test", 123, "dev"], ["BUILD", 455, "dev"],
    ]);
  });
  it("expands tokens with remote and local semantics, preserving spaces in paths", async () => {
    save(["Host box", " HostName %h.example", " User dev", " Port 2233", " IdentitiesOnly yes",
      ' IdentityFile "%d/.ssh/my keys/%h_%n_%u_%i_%l_%L_%r_%p_%%"', " IdentityAgent ~/.ssh/agent"].join("\n"));
    const [row] = await resolver.list();
    expect(row).toMatchObject({ host: "box.example", authMethod: "key", identitiesOnly: true,
      identityAgent: home + "/.ssh/agent",
      identityFile: path.join(dir, "my keys", ["box.example", "box", userInfo().username, String(userInfo().uid),
        hostname(), hostname().split(".")[0], "dev", "2233", "%"].join("_")),
    });
  });
  it("evaluates static Match blocks, including negated patterns", async () => {
    save(["Host first second third", " User dev", "Match originalhost first,second,!third user dev",
      "  Port 2222", "Match host third", "  IdentityFile ~/.ssh/id_dev", "Match all", "  IdentitiesOnly yes"].join("\n"));
    const rows = await resolver.list();
    expect(rows.map(row => row.port)).toEqual([2222, 2222, 22]);
    expect(rows.every(row => row.identitiesOnly)).toBe(true);
    expect(rows[0].identityFile).toBeUndefined();
    expect(rows[2].identityFile).toBe(path.join(dir, "id_dev"));
  });
  it("never executes Match exec or passes command text to the renderer", async () => {
    const file = path.join(home, "not-created").replaceAll("\\", "/");
    save(['Host box', '  User unit', 'Match exec "echo unsafe > ' + file + '"', '  ProxyCommand some-private-value'].join("\n"));
    const [row] = await resolver.list();
    expect(row.warning).toMatch(/Match/);
    expect(JSON.stringify(row)).not.toContain("some-private-value");
    const { warning: _, ...input } = row;
    await expect(resolver.resolve(host(input))).rejects.toMatchObject({ kind: "config" });
    expect(existsSync(file)).toBe(false);
  });
  it.each(["GSSAPIAuthentication yes", "ProxyUseFdpass yes", "KnownHostsCommand command", "ProxyCommand evil & cmd"])(
    "never falls back to a direct connection for %s", async option => {
      save("Host label\n HostName example.test\n " + option);
      const [row] = await resolver.list();
      expect(row.warning).toBeTruthy();
      const { warning: _, ...input } = row;
      await expect(resolver.resolve(host(input))).rejects.toMatchObject({ kind: "config" });
    });
  it("preserves ProxyJump and safe ProxyCommand through resolution instead of dropping to direct", async () => {
    save("Host jumped\n HostName internal.test\n User dev\n ProxyJump bastion\nHost proxied\n HostName corp.test\n User dev\n ProxyCommand ssh -W %h:%p gateway");
    const rows = await resolver.list();
    expect(rows).toHaveLength(2);
    expect(rows[0].warning).toBeUndefined();
    expect(rows[0].jumpHost).toBe("bastion");
    expect(rows[1].warning).toBeUndefined();
    expect(rows[1].proxyCommand).toBe("ssh -W %h:%p gateway");
    const resolvedJump = await resolver.resolve(host(rows[0]));
    expect(resolvedJump.host.jumpHost).toBe("bastion");
    const resolvedProxy = await resolver.resolve(host(rows[1]));
    expect(resolvedProxy.host.proxyCommand).toBe("ssh -W %h:%p gateway");
  });
  it("applies the alias trust options without replacing explicitly edited fields", async () => {
    save(["Host prod", " HostName internal.example", " Port 2202", " User config",
      " HostKeyAlias prod-trust", " StrictHostKeyChecking yes",
      ' UserKnownHostsFile ~/.ssh/known_%h "%d/.ssh/known secondary"', " GlobalKnownHostsFile none",
      " IdentityFile ~/.ssh/id_%r"].join("\n"));
    const [row] = await resolver.list();
    const result = await resolver.resolve(host({ ...row, port: 2205, username: "edited", host: "other.example", identityFile: undefined }));
    expect(result.host).toMatchObject({ host: "other.example", port: 2205, username: "edited", identityFile: path.join(dir, "id_edited") });
    expect(result.hostKeyAlias).toBe("prod-trust");
    expect(result.strictHostKeyChecking).toBe("yes");
    expect(result.userKnownHostsFiles).toEqual([path.join(dir, "known_other.example"), path.join(dir, "known secondary")]);
    expect(result.globalKnownHostsFiles).toEqual([]);
  });
  it("keeps disabled, custom and inherited trust sources distinct and carries accept-new", async () => {
    save("Host a\n UserKnownHostsFile none\n GlobalKnownHostsFile ~/.ssh/system\n StrictHostKeyChecking accept-new\nHost b\n StrictHostKeyChecking no");
    const [a, b] = await resolver.list();
    const first = await resolver.resolve(host(a));
    expect(first.userKnownHostsFiles).toEqual([]);
    expect(first.globalKnownHostsFiles).toEqual([path.join(dir, "system")]);
    expect(first.strictHostKeyChecking).toBe("accept-new");
    const second = await resolver.resolve(host(b));
    expect(second.userKnownHostsFiles).toBeUndefined();
    expect(second.globalKnownHostsFiles).toBeUndefined();
    expect(second.strictHostKeyChecking).toBe("no");
    save("Host a\n UserKnownHostsFile none ~/.ssh/extra");
    await expect(resolver.resolve(host(a))).rejects.toThrow("none");
  });
  it("caps alias count and rejects deeply nested configurations", async () => {
    save(Array.from({ length: 112 }, (_, i) => "Host n" + i).join("\n"));
    expect(await resolver.list()).toHaveLength(100);
    save("Include file_1");
    for (let i = 1; i <= 33; i++) save("Include file_" + (i + 1), "file_" + i);
    await expect(resolver.list()).rejects.toThrow("限制");
  });
  it("does not replace a malformed port with the default", async () => {
    save("Host bad\n Port 67890\nHost good\n Port 22");
    expect(await resolver.list()).toMatchObject([{ configHost: "bad", warning: expect.any(String) }, { configHost: "good", port: 22 }]);
  });
  it("refuses stale imported aliases even if a wildcard survives", async () => {
    save("Host importable\n HostName first.example\nHost *\n User generic");
    const [entry] = await resolver.list();
    save("Host other\n HostName other.example\nHost *\n User generic");
    await expect(resolver.resolve(host(entry))).rejects.toThrow("别名");
  });
  it("applies a conditional Include only to matching aliases", async () => {
    save("Host source target\n User dev\nHost source\n Include specific.conf\nHost *\n Port 22");
    save("Port 2121", "specific.conf");
    expect((await resolver.list()).map(h => h.port)).toEqual([2121, 22]);
  });
});
