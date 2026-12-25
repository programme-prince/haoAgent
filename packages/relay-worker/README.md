# haoAgent Self-Hosted E2E Relay Worker

Zero-knowledge stateless relay for Cloudflare Workers. All payloads are encrypted end-to-end on the desktop and mobile PWA using `ECDH P-256 + HKDF-SHA256 + AES-256-GCM` (`@haoagent/shared` `relay-e2e/crypto.ts`).

## Deploy
```bash
cd packages/relay-worker
npx wrangler deploy
```

No messages or keys are persisted on the worker.
