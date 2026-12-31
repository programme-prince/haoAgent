import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import ssh2 from "ssh2";
import {
  buildAuthorizedKeysCommand,
  generateIdentityKey,
  publicKeyFromIdentityFile,
  removeGeneratedKey,
} from "./ssh-key-deploy.js";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "hao-key-deploy-")); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("SSH key deployment helpers", () => {
  it("generates a new ed25519 key under ~/.ssh without overwriting existing files", () => {
    const first = generateIdentityKey(home, "Lab Box");
    expect(first.generated).toBe(true);
    expect(first.identityFile).toBe(join(home, ".ssh", "id_ed25519_haoagent_Lab_Box"));
    const parsed = ssh2.utils.parseKey(readFileSync(first.identityFile));
    if (parsed instanceof Error) throw parsed;
    expect(parsed.isPrivateKey()).toBe(true);
    expect(parsed.type).toBe("ssh-ed25519");
    expect(parsed.getPublicSSH().toString("base64")).toBe(first.publicKeyBlob);
    expect(first.publicKeyLine).toBe(`ssh-ed25519 ${first.publicKeyBlob} haoagent`);
    if (process.platform !== "win32") expect(statSync(first.identityFile).mode & 0o777).toBe(0o600);

    const second = generateIdentityKey(home, "Lab Box");
    expect(second.identityFile).toBe(join(home, ".ssh", "id_ed25519_haoagent_Lab_Box_2"));
    expect(readFileSync(first.identityFile, "utf8")).not.toBe(readFileSync(second.identityFile, "utf8"));
    removeGeneratedKey(second.identityFile);
  });

  it("trims leading/trailing [._-] edge chars from the key slug", () => {
    expect(generateIdentityKey(home, "---Lab.Box---").identityFile).toBe(
      join(home, ".ssh", "id_ed25519_haoagent_Lab.Box")
    );
    expect(generateIdentityKey(home, "___x___").identityFile).toBe(
      join(home, ".ssh", "id_ed25519_haoagent_x")
    );
    expect(generateIdentityKey(home, "..foo_bar--").identityFile).toBe(
      join(home, ".ssh", "id_ed25519_haoagent_foo_bar")
    );
    // Interior runs are preserved (only edges trimmed), and the slug is length-capped.
    expect(generateIdentityKey(home, "a..b__c").identityFile).toBe(
      join(home, ".ssh", "id_ed25519_haoagent_a..b__c")
    );
  });

  it("slugifies a pathological hint with long interior dash runs in linear time", () => {
    // Interior `-` run bounded by non-trim chars triggers O(N^2) backtracking on
    // the legacy `/^[._-]+|[._-]+$/g` (~11s at 100k), but the linear trim is instant.
    const hint = `x${"-".repeat(100_000)}x`;
    const t0 = Date.now();
    const material = generateIdentityKey(home, hint);
    // Slug = trimmed hint sliced to 48 chars: leading `x` + 47 interior dashes
    // (the trailing `x` sits beyond the 48-char cap).
    expect(material.identityFile).toBe(
      join(home, ".ssh", `id_ed25519_haoagent_x${"-".repeat(47)}`)
    );
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("derives the public key from an existing private key and requires the passphrase when encrypted", async () => {
    const generated = generateIdentityKey(home, "existing");
    const derived = await publicKeyFromIdentityFile(generated.identityFile);
    expect(derived).toEqual({ publicKeyLine: generated.publicKeyLine, publicKeyBlob: generated.publicKeyBlob });

    const passphrase = "correct horse";
    const encrypted = ssh2.utils.generateKeyPairSync("ed25519", { cipher: "aes256-ctr", passphrase });
    const encryptedFile = join(home, "encrypted_key");
    writeFileSync(encryptedFile, encrypted.private, { mode: 0o600 });
    await expect(publicKeyFromIdentityFile(encryptedFile)).rejects.toThrow("私钥已加密");
    await expect(publicKeyFromIdentityFile(encryptedFile, "wrong")).rejects.toThrow("无法读取私钥");
    const withPass = await publicKeyFromIdentityFile(encryptedFile, passphrase);
    expect(withPass.publicKeyLine).toBe(`ssh-ed25519 ${encrypted.public.split(" ")[1]} haoagent`);

    const publicOnly = join(home, "public_key.pub");
    writeFileSync(publicOnly, encrypted.public);
    await expect(publicKeyFromIdentityFile(publicOnly)).rejects.toThrow("请选择私钥文件");
  });

  it("builds a safely quoted, idempotent authorized_keys install command", () => {
    const blob = "AAAAC3NzaC1lZDI1NTE5AAAAIExample";
    const line = `ssh-ed25519 ${blob} haoagent`;
    const command = buildAuthorizedKeysCommand(line, blob);
    expect(command).toContain("mkdir -p \"$HOME/.ssh\"");
    expect(command).toContain("chmod 700 \"$HOME/.ssh\"");
    expect(command).toContain("chmod 600 \"$HOME/.ssh/authorized_keys\"");
    expect(command).toContain(`grep -qF -- '${blob}' "$HOME/.ssh/authorized_keys"`);
    expect(command).toContain(`printf '%s\\n' '${line}' >> "$HOME/.ssh/authorized_keys"`);
    expect(() => buildAuthorizedKeysCommand(line + "\nrm -rf /", blob)).toThrow("公钥格式无效");
    expect(() => buildAuthorizedKeysCommand(line, "other-bytes")).toThrow("公钥内容不匹配");
  });
});
