# BigView VSS Real-Time RGB MoCap and 3D Integration Demo

[简体中文](README.md) · **English** · [Gitee repository](https://gitee.com/bigviewcloud-open/vss-realtime-RGBMocap)

**RGB motion capture (RGB MoCap)** estimates human movement from ordinary color video. This demo pulls live video from **BigView VSS** (Video Streaming Service) and runs **MediaPipe Pose Landmarker Full** in the browser to estimate 33 body landmarks per detected person. You can view multiple skeletons, export 3D landmarks, drive characters in a 3D office, and steer an entrance PTZ camera toward activity or a selected person.

**Use VSS as a single point of integration for your video sources.** When a site has cameras and network video recorders (NVRs) from different vendors, or uses several streaming protocols, your application can work with one device catalog, streaming API, and player SDK. The same pose estimation and 3D rendering pipeline can serve new cameras as you expand the installation. [BigView digital twins and video integration](https://www.bigviewcloud.com/h-col-153.html)

## What VSS provides

![BigView VSS product overview showing video preview, resource management, multi-protocol ingest, and API access](docs/images/en/vss-product-introduction.png)

The product screenshot shows video preview and resource management in VSS, alongside its support for multiple ingest protocols, playback, distribution, and API access. The motion capture demo uses the device catalog and live streaming API to turn video from existing cameras into skeletons and animated 3D characters.

| VSS capability | Why it matters |
| --- | --- |
| **Ingest and manage live video** | Connect devices over RTSP or through a gateway configured for GB/T 28181, and select streams by device in the application. This lets you add video AI and 3D workflows to an existing camera installation. |
| **Distribute streams in formats that suit each application** | RTSP serves standard players and edge applications, RTMP connects to live broadcasting systems, and HLS supports web playback and distribution. WebRTC can be integrated for low-latency browser delivery. Supported ingest and output paths, codecs, and ports depend on the deployment. |
| **Provide one streaming interface for web applications** | The demo fetches the device catalog, creates a media session, and plays the live main stream over **WebSocket (WS/WSS)**. It keeps the session alive during playback and releases it when playback ends. |
| **Control PTZ cameras** | VSS reads and sets PTZ angles on supported devices. The demo uses camera activity and calibrated ground positions to select an angle preset or follow a person. |

VSS provides video and camera control. The browser decodes frames, estimates poses, maps and fuses positions, and renders the 3D scene. VSS can distribute the same source to other players or analytics applications using the protocols they support. To try VSS with your own cameras or video sources, use the Contact Us section of the BigView website and share your device types, streaming protocols, expected number of concurrent streams, and use case. [BigView website](https://www.bigviewcloud.com/)

## Features and screenshots

These screenshots show the sample office and characters with the interface labels translated into English. The Chinese names in parentheses match the controls in the running demo. Live VSS throughput is measured separately. [Performance benchmarks](#performance-benchmarks)

### 1. Extract skeleton data from live video

![Single-camera view showing skeleton overlays for three people, the selected person's 33 landmarks, and JSON export](docs/images/en/pose-landmarks.png)

The video shows a skeleton and an ID for each detected person. Select a person to inspect their 3D pose, visible joints, and inference status. A single-frame JSON export includes image landmarks, hip-centered 3D landmarks, and landmark confidence values for each person. Use it to drive a rig, analyze movement, or feed another application.

### 2. Track people across cameras in one 3D scene

![Four sample camera feeds and the 3D office share IDs for the three tracked characters](docs/images/en/office-multi-camera.png)

The camera feeds show skeletons from each viewpoint while the office model shows each person's position and pose. People 1 and 2 appear in multiple feeds, with one character each in the 3D scene. The scene, video overlays, and people list share session-scoped IDs, so you can match a character to the corresponding video. Select a person to focus on their character. The scene can hold the last known position through brief occlusions.

### 3. Calibrate video positions against the floor plan

![Floor calibration with numbered point pairs and yellow markers for the validation and projected points](docs/images/en/floor-calibration.png)

Match at least four ground points between a camera image and the floor plan. Spread the points around the area where people move. Use **Verify Ground Position** (校验落点) to compare a projected point with its known location on the plan using a point you kept out of the fit. When both feet have valid landmarks, the demo projects them onto the floor and uses their midpoint. It combines those measurements across cameras. Turn off **Require Valid Foot Landmarks** (要求有效脚点) to preview poses when ground positions are unavailable. The scene labels those positions as previews.

### 4. Aim an entrance PTZ camera at activity or follow a person

![Simulated PTZ view and pan, tilt, and zoom readouts beside the tracked person's marker on the floor plan](docs/images/en/entrance-ptz-follow.png)

Start detection on the multi-camera page, then open **Entrance PTZ Tracking** (入口球机追踪). The sample includes a simulated PTZ camera, four angle presets, and a preconfigured calibration.

- **Switch by camera** picks a preset based on detected activity and the number of people in each view. With automatic tracking off, you can select a preset or steer and zoom the camera manually.
- **Follow a person** converts the selected person's calibrated ground position into pan and tilt angles. The camera follows that position as it changes, pausing when the person is out of view or outside the calibrated area and resuming when the same track returns.

The screenshot shows person-following mode. The blue marker on the floor plan uses the same ID as the 3D character, and the video and angle readouts show how the simulated camera responds. Fixed cameras keep the broad view while a PTZ camera provides a closer look.

## Models and architecture

```mermaid
flowchart LR
  A["RGB cameras / NVRs / video sources"] --> B["BigView VSS<br/>Device catalog, live streaming, distribution"]
  B -->|WS / WSS| C["VSS Web Playback SDK"]
  C --> D["Browser Web Worker<br/>Multi-person pose inference"]
  D --> E["Skeleton overlays / JSON export"]
  D --> F["Floor calibration and cross-camera fusion"]
  F --> G["Three.js characters"]
  D -->|Camera activity| H["Entrance PTZ tracking"]
  F -->|Ground positions| H
  H -->|VSS PTZ control| B
```

| Role | Model or technology |
| --- | --- |
| Pose estimation | **MediaPipe Pose Landmarker Full, float16 v1** via `@mediapipe/tasks-vision 1.3.0`. Each detected person has 33 landmarks in image coordinates and in 3D coordinates relative to the midpoint of the hips. The browser worker tries the GPU delegate first and falls back to the CPU if initialization fails. [MediaPipe documentation](https://developers.google.com/edge/mediapipe/solutions/vision/pose_landmarker) |
| 3D characters | **Microsoft Rocketbox `Male_Adult_16`** converted to a rigged GLB. The demo animates the torso, neck, and limbs, and sizes the characters to about 1.68–1.77 m. The character asset retains its MIT license. [Source model](https://github.com/microsoft/Microsoft-Rocketbox/tree/0943055db6ec570bcef9f2c8b41c9e5467c808f9/Assets/Avatars/Adults/Male_Adult_16) · [Asset license](stage/assets/adult-character.LICENSE.md) |
| 3D environment | **Three.js 0.184.0** loads the sample office GLB, including desks, walkways, the entrance, and a meeting area. The calibrated floor position places each character on the X/Z plane, and the landmarks drive its pose. The office GLB is available from the preview page's download button. |

Each camera's pose model uses the person's hips as the origin of its 3D landmarks. To determine where someone is in the office, the demo uses the foot landmarks, scene scale, and camera calibration. Furniture occlusion, distant subjects, lens distortion, changes in camera angle, and timing differences between cameras can affect ground positioning and track association. For a live deployment, check the fit using additional ground points and walk through camera overlap areas.

For related work, toyxyz's RGB MoCap is a Windows tool for generating editable human animation from video. [toyxyz RGB MoCap](https://github.com/toyxyz/toyxyz_RGBMocap)

## Performance benchmarks

On December 9, 2026, each run sampled about 12 seconds of live VSS video over a local network. The test ran in Chrome on Windows with an AMD Ryzen 9 9900X and an NVIDIA GeForce RTX 5060 Ti. The pose worker reported using the GPU delegate.

| Test setup | Video and pose throughput | Worker latency per frame (P50 / P95) |
| --- | --- | --- |
| One 2048 × 1536 VSS main stream | 300 frames displayed, 300 processed, and 241 with valid skeletons. Video and inference both ran at about **25 FPS**. | **13.2 / 17.1 ms** |
| Four VSS main streams playing with pose detection enabled | 316 inference frames in about 12 seconds, averaging **6.6 FPS per stream**. | **24.1 / 47.3 ms** |

P50 is the median, and 95% of frames completed inference within the P95 time. The table measures time inside the pose worker. Video transport, decoding, pose fusion, and 3D rendering have separate costs. Playback uses the main stream, and inference frames are resized to a maximum width of 768 pixels. Camera feeds share two concurrent inference slots. The scheduler favors the least recently processed feed and takes its newest available frame to avoid a backlog. Hardware, the number of people in view, network conditions, and decoding support affect performance.

## Run the demo

Use Node.js 22 or later and a Chromium-based browser with WebGL support.

```bash
git clone https://github.com/bigviewcloud/vss-realtime-RGBMocap.git
cd vss-realtime-RGBMocap
npm ci
npm start
```

Open the [single-camera motion capture page](http://localhost:7790/) or the [multi-camera and 3D preview](http://localhost:7790/stage/?mode=multi). The demo starts in sample mode with virtual camera feeds and sample landmarks. After starting detection on the single-camera page, open **3D Character Preview** (三维角色预览) in the same browser to see the character move. The server listens on `0.0.0.0:7790` by default. For access over your local network, replace `localhost` with the host's IP address. Set `MOCAP_PORT` to change the port.

### Connect your own live VSS streams

1. Add your devices to VSS. You need a media service address that the browser can reach, a source ID, and access to the VSS Web Playback SDK.
2. Copy `vss.config.example.json` to `vss.config.json` and fill in `mediaServer`, `sourceGuid`, and the exact names from the device catalog. The single-camera page can select devices from the catalog. The multi-camera page uses the entries in `cameras`. Put only client-visible identifiers in this browser configuration. Your VSS deployment handles stream authorization. [Example configuration](vss.config.example.json)
3. Put the SDK in `vss-sdk/` or set `VSS_SDK_DIR` to the SDK directory. Include `webgl.js`, `common.js`, `hardware-decoder.js`, `bigview_player.js`, and their matching decoder files.
4. Run `npm run prepare:model` to download and verify the official MediaPipe model, then run `npm start`. The browser must be able to reach the VSS HTTP(S) media API and the WS/WSS address it returns. If the demo is served over HTTPS, use WSS and configure the media API to allow cross-origin requests from the demo site.
5. Replace the samples in `stage/assets/` with a GLB and a top-down plan of your site. Update the scale and origin in `sample-layout.mjs`, calibrate each live camera, and verify where the characters appear. Calibrations are saved in the browser for each video source.

The demo supports up to eight entries in `cameras`. Start with two overlapping views, verify their calibration, and then add more cameras. For a PTZ camera used for ground positioning, set a `groundPreset` with `pan`, `tilt`, and `zoom`. The demo applies its calibration when the reported camera angles and zoom match that preset.

### Connect a real PTZ camera

1. Set `entrance.name` to the device name in the VSS catalog and make sure the device can be controlled through VSS. The multi-camera page will show **Entrance PTZ Tracking** (入口球机追踪).
2. For camera switching, aim the PTZ camera at the area covered by each fixed camera. Store its `pan`, `tilt`, and `zoom` values in `entrance.presets`, keyed by the corresponding camera code in `cameras`.
3. For person following, calibrate the cameras that provide ground positions first. On the PTZ tracking page, open **Manual PTZ and Calibration** (手动云台和精调) and choose at least four points spread across the tracking area. Have a reference person stand at each point. Aim at the same height each time, select the ground point on the floor plan, and record the angles. Check the aim at an additional point before turning on automatic tracking.

The SDK, model weights, live video, and local connection settings are supplied through their respective setup channels. The motion capture screenshots and office model use sample data.
