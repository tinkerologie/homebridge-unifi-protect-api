---
status: accepted
---

# Modern-only iOS 27 CameraController (WebRTC and HKSV3)

Homebridge 2.6.0 and HAP-NodeJS 2.4.0 introduce the modern `CameraController` (`cameraCapabilities`), which handles multi-tier HEVC + Opus live streaming, WebRTC away-from-home views, multi-viewer stream sharing, HKSV3 prebuffering and clip uploads, and multi-sensor doorbells (`MAIN` + `PACKAGE`) inside HAP-NodeJS. Because UniFi Protect cameras natively stream HEVC across three substreams and this plugin targets the latest Homebridge (`^2.6.0`) and iOS 27+, we will go **modern-only** (releasing as semver `2.0.0`) and delete the legacy SRTP/UDP/HKSV1 stack (~1,800 lines across `streaming.ts`, `recording.ts`, and `fmp4.ts`).

## Considered Options

- **Modern-only iOS 27 `CameraController` (chosen):** Enables zero-transcode HEVC remuxing (`-c:v copy`) for native HEVC Protect cameras (with probed HEVC encoding fallback for H.264 cameras), native WebRTC away views, native multi-sensor Package Lens on one Doorbell accessory, unconditional `PlatformAccessory.replaceController()`, and removes ~1,800 lines of custom SRTP, UDP port, and prebuffer code.
- **Dual-form (`legacy` + `modern`):** Doubles camera surface area, forces retaining legacy SRTP/prebuffer code alongside `cameraCapabilities`, and adds form-switching edge cases for pre-iOS 27 homes we do not target.
- **Classic `CameraController` only:** Preserves pre-iOS 27 compatibility but forgoes HEVC passthrough, WebRTC remote viewing, native multi-sensor doorbells, and HKSV3.

## Consequences

- Requires Homebridge `^2.6.0`, Node `^22.20.0 || ^24 || ^26`, and Apple Home hubs on iOS 27+.
- Modern-form cameras default to on-demand HKSV3 recording (`prebuffer: false`) so WebRTC away views work with zero idle stream load, upgrading to buffered recording (`prebuffer: true`) when the user enables HKSV prebuffering.
