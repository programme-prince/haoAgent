export type E2eJsonWebKey = {
  kty?: string;
  crv?: string;
  x?: string;
  y?: string;
  d?: string;
  key_ops?: string[];
  ext?: boolean;
  [key: string]: unknown;
};

export type E2eCryptoKey = Parameters<typeof globalThis.crypto.subtle.encrypt>[1];

export interface E2eKeyPair {
  publicKeyJwk: E2eJsonWebKey;
  privateKey: E2eCryptoKey;
}

export interface E2eEncryptedEnvelope {
  v: 1;
  iv: string;
  ct: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + CHUNK_SIZE)));
  }
  return btoa(parts.join(""));
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const buffer = new ArrayBuffer(binary.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const buffer = new ArrayBuffer(length);
  const out = new Uint8Array(buffer);
  crypto.getRandomValues(out);
  return out;
}

/**
 * Generates an ephemeral ECDH P-256 keypair for a remote-relay handshake.
 */
export async function generateE2eKeyPair(): Promise<E2eKeyPair> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );
  const publicKeyJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as E2eJsonWebKey;
  return { publicKeyJwk, privateKey: pair.privateKey };
}

/**
 * Derives a bidirectional AES-256-GCM session key using ECDH P-256 + HKDF-SHA256
 * salted with the user's pairing code so stateless relays never see plaintext.
 */
export async function deriveE2eSessionKey(params: {
  ownPrivateKey: E2eCryptoKey;
  peerPublicKeyJwk: E2eJsonWebKey;
  pairingCode: string;
  nonce: string;
}): Promise<E2eCryptoKey> {
  const jwk = params.peerPublicKeyJwk;
  if (!jwk || jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.d === "string") {
    throw new Error("Invalid peer ECDH P-256 public key JWK");
  }
  const normalizedCode = params.pairingCode.trim().toUpperCase();
  if (!normalizedCode || !params.nonce) {
    throw new Error("pairingCode and nonce are required");
  }
  const peerKey = await crypto.subtle.importKey(
    "jwk",
    jwk as unknown as Parameters<typeof globalThis.crypto.subtle.importKey>[1] & { kty?: string },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );
  const sharedBits = await crypto.subtle.deriveBits(
    { name: "ECDH", public: peerKey },
    params.ownPrivateKey,
    256
  );
  const hkdfBase = await crypto.subtle.importKey("raw", sharedBits, "HKDF", false, ["deriveKey"]);
  const encoder = new TextEncoder();
  const salt = encoder.encode(JSON.stringify(["haoagent-relay-v1", normalizedCode, params.nonce]));
  const info = encoder.encode("haoagent-e2e-aes-256-gcm");
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info },
    hkdfBase,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

/**
 * Encrypts a UTF-8 JSON payload into a base64 AES-256-GCM envelope.
 */
export async function encryptE2ePayload(
  key: E2eCryptoKey,
  plaintext: string
): Promise<E2eEncryptedEnvelope> {
  const iv = randomBytes(12);
  const encoded = new TextEncoder().encode(plaintext);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded);
  return {
    v: 1,
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(ciphertext)),
  };
}

/**
 * Decrypts a base64 AES-256-GCM envelope back to its UTF-8 string.
 */
export async function decryptE2ePayload(
  key: E2eCryptoKey,
  envelope: E2eEncryptedEnvelope
): Promise<string> {
  if (!envelope || typeof envelope !== "object" || envelope.v !== 1) {
    throw new Error(`Unsupported E2E envelope version: ${String(envelope?.v)}`);
  }
  if (typeof envelope.iv !== "string" || typeof envelope.ct !== "string") {
    throw new Error("Invalid E2E envelope payload");
  }
  const iv = base64ToBytes(envelope.iv);
  if (iv.byteLength !== 12) {
    throw new Error(`Invalid AES-GCM IV length: ${iv.byteLength}`);
  }
  const ct = base64ToBytes(envelope.ct);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
  return new TextDecoder().decode(plain);
}

/**
 * Generates a short human-friendly 8-character pairing code (avoids ambiguous chars).
 */
export function generatePairingCode(): string {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const bytes = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += alphabet[bytes[i] % alphabet.length];
    if (i === 3) out += "-";
  }
  return out;
}
