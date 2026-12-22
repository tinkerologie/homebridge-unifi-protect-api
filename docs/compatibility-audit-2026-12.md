# Homebridge and UniFi Protect compatibility audit (December 2026)

Audit date: 22 December 2026. This audit updates the
[November 2026 audit](compatibility-audit-2026-11.md). The findings of the November audit
stay correct, except where this document gives different findings. Tracking issue: #85
(parent milestone #92).

## Homebridge 2.6, HAP-NodeJS 2.4, and Node.js 22.20+

[Homebridge 2.6.0](https://github.com/homebridge/homebridge/releases/tag/v2.6.0) ships
[HAP-NodeJS 2.4.0](https://github.com/homebridge/HAP-NodeJS/releases/tag/v2.4.0) and
declares Node.js `^22.20.0 || ^24 || ^26`. The plugin now declares:

- `engines.homebridge`: `^2.6.0`
- `engines.node`: `^22.20.0 || ^24 || ^26`
- `devDependencies.homebridge`: `^2.6.0`
- `dependencies.@homebridge/plugin-ui-utils`: `^2.3.1`

CI and the release workflow continue to test on Node.js `22.x`, `24.x`, and `26.x`.
`@types/node` stays on major version 22 so the compiler rejects Node.js APIs unavailable on
the lowest supported LTS release.

### HAP-NodeJS 2.4.0 camera and characteristic checks

HAP-NodeJS 2.4.0 introduces the modern iOS 27 `CameraController` capabilities API alongside
stricter checks on legacy camera controllers and services:

- **Union camera controller options.** `CameraControllerOptions` is now a discriminated union
  of `CameraControllerLegacyOptions | CameraControllerCapabilitiesOptions`. All current
  call sites compile cleanly against the union.
- **Optional recording fields and removed properties.** `RecordingManagement.options` and
  five `RecordingManagementState` fields are optional, and
  `RTPStreamManagement.setupEndpointsResponse` was removed. The plugin does not access any
  of these removed or optional internal fields.
- **Motion sensor linking on restored HKSV accessories.** HAP-NodeJS 2.4.0 owns all motion
  and occupancy sensor links on `CameraRecordingManagement` and unlinks any sensor not listed
  in `CameraControllerOptions.sensors` when an accessory is restored. The plugin now passes
  the existing subtyped `motion` `MotionSensor` service via `sensors: { motion }` when HKSV
  is enabled, keeping it linked across restarts without creating a duplicate `MotionSensor`.
- **Characteristic declaration warnings.** HAP-NodeJS 2.4.0 now surfaces previously silent
  characteristic declaration warnings. Verification against real `@homebridge/hap-nodejs@2.4.0`
  confirms zero warnings across camera, light, and chime services.
- **Modern multi-tier video sensors.** Every camera uses the modern `cameraCapabilities`
  controller with 3 HEVC Tiers for the `MAIN` video sensor and (when enabled on a supported
  doorbell) 3 view-only HEVC Tiers for the secondary `PACKAGE` video sensor on the same
  Bridged Accessory, passing strict HAP-NodeJS 2.4.0 capability validation with no legacy
  `prepareStream` or local UDP relay path.
- **HAP transport availability guard.** `UniFiProtectPlatform` now checks
  `api.isHapEnabled?.() !== false && !api.isHapExternalsOnly?.()` before starting. On bridges
  where HAP is disabled or set to `externalsOnly`, the plugin logs a warning and skips
  Console connections and Bridged Accessory registration.

## Deprecated API enforcement

`eslint.config.js` now enforces `ts/no-deprecated: 'error'` with type information across
`src/**/*.ts`, `test/**/*.ts`, and `homebridge-ui/**/*.js` (backed by `tsconfig.ui.json`).
Zero `@deprecated` Homebridge, HAP-NodeJS, Node.js, or `@homebridge/plugin-ui-utils` usages
remain across the repository.

## UniFi Protect Integration API 7.4.119

[developer.ui.com](https://developer.ui.com/protect/v7.4.119/gettingstarted) publishes
Protect 7.4.119. The
[OpenAPI specification](https://developer.ui.com/protect/v7.4.119/openapi.json) was
retrieved on 22 December 2026:

- Raw download SHA-256:
  `2126c05c89968e1ae49eac6d93b48b8ae5c57eccb5f6a9901baa7ce502014a76`.
- Normalized with two-space indentation as `spec/protect-7.4.119.openapi.json`, SHA-256:
  `6d9c4689d6c88ad56b2a9ae3b8385fdea139893642801bda68c53693ecc30d2c`.

Compared with 7.4.102, version 7.4.119 introduces zero breaking changes, zero removed
operations, and zero deprecated operations. Both existing WebSocket subscriptions
(`/v1/subscribe/devices` and `/v1/subscribe/events`) remain non-deprecated. Six schemas were
updated:

- `externalArmProfile`, `integrationExternalArmProfile`, and
  `integrationExternalArmProfilePartialWithReference`: added optional `arms_without_pin`
  and `skips_pin_lockout` booleans.
- `externalArmProfilePatch` and `externalArmProfileRequest`: added optional `pin_codes`
  (array of up to 50 `{ title, code }` 4-digit PIN objects, or `null`).
- `fobKeypadSettings`: added six required indicator fields (`armIndicatorEnabled`,
  `armIndicatorInterval`, `armIndicatorBrightness`, `nightIndicatorEnabled`,
  `nightIndicatorInterval`, `nightIndicatorBrightness`).

`src/protect/schemas.ts` was regenerated cleanly via `npm run gen:zod` with all 321 schemas.

## Architecture decision records and glossary

To anchor the v2.0.0 milestone (#92), this baseline adds:

- [GLOSSARY.md](../GLOSSARY.md): canonical domain language (`Console`, `Bridged Accessory`,
  `Package Lens`, `Substream`, `Tier`, `Write Grace`, `Console Trust`).
- [ADR-0001](adr/0001-modern-ios27-camera-controller.md): modern-only iOS 27
  `CameraController` architecture (WebRTC and HKSV3).
- [ADR-0002](adr/0002-shared-esm-transport-for-ui-server.md): plain-ESM shared host and
  TLS/HTTP helper under `homebridge-ui/`.

## TypeScript 7

TypeScript remains on `6.0.3` because `typescript-eslint` does not yet support TypeScript 7
([typescript-eslint#10940](https://github.com/typescript-eslint/typescript-eslint/issues/10940)).
