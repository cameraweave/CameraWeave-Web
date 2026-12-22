# Changelog

## 1.4.0 — 2026-12-21

- Switch a phone camera's lens zoom (for example 0.5× / 1× / 2×) from the camera page. The steps come from the phone's own lenses; cameras that don't report them show no buttons.

## 1.3.8 — 2026-12-17

- Camera cards: the name stays on one line (ending in "…" when too long), so cards in a row are the same height; the address, a red "● REC" while the camera records, and the battery sit on the line below.
- The camera page no longer shows the live ISO/shutter readout under the ISO control.

## 1.3.7 — 2026-12-15

- Simpler battery icon: the percentage is written inside the battery when the camera is unplugged (red at 20 % or less); while charging it shows a green battery with a bolt.

## 1.3.6 — 2026-12-15

- Each camera's battery shows as a small icon with its level on the camera cards and the camera page, with a bolt while charging (cameras on iPhone 1.5.5 (101), Android 0.11.17, or a Mac with a battery).

## 1.3.5 — 2026-12-12

- The listen Volume slider only shows while Listen is on.

## 1.3.4 — 2026-12-07

- The talk-back slider is now called Camera volume, and the camera follows it live while you drag instead of only after you let go. It no longer jumps back to the old value right after release.

## 1.3.3 — 2026-12-07

- Set how loud your voice plays on the camera: a Talk-back volume slider (25–250 %) appears under Hold to talk when the camera allows talk-back and remote controls. It changes the camera's own setting, so every viewer sees the same value. Needs a camera app that reports it (iPhone, Mac and Android builds from 2026-12-07 on).

## 1.3.2 — 2026-12-07

- The project moved to github.com/cameraweave/CameraWeave-Web. Images are now published as `ghcr.io/cameraweave/cameraweave-web`; change the `image:` line in your Compose file to keep getting updates.

## 1.3.1 — 2026-12-07

- Set the listening volume with a slider under Listen. The browser remembers it.

## 1.3.0 — 2026-12-06

- Listen to a camera and hold to talk back from the single-camera view. Both directions stay off until they are switched on in the camera app, and only one viewer can talk at a time.
- Talking needs a microphone, which browsers only allow over HTTPS or on localhost. On plain HTTP the viewer can still listen.
- Audio uses its own WebRTC connection straight to the camera; the Docker server relays the offer, the talk request and the release, as it does for video.

## 1.2.0 — 2026-12-04

- Play all visible camera previews in a scrolling grid. Opening a camera, hiding the tab or scrolling a preview offscreen releases its unused connections.
- Stream legacy MJPEG previews over WebSockets at up to three frames per second per visible camera. HEVC cameras continue to use WebRTC.

## 1.1.0 — 2026-12-03

- Choose a lens, resolution and frame rate from the camera’s reported capabilities. The viewer confirms changes by reading them back from the camera.
- Watch 4K HEVC video over WebRTC in the grid or single-camera view. Unsupported browsers display a playback message without switching codecs or reducing the camera resolution.
- WebRTC signaling goes through the Docker server. Media travels directly between the browser and camera over the LAN or VPN.

## 1.0.2 — 2026-11-05

- Rebrand as CameraWeave Web, matching CameraWeave and CameraWeave Viewer.
- Preserve existing camera storage, cookies, control headers, Compose volumes and GHCR coordinates for upgrades.
- Update product guidance and project website to https://cameraweave.com.

## 1.0.0 — 2026-09-27

- Self-hosted responsive web viewer with up to four simultaneous live cameras and pagination for additional saved cameras.
- Single-camera view with unified quality, frame-rate and automatic/manual ISO controls.
- Shared-owner password login, expiring sessions, same-origin controls, exact camera-host allowlist and no camera redirects.
- Node.js and Docker Compose deployment, private-network/VPS connection guide, MIT license.
- Validated with HTTP integration tests; browser checks at desktop and 390px width; real CamWeave BrowserServer protocol ISO readback; Docker build/start/login smoke test. Physical VPN/VPS network configurations depend on the operator's deployment and were not provisioned by these tests.
