import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  allowSessionOrigin,
  checkHostDnsRebinding,
  classifyIpOrHostname,
  clearSecurityBlockEvents,
  evaluateUrlSecurity,
  isSensitiveUploadFilename,
  matchesDomainPattern,
  parseIPv4Tuple,
  validateUploadFilePaths,
} from "./security-guard.js";

describe("security-guard", () => {
  afterEach(() => {
    clearSecurityBlockEvents();
  });

  describe("IP normalization & classification", () => {
    it("parses obfuscated IPv4 literals (decimal, octal, hex, shortened)", () => {
      expect(parseIPv4Tuple("2852039166")).toEqual([169, 254, 169, 254]);
      expect(parseIPv4Tuple("0177.0.0.1")).toEqual([127, 0, 0, 1]);
      expect(parseIPv4Tuple("0x7f000001")).toEqual([127, 0, 0, 1]);
      expect(parseIPv4Tuple("127.1")).toEqual([127, 0, 0, 1]);
    });

    it("classifies cloud metadata, link-local, loopback, LAN, and public hosts", () => {
      expect(classifyIpOrHostname("169.254.169.254")).toBe("metadata");
      expect(classifyIpOrHostname("2852039166")).toBe("metadata");
      expect(classifyIpOrHostname("100.100.100.200")).toBe("metadata");
      expect(classifyIpOrHostname("metadata.google.internal")).toBe("metadata");
      expect(classifyIpOrHostname("fd00:ec2::254")).toBe("metadata");
      expect(classifyIpOrHostname("::ffff:169.254.169.254")).toBe("metadata");
      expect(classifyIpOrHostname("fe80::1")).toBe("link_local");
      expect(classifyIpOrHostname("127.0.0.1")).toBe("loopback");
      expect(classifyIpOrHostname("::1")).toBe("loopback");
      expect(classifyIpOrHostname("localhost")).toBe("loopback");
      expect(classifyIpOrHostname("192.168.1.20")).toBe("private_lan");
      expect(classifyIpOrHostname("10.0.0.5")).toBe("private_lan");
      expect(classifyIpOrHostname("172.16.0.1")).toBe("private_lan");
      expect(classifyIpOrHostname("example.com")).toBe("public");
    });
  });

  describe("evaluateUrlSecurity", () => {
    const base = {
      partition: "persist:haoagent-browser-default",
      protectedPorts: [18790, 18791],
    };

    it("hard-blocks file:// for Bot navigation and only allows preview mode inside workspaceRoot", () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hao-sec-"));
      const insideFile = path.join(tmpRoot, "index.html");
      fs.writeFileSync(insideFile, "<h1>hi</h1>");
      const outsideFile = path.join(os.tmpdir(), "hao-sec-outside.html");
      fs.writeFileSync(outsideFile, "<h1>secret</h1>");
      try {
        expect(
          evaluateUrlSecurity({ ...base, url: `file://${insideFile}`, caller: "agent", isTopLevel: true }).allowed
        ).toBe(false);
        expect(
          evaluateUrlSecurity({
            ...base,
            url: `file://${insideFile}`,
            caller: "user",
            previewMode: true,
            workspaceRoots: [tmpRoot],
            isTopLevel: true,
          }).allowed
        ).toBe(true);
        expect(
          evaluateUrlSecurity({
            ...base,
            url: `file://${outsideFile}`,
            caller: "user",
            previewMode: true,
            workspaceRoots: [tmpRoot],
            isTopLevel: true,
          }).allowed
        ).toBe(false);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
        fs.rmSync(outsideFile, { force: true });
      }
    });

    it("hard-blocks haoAgent internal ports and cloud metadata even in permissive mode", () => {
      const permissive = {
        networkPolicy: "permissive" as const,
        requireApprovalForEval: false,
        uploadWorkspaceGuard: true,
        blockedDomains: [],
        sensitiveDomains: [],
      };
      expect(
        evaluateUrlSecurity({
          ...base,
          url: "http://127.0.0.1:18790/api/v1/settings",
          guard: permissive,
        })
      ).toMatchObject({ allowed: false, rule: "internal_port" });
      expect(
        evaluateUrlSecurity({
          ...base,
          url: "http://[::1]:18790/api/v1/health",
          guard: permissive,
        })
      ).toMatchObject({ allowed: false, rule: "internal_port" });
      expect(
        evaluateUrlSecurity({
          ...base,
          url: "http://169.254.169.254/latest/meta-data/",
          guard: permissive,
        })
      ).toMatchObject({ allowed: false, rule: "cloud_metadata" });
      expect(
        evaluateUrlSecurity({
          ...base,
          url: "http://2852039166/",
          guard: permissive,
        })
      ).toMatchObject({ allowed: false, rule: "cloud_metadata" });
    });

    it("blocks public page -> loopback subresource (PNA) while allowing top-level localhost dev server", () => {
      expect(
        evaluateUrlSecurity({
          ...base,
          url: "http://127.0.0.1:3000/api",
          initiator: "https://attacker.example",
          isTopLevel: false,
        })
      ).toMatchObject({ allowed: false, rule: "pna_private_network", canRequestAllow: true });

      expect(
        evaluateUrlSecurity({
          ...base,
          url: "http://localhost:3000/",
          caller: "agent",
          isTopLevel: true,
        }).allowed
      ).toBe(true);
    });

    it("requires approval for LAN host in balanced mode and allows after session grant", () => {
      const part = "persist:haoagent-browser-test-lan";
      expect(
        evaluateUrlSecurity({
          ...base,
          partition: part,
          url: "http://192.168.1.50:8080/",
          caller: "agent",
          isTopLevel: true,
        })
      ).toMatchObject({ allowed: false, rule: "lan_approval_required" });

      expect(allowSessionOrigin(part, "http://192.168.1.50:8080")).toBe(true);
      expect(
        evaluateUrlSecurity({
          ...base,
          partition: part,
          url: "http://192.168.1.50:8080/dashboard",
          caller: "agent",
          isTopLevel: true,
        }).allowed
      ).toBe(true);
    });

    it("enforces blockedDomains wildcard matching", () => {
      expect(matchesDomainPattern("https://api.corp.internal/x", ["*.corp.internal"])).toBe("*.corp.internal");
      expect(matchesDomainPattern("https://github.com/settings/tokens", ["github.com/settings"])).toBe(
        "github.com/settings"
      );
      expect(matchesDomainPattern("https://github.com/settings-overview", ["github.com/settings"])).toBeNull();
      expect(
        evaluateUrlSecurity({
          ...base,
          url: "https://admin.corp.internal/",
          guard: {
            networkPolicy: "balanced",
            requireApprovalForEval: false,
            uploadWorkspaceGuard: true,
            blockedDomains: ["*.corp.internal"],
            sensitiveDomains: [],
          },
        })
      ).toMatchObject({ allowed: false, rule: "blocked_domain" });
    });

    it("blocks DNS names resolving to internal protected ports", async () => {
      const dns = await import("node:dns/promises");
      const spy = (await import("vitest")).vi
        .spyOn(dns.default, "lookup")
        .mockResolvedValue([{ address: "127.0.0.1", family: 4 }] as any);
      try {
        await expect(checkHostDnsRebinding("http://rebind.example:18790/api/v1/health", [18790])).resolves.toMatchObject({
          allowed: false,
          rule: "internal_port",
        });
        await expect(checkHostDnsRebinding("http://rebind.example:3000/", [18790])).resolves.toMatchObject({
          allowed: true,
        });
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe("upload file validation", () => {
    it("blocks sensitive filenames and flags outside-workspace files", () => {
      expect(isSensitiveUploadFilename("/app/.env")).toBe(true);
      expect(isSensitiveUploadFilename("/home/user/.ssh/id_rsa")).toBe(true);
      expect(isSensitiveUploadFilename("/repo/server.key")).toBe(true);
      expect(isSensitiveUploadFilename("/repo/.git/config")).toBe(true);
      expect(isSensitiveUploadFilename("/repo/README.md")).toBe(false);

      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hao-up-"));
      const okFile = path.join(tmpRoot, "photo.png");
      const envFile = path.join(tmpRoot, ".env.local");
      const outside = path.join(os.tmpdir(), "hao-up-out.txt");
      fs.writeFileSync(okFile, "png");
      fs.writeFileSync(envFile, "SECRET=1");
      fs.writeFileSync(outside, "txt");
      try {
        const res = validateUploadFilePaths([okFile, envFile, outside], [tmpRoot]);
        expect(res.allowed).toHaveLength(1);
        expect(res.blockedSensitive).toEqual([envFile]);
        expect(res.outsideWorkspace).toEqual([outside]);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
        fs.rmSync(outside, { force: true });
      }
    });
  });
});
