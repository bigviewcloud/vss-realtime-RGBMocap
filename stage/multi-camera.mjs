import settings from './settings.mjs'
import { listCameras, openCamera } from '../camera.mjs'
import { createPoseTracker, drawSkeleton, groundFeet, poseColors } from '../pose-tracker.mjs'
import { cameraPreset, locateCameraFeet, officeCameras } from './calibration.mjs'
import { createCameraFusion } from './camera-fusion.mjs'

const inferenceWidth = 768
const sampleIntervalMs = 120
const maxConcurrentInferences = 2
const cameraFrameWaitMs = 75
const previewTimeoutMs = 900
const regionTimeoutMs = 2400
const presetCheckMs = 2000
const sourceLabel = officeCameras.map(camera => camera.code).join('、')
let streamNumber = 0
function previewAnchor (landmarks) {
  for (const [left, right] of [[landmarks[23], landmarks[24]], [landmarks[11], landmarks[12]]]) {
    if (left.visibility >= 0.45 && right.visibility >= 0.45) {
      return { x: (left.x + right.x) / 2, y: (left.y + right.y) / 2 }
    }
  }
  return null
}

function matchesPreset (result, preset) {
  for (const value of [result?.ReturnValue, result?.Message]) {
    if (typeof value !== 'string') continue
    const angles = value.trim().split(/\s+/).map(Number)
    if (angles.length !== 3 || !angles.every(Number.isFinite) || !(angles[2] > 0)) continue
    const [pan, tilt, zoom] = angles
    const panError = Math.abs(((pan - preset.pan) % 360 + 540) % 360 - 180)
    return panError <= 0.4 && Math.abs(tilt - preset.tilt) <= 0.6 && Math.abs(zoom - preset.zoom) <= 0.05
  }
  return false
}

function aisleFeet (landmarks, feet) {
  const [left, right] = [landmarks[11], landmarks[12]]
  if (left.visibility < 0.6 || right.visibility < 0.6) return []
  const shoulder = { x: (left.x + right.x) / 2, y: (left.y + right.y) / 2 }
  // 这段狭窄走道常出现前后遮挡。只用与站立者肩部大致对齐的脚点。
  return feet.filter(foot => Math.abs(foot.u - shoulder.x) <= 0.11 && foot.v - shoulder.y >= 0.46)
}

function canSample (runs, run, timestamp) {
  if (!run.ready || run.busy || timestamp - run.submittedAt < sampleIntervalMs) return false
  let inFlight = 0
  for (const camera of runs.values()) {
    if (!camera.ready || camera.closed) continue
    if (camera.busy) inFlight++
    // 给较久未采样且仍在出画的机位优先权，等它的下一张新帧。
    else if (camera.submittedAt < run.submittedAt && timestamp - camera.videoAt <= cameraFrameWaitMs) return false
  }
  return inFlight < maxConcurrentInferences
}

function mountCameraOverlay (card, name) {
  const view = card.querySelector('.multi-video')
  const overlay = card.querySelector('.multi-video-skeleton')
  const context = overlay.getContext('2d')
  view.setAttribute('aria-label', `${name}实时画面`)
  let hasSkeleton = false

  return {
    view,
    draw (people, labels) {
      if (!hasSkeleton && !people.length) return
      hasSkeleton = Boolean(people.length)
      // 叠加层与视频使用相同画幅，竖屏缩放后的留边也一致。
      if (overlay.width !== view.width || overlay.height !== view.height) {
        overlay.width = view.width
        overlay.height = view.height
      }
      context.clearRect(0, 0, overlay.width, overlay.height)
      const units = Math.max(1, overlay.width / Math.max(1, view.clientWidth),
        overlay.height / Math.max(1, view.clientHeight))
      for (const person of people) {
        const actor = labels?.get(person.trackId)
        drawSkeleton(context, person.imageLandmarks, point => [
          point.x * overlay.width, point.y * overlay.height
        ], { color: actor?.color ?? person.color, lineWidth: 1.8 * units, pointSize: 1.4 * units,
          label: actor ? `#${actor.trackId}` : undefined, labelSize: Math.round(10 * units) })
      }
    }
  }
}

