import { describe, expect, it } from "vitest";
import {
  decryptE2ePayload,
  deriveE2eSessionKey,
  encryptE2ePayload,
  generateE2eKeyPair,
  generatePairingCode,
} from "./crypto.js";

describe("relay-e2e/crypto", () => {
  it("establishes matching AES-256-GCM keys and rejects wrong pairing codes", async () => {
    const mobile = await generateE2eKeyPair();
    const desktop = await generateE2eKeyPair();
    const pairingCode = generatePairingCode();
    const nonce = "nonce_abc123";

    const mobileKey = await deriveE2eSessionKey({
      ownPrivateKey: mobile.privateKey,
      peerPublicKeyJwk: desktop.publicKeyJwk,
      pairingCode,
      nonce,
    });
    const desktopKey = await deriveE2eSessionKey({
      ownPrivateKey: desktop.privateKey,
      peerPublicKeyJwk: mobile.publicKeyJwk,
      pairingCode,
      nonce,
    });
    const wrongKey = await deriveE2eSessionKey({
      ownPrivateKey: desktop.privateKey,
      peerPublicKeyJwk: mobile.publicKeyJwk,
      pairingCode: "WRONG-CODE",
      nonce,
    });

    const env = await encryptE2ePayload(mobileKey, JSON.stringify({ cmd: "approve", id: "apr_1" }));
    expect(env.ct).not.toContain("approve");
    expect(JSON.parse(await decryptE2ePayload(desktopKey, env))).toEqual({
      cmd: "approve",
      id: "apr_1",
    });
    await expect(decryptE2ePayload(wrongKey, env)).rejects.toThrow();
  });
});
