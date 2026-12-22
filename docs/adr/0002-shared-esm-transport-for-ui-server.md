---
status: accepted
---

# Plain ESM shared host and TLS/HTTP helper under homebridge-ui/

`homebridge-ui/server.js` is executed directly by Homebridge Config UI X as plain ESM JavaScript without a build step, `package.json` ships only `config.schema.json`, `dist`, and `homebridge-ui`, and `vitest` runs directly against `src/*.ts` without requiring `npm run build` first. To eliminate host-validation, certificate-pinning, and request-timeout drift between `homebridge-ui/server.js` and `src/protect/`, shared helpers live as plain ESM `.js` with a matching `.d.ts` under `homebridge-ui/` so both `src/` and `homebridge-ui/server.js` import one source of truth with zero build-order coupling.

## Considered Options

- **Plain ESM `.js` + `.d.ts` under `homebridge-ui/` (chosen):** Shipped automatically in the npm package, runnable directly by Homebridge Config UI X, and importable by `src/` and `vitest` without building `dist/`.
- **Import from `../dist/protect/` in `server.js`:** Breaks `vitest` on a clean checkout unless `npm run build` runs first.
- **Compile `homebridge-ui/server.ts` during `npm run build`:** Adds a second build target and output directory for a single 300-line server file.