export function mountMultiCamera ({ getCalibration, openCalibration, requireFootPoints, onPose, onClear }) {
  const toggle = document.getElementById('multi-toggle')
  const grid = document.getElementById('multi-camera-grid')
  const errorText = document.getElementById('multi-error')
  const template = document.getElementById('multi-camera-card')
  const cards = new Map()
  const positions = new BroadcastChannel('mocap-office-positions')
  const streamPrefix = `office-${crypto.getRandomValues(new Uint32Array(2)).join('-')}`
  let watchingUntil = -Infinity
  let lastBackgroundDraw = -Infinity
  let active
  let closing

  function activeCalibration (name) {
    const profile = getCalibration(name)
    const run = active?.runs.get(name)
    return profile?.preset && !(run?.presetValidUntil > performance.now()) ? null : profile
  }

  function calibrationLabel (name) {
    const profile = getCalibration(name)
    const run = active?.runs.get(name)
    cards.get(name).calibration.textContent = cameraPreset(name) && run && !(run.presetValidUntil > performance.now())
      ? (run.presetMessage || '核验视角') : profile?.kind === 'manual' ? '已标定'
      : profile?.kind === 'sample' ? '示例标定' : profile ? '地面试标' : '待标定'
  }

  for (const { code, name, deviceName } of officeCameras) {
    const card = template.content.firstElementChild.cloneNode(true)
    card.dataset.camera = code
    card.querySelector('h3').textContent = name
    const overlay = mountCameraOverlay(card, name)
    const calibrate = card.querySelector('button')
    calibrate.addEventListener('click', () => openCalibration(name))
    cards.set(name, { deviceName, overlay, calibrate, status: card.querySelector('.status'), summary: card.querySelector('.multi-stats'),
      calibration: card.querySelector('.multi-profile'), card })
    calibrationLabel(name)
    grid.append(card)
  }

  function status (card, label, kind = 'pending') {
    card.status.dataset.state = kind
    if (card.status.textContent !== label) {
      card.status.textContent = label
      card.status.title = label
    }
  }

  function startCamera (session, camera, card) {
    const capture = document.createElement('canvas')
    const context = capture.getContext('2d', { alpha: false })
    const track = createPoseTracker()
    const { view } = card.overlay
    const run = { capture, observations: [], skeletons: [], labels: new Map(), submittedAt: -Infinity,
      videoAt: -Infinity, count: 0, videoFrames: 0 }
    session.runs.set(camera.name, run)
    const current = () => active === session && !run.closed
    async function checkPreset (ptz) {
      const preset = cameraPreset(camera.name)
      if (!current() || !preset) return
      const result = await ptz.read().catch(() => null)
      if (!current()) return
      const verified = matchesPreset(result, preset)
      run.presetValidUntil = verified ? performance.now() + presetCheckMs * 2 : 0
      run.presetMessage = result ? '视角已变化' : '视角未读回'
      if (!verified && run.observations.some(person => person.floor)) {
        run.observations = run.observations.map(person => ({ ...person, floor: null, quality: 0, orientation: null }))
        session.poseChanged = true
      }
      calibrationLabel(camera.name)
      run.presetTimer = setTimeout(() => checkPreset(ptz), presetCheckMs)
    }
    function fail (message) {
      if (!current()) return
      session.poseChanged ||= run.observations.length > 0
      releaseRun(run)
      status(card, message, 'error')
      card.calibrate.disabled = true
      card.overlay.draw([])
      card.summary.textContent = '检测中断'
      card.summary.removeAttribute('title')
    }

    try {


      function onResult (data) {
        if (!current()) return
        if (data.type === 'error') return fail(data.message)
        if (data.type === 'ready') {
          run.ready = true
          return
        }
        if (data.type !== 'result') return
        run.busy = false
        const now = performance.now()
        const samples = []
        if (now - data.timestampMs <= 380) {
          for (const [index, imageLandmarks] of data.landmarks.entries()) {
            const worldLandmarks = data.worldLandmarks[index]
            if (imageLandmarks?.length === 33 && worldLandmarks?.length === 33) {
              samples.push({ imageLandmarks, worldLandmarks })
            }
          }
        }
        const people = track(samples, data.timestampMs)
        run.skeletons = people
        run.skeletonAt = data.timestampMs
        run.previewAt = people.length ? data.timestampMs : undefined
        const profile = activeCalibration(camera.name)
        const previous = run.observations
        let visibleFeet = 0
        let located = 0
        run.observations = people.map(person => {
          const feet = groundFeet(person.imageLandmarks)
          if (feet.length) visibleFeet++
          const usableFeet = profile?.preset ? aisleFeet(person.imageLandmarks, feet) : feet
          const location = locateCameraFeet(profile, usableFeet, run.size)
          if (location) located++
          return {
            camera: camera.name, localId: person.trackId, at: data.timestampMs,
            floor: location?.floor ?? null, quality: location?.quality ?? 0, orientation: location?.orientation,
            overlapOnly: Boolean(profile?.preset),
            joints: person.worldLandmarks, anchor: previewAnchor(person.imageLandmarks)
          }
        })
        session.poseChanged ||= previous.length > 0 || people.length > 0
        if (now < watchingUntil && now - data.timestampMs < regionTimeoutMs) {
          // 区域追视只需要人体检出。精确姿态和脚点走各自更短的新鲜度判断。
          const count = data.landmarks.filter(pose => pose?.length === 33).length
          const elapsed = data.timestampMs - (run.region?.at ?? -Infinity)
          let motion = count && elapsed <= regionTimeoutMs ? (run.region?.motion || 0) * Math.exp(-elapsed / 560) : 0
          if (count && run.region?.count === 0) motion = Math.max(motion, 0.07)
          for (const person of run.observations) {
            const last = previous.find(item => item.localId === person.localId && data.timestampMs - item.at <= previewTimeoutMs)
            if (last?.anchor && person.anchor) motion = Math.max(motion,
              Math.hypot(person.anchor.x - last.anchor.x, person.anchor.y - last.anchor.y))
          }
          run.region = { at: data.timestampMs, count, motion }
        }
        card.card.dataset.inferences = String(++run.count)
        card.summary.textContent = `${samples.length} 人 · ${located} 人可定位`
        card.summary.title = `${visibleFeet} 人有可见脚点，${located} 人可投影到地面`
      }
      if (settings.mode === 'sample') run.ready = true
      else {
        run.worker = new Worker('/pose-worker.js')
        run.worker.onerror = () => fail('姿态推理线程启动失败')
        run.worker.onmessage = ({ data }) => onResult(data)
        run.worker.postMessage({ type: 'init', numPoses: poseColors.length })
      }
      run.closeCamera = openCamera(view, camera, {
        previewWidth: inferenceWidth,
        onStatus: message => { if (current()) status(card, message) },
        onError: fail,
        onPtzReady: cameraPreset(camera.name) ? checkPreset : undefined,
        onBackgroundRenderer: draw => { run.drawInBackground = draw },
        onFrame (timestamp, width, height, sample) {
          if (!current()) return
          run.videoAt = timestamp
          if (++run.videoFrames === 1) status(card, sample ? '示例' : '实时', 'live')
          if (!canSample(session.runs, run, timestamp)) return
          run.busy = true
          run.submittedAt = timestamp
          const scale = Math.min(1, inferenceWidth / width)
          const sampleWidth = Math.round(width * scale)
          const sampleHeight = Math.round(height * scale)
          if (capture.width !== sampleWidth || capture.height !== sampleHeight) {
            capture.width = sampleWidth
            capture.height = sampleHeight
          }
          // WebGL 画面必须在播放器出帧回调里复制，标定编辑器读取这个 2D 副本。
          context.drawImage(view, 0, 0, capture.width, capture.height)
          run.size = { width, height }
          card.calibrate.disabled = false
          if (sample) return onResult(sample)
          createImageBitmap(capture).then(image => {
            if (!current()) return image.close()
            run.worker.postMessage({ type: 'frame', timestampMs: timestamp, image }, [image])
          }).catch(() => fail('无法读取视频帧'))
        }
      })
    } catch (error) {
      fail(error.message)
    }
  }

  function releaseRun (run) {
    if (run.closed) return run.closed
    run.observations = []
    run.skeletons = []
    clearTimeout(run.presetTimer)
    run.worker?.terminate()
    run.closed = Promise.resolve(run.closeCamera?.())
    return run.closed
  }

  function paintOverlays (session, people) {
    const cameraLabels = new Map()
    for (const actor of people) {
      for (const { camera, localId, at } of actor.cameraTracks) {
        const run = session.runs.get(camera)
        if (run?.skeletonAt !== at) continue
        const labels = cameraLabels.get(camera) || new Map()
        labels.set(localId, actor)
        cameraLabels.set(camera, labels)
      }
    }
    for (const [name, run] of session.runs) {
      if (run.closed) continue
      const labels = cameraLabels.get(name) || new Map()
      const changed = labels.size !== run.labels.size || [...labels].some(([localId, actor]) =>
        actor.trackId !== run.labels.get(localId)?.trackId)
      if (!changed && run.paintedAt === run.skeletonAt) continue
      cards.get(name).overlay.draw(run.skeletons, labels)
      run.paintedAt = run.skeletonAt
      run.labels = labels
    }
  }

  function updatePoses (session, now) {
    if (session.poseChanged) {
      session.poseChanged = false
      const strict = requireFootPoints.checked
      const observations = [...session.runs.values()].flatMap(run => run.observations)
      const people = session.fuse(observations, now, strict)
      if (people.length) onPose({ type: 'pose', stream: session.stream, frame: ++session.frame,
        camera: sourceLabel, people, retiredTrackIds: [...session.retired] })
      paintOverlays(session, people)
      session.retired.clear()
      if (now < watchingUntil) {
        session.positionAt = now
        session.positions = people.filter(({ floor, positionHeld }) => floor && !positionHeld)
          .map(({ trackId, floor }) => ({ id: trackId, x: floor.x, z: floor.z, station: floor.station }))
      }
    }
    if (now >= watchingUntil || now - (session.publishedAt ?? -Infinity) < 120) return
    session.publishedAt = now
    const regions = []
    for (const [name, run] of session.runs) {
      if (run.closed || !run.region || now - run.region.at > regionTimeoutMs) continue
      regions.push({ code: cards.get(name).card.dataset.camera, count: run.region.count, motion: run.region.motion })
    }
    positions.postMessage({ type: 'positions', stream: session.stream, at: Date.now(),
      people: now - session.positionAt < 400 ? session.positions : [], regions })
  }

  positions.onmessage = ({ data }) => {
    if (data?.type !== 'watch') return
    const now = performance.now()
    watchingUntil = now + 1000
    if (!active || !document.hidden || now - lastBackgroundDraw < 38) return
    lastBackgroundDraw = now
    // 追踪页可见时继续推进后台视频和落点，不依赖三维页面的动画帧。
    for (const run of active.runs.values()) {
      if (!run.closed) run.drawInBackground?.()
    }
    updatePoses(active, now)
  }

  async function stop () {
    if (!active) return closing
    const session = active
    active = null
    positions.postMessage({ type: 'closed', stream: session.stream })
    session.controller.abort()
    clearInterval(session.timer)
    onClear()
    toggle.disabled = true
    for (const card of cards.values()) {
      card.calibrate.disabled = true
      status(card, '已停止')
      card.overlay.draw([])
      card.summary.textContent = '等待推理'
      card.summary.removeAttribute('title')
    }
    for (const name of cards.keys()) calibrationLabel(name)
    closing = Promise.allSettled([...session.runs.values()].map(releaseRun))
    await closing
    closing = null
    toggle.textContent = '开始多机位检测'
    toggle.disabled = false
  }

  async function start () {
    if (active || closing) return
    const retired = new Set()
    const forgetActor = id => retired.add(id)
    const session = active = { controller: new AbortController(), runs: new Map(), stream: `${streamPrefix}-${++streamNumber}`,
      fuse: createCameraFusion(forgetActor), forgetActor, retired, frame: 0, poseChanged: false, positionAt: -Infinity }
    toggle.textContent = '停止多机位检测'
    errorText.hidden = true
    for (const card of cards.values()) {
      status(card, '正在连接')
      card.card.dataset.inferences = '0'
      card.overlay.draw([])
      card.summary.textContent = '等待推理'
      card.summary.removeAttribute('title')
    }
    try {
      const cameras = [...(await listCameras(session.controller.signal)).values()]
      if (active !== session) return
      for (const [name, card] of cards) {
        const matches = cameras.filter(camera => camera.name === name || camera.name === card.deviceName)
        if (matches.length === 1) startCamera(session, { ...matches[0], name }, card)
        else status(card, matches.length ? '设备名重复' : '设备未找到', 'error')
      }
      session.timer = setInterval(() => {
        const now = performance.now()
        for (const [name, run] of session.runs) {
          if (!run.closed && run.previewAt !== undefined && now - run.previewAt > previewTimeoutMs) {
            run.previewAt = undefined
            run.skeletons = []
            run.observations = []
            run.labels.clear()
            session.poseChanged = true
            const card = cards.get(name)
            card.overlay.draw([])
            card.summary.textContent = '等待推理'
            card.summary.removeAttribute('title')
          }
        }
      }, 90)
    } catch (error) {
      if (active !== session) return
      await stop()
      errorText.textContent = error.message
      errorText.hidden = false
    }
  }

  toggle.addEventListener('click', () => active ? stop() : start())
  requireFootPoints.addEventListener('change', () => {
    if (active) active.poseChanged = true
  })
  window.addEventListener('pagehide', ({ persisted }) => {
    stop()
    if (!persisted) positions.close()
  })
  toggle.disabled = false

  return {
    activeCalibration,
    update (now) {
      const session = active
      if (!session) return
      // 同一绘制帧合并各机位最新的结果，检测返回后直接进入下一次绘制。
      updatePoses(session, now)
      if (!requireFootPoints.checked) return
      let locationStatus
      for (const [name, run] of session.runs) {
        if (run.closed || run.previewAt === undefined || now - run.previewAt > previewTimeoutMs) continue
        if (run.observations.some(observation => observation.floor)) return
        if (activeCalibration(name)) locationStatus = '等待有效脚点'
        else locationStatus ??= '等待机位标定'
      }
      return locationStatus
    },
    refreshCalibration (name) {
      calibrationLabel(name)
      const run = active?.runs.get(name)
      if (run) {
        run.observations = []
        active.fuse = createCameraFusion(active.forgetActor)
        active.retired.clear()
        positions.postMessage({ type: 'closed', stream: active.stream })
        active.stream = `${streamPrefix}-${++streamNumber}`
        active.positionAt = -Infinity
        active.poseChanged = true
      }
    },
    async requestImage (name, signal) {
      const run = active?.runs.get(name)
      if (!run?.size || run.closed) throw new Error('请先开始多机位检测并等待该路出画。')
      if (cameraPreset(name) && !(run.presetValidUntil > performance.now())) throw new Error('请将球机转到配置的标定视角。')
      signal.throwIfAborted()
      const image = await new Promise(resolve => run.capture.toBlob(resolve, 'image/jpeg', 0.86))
      signal.throwIfAborted()
      return { image, ...run.size }
    }
  }
}
