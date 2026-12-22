# Homebridge UniFi Protect API

Homebridge dynamic platform plugin bridging UniFi Protect consoles, cameras, sensors, lights, and chimes to HomeKit over the official Integration API.

## Language

**Console**:
The UniFi Protect appliance (such as a UDM-Pro, UNVR, or Cloud Key) reached over HTTPS and WebSockets using an Integration API key.
_Avoid_: NVR, controller, server

**Bridged Accessory**:
A HomeKit accessory registered by the plugin for an exposed Protect camera, light, or chime.
_Avoid_: device, endpoint

**Package Lens**:
A doorbell's downward-facing camera lens, published as a secondary `PACKAGE` video sensor on the doorbell's modern `CameraController`.
_Avoid_: secondary camera, package device

**Substream**:
One of a camera's RTSPS video streams provided by the Console (`high`, `medium`, `low`, or `package`).
_Avoid_: channel, quality tier

**Tier**:
A configured video encoding level (`HIGH`, `MEDIUM`, or `LOW`) offered by a camera's video sensor to HAP-NodeJS 2.4 for shared live viewing, WebRTC, and HKSV3 recording.
_Avoid_: stream profile, quality preset

**Write Grace**:
The ten-second window after a HomeKit write during which stale Console snapshots or updates do not overwrite the optimistic characteristic state.
_Avoid_: debounce window, cache override

**Console Trust**:
The trust-on-first-use (TOFU) pinned certificate fingerprint required before the plugin sends an API key to a Console.
_Avoid_: cert cache, TLS pin
