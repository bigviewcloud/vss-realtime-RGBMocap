import settings from './settings.mjs'
import { DEFAULT_CAMERA_NAME, listCameras, openCamera } from './camera.mjs'
import { createPoseTracker, drawSkeleton, groundPoint, poseColors, poseConnections as connections } from './pose-tracker.mjs'

const jointNames = [
  'nose', 'left_eye_inner', 'left_eye', 'left_eye_outer', 'right_eye_inner', 'right_eye', 'right_eye_outer',
  'left_ear', 'right_ear', 'mouth_left', 'mouth_right', 'left_shoulder', 'right_shoulder', 'left_elbow',
  'right_elbow', 'left_wrist', 'right_wrist', 'left_pinky', 'right_pinky', 'left_index', 'right_index',
  'left_thumb', 'right_thumb', 'left_hip', 'right_hip', 'left_knee', 'right_knee', 'left_ankle',
  'right_ankle', 'left_heel', 'right_heel', 'left_foot_index', 'right_foot_index'
]
const byId = id => document.getElementById(id)
const video = byId('video')
const view = byId('view')
const overlay = byId('overlay')
const body = byId('body')
const toggle = byId('toggle')
const cameraSelect = byId('camera-select')
const refreshCameras = byId('refresh-cameras')
const catalogError = byId('camera-list-error')
const peopleList = byId('people')
const download = byId('download')
const videoMessage = byId('video-message')
const poseMessage = byId('pose-message')
const capture = document.createElement('canvas')
const captureContext = capture.getContext('2d', { alpha: false })
const overlayContext = overlay.getContext('2d')
const bodyContext = body.getContext('2d')
const stalePoseMs = 900
const emptyMetrics = { frames: 0, inferred: 0, valid: 0, frameTimes: [] }
let cameras = new Map()
let catalogRequest
let detecting = false
let active
let closing
const example = settings.mode === 'sample'
const format = example ? '示例画面' : 'VSS 主码流'
const engine = example ? '示例关节点' : 'MediaPipe Pose Landmarker'
const channel = new BroadcastChannel('realtime-mocap-avatar')
const stagePublisher = crypto.getRandomValues(new Uint32Array(2)).join('-')
let stageSequence = 0
let watchingUntil = 0
let lastBackgroundDraw = -Infinity

byId('stage-link').href = '/stage/'
if (example) {
  byId('inference-frames').previousElementSibling.textContent = '示例帧'
  byId('engine').textContent = engine
  byId('video-format').textContent = format
}

channel.onmessage = ({ data }) => {
  if (data?.type === 'calibration-request' && active && data.camera === active.camera.name) {
    active.calibrationRequest = data.requestId
    return
  }
  if (data?.type !== 'watch') return
  const now = performance.now()
  watchingUntil = now + 1200
  // 浏览器隐藏标签页后会暂停其 RAF。可见的三维页请求出帧时，才推进后台播放器。
  if (document.hidden && now - lastBackgroundDraw >= 24) {
    lastBackgroundDraw = now
    active?.drawInBackground?.()
  }
}

function sendCalibrationImage (run, width, height) {
  const requestId = run.calibrationRequest
  run.calibrationRequest = null
  const still = document.createElement('canvas')
  still.width = Math.min(870, video.width)
  still.height = Math.round(still.width * height / width)
  still.getContext('2d').drawImage(video, 0, 0, still.width, still.height)
  still.toBlob(image => {
    if (run !== active || !image) return
    channel.postMessage({
      type: 'calibration-image', requestId, camera: run.camera.name, width, height, image
    })
  }, 'image/jpeg', 0.87)
}

function postStagePose (run, pose) {
  const now = performance.now()
  if (now > watchingUntil || now - run.lastStagePoseAt < 32) return
  run.lastStagePoseAt = now
  const people = pose.people.map(person => {
    const hips = [person.imageLandmarks[23], person.imageLandmarks[24]]
    const shoulders = [person.imageLandmarks[11], person.imageLandmarks[12]]
    const body = hips.every(point => point.visibility >= 0.45) ? hips : shoulders
    const anchor = body.every(point => point.visibility >= 0.45)
      ? { x: (body[0].x + body[1].x) / 2, y: (body[0].y + body[1].y) / 2 } : null
    return { trackId: person.trackId, color: person.color, joints: person.worldLandmarks, anchor,
      ground: groundPoint(person.imageLandmarks) }
  })
  channel.postMessage({
    type: 'pose', stream: run.stageStream, camera: pose.source, frame: pose.frame, people,
    imageSize: { width: run.width, height: run.height }
  })
}

function status (element, label, state = 'idle') {
  if (element.textContent !== label) element.textContent = label
  element.dataset.state = state
}

function showPreview (run) {
  const people = run.pose?.people || []
  const person = people.find(item => item.trackId === run.previewId) || people[0]
  run.previewPerson = person
  bodyContext.clearRect(0, 0, body.width, body.height)
  if (!person) return

  run.previewId = person.trackId
  for (const button of peopleList.children) {
    const selected = String(Number(button.dataset.trackId) === person.trackId)
    if (button.getAttribute('aria-pressed') !== selected) button.setAttribute('aria-pressed', selected)
  }
  // 同一组 3D 坐标从略带俯视的方向投影，用于观察肢体前后关系。
  drawSkeleton(bodyContext, person.worldLandmarks, point => [
    body.width / 2 + 155 * (0.92 * point.x - 0.39 * point.z),
    body.height * 0.49 + 155 * (0.98 * point.y + 0.18 * point.z)
  ], { color: person.color, lineWidth: 2.8, pointSize: 2.5 })
}

function showPose (run, pose) {
  run.pose = pose
  download.disabled = !pose
  poseMessage.hidden = Boolean(pose)
  const people = pose?.people || []
  const ids = people.map(person => person.trackId).join(',')
  peopleList.hidden = !people.length
  if (run.previewIds !== ids) {
    run.previewIds = ids
    peopleList.replaceChildren(...people.map(person => {
      const button = document.createElement('button')
      button.type = 'button'
      button.dataset.trackId = person.trackId
      button.textContent = `人员 ${person.trackId}`
      button.style.setProperty('--person-color', person.color)
      return button
    }))
  }
  overlayContext.clearRect(0, 0, overlay.width, overlay.height)
  for (const person of people) {
    drawSkeleton(overlayContext, person.imageLandmarks, point => [
      point.x * overlay.width, point.y * overlay.height
    ], { color: person.color, lineWidth: 3.5, pointSize: 3, label: `#${person.trackId}` })
  }
  showPreview(run)
}

function exportPoints (points) {
  return points.map(({ x, y, z, visibility }, index) => ({
    index, name: jointNames[index], x, y, z, visibility
  }))
}

function validLandmarks (points) {
  return points?.length === jointNames.length && points.every(({ x, y, z }) =>
    Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z))
}

function refresh (run = emptyMetrics) {
  byId('video-frames').textContent = run.frames
  const elapsed = run.frameTimes.at(-1) - run.frameTimes[0]
  byId('video-rate').textContent = elapsed > 0 ? (1000 * (run.frameTimes.length - 1) / elapsed).toFixed(1) : '—'
  byId('inference-frames').textContent = run.inferred
  byId('pose-frames').textContent = run.valid
  byId('inference-time').textContent = Number.isFinite(run.inferenceMs) ? `${run.inferenceMs.toFixed(1)} ms` : '—'
  byId('joint-count').textContent = run.previewPerson ? `${run.previewPerson.visibleJoints} / 33` : '—'
}

function updateControls () {
  toggle.textContent = detecting ? '停止检测' : '开始检测'
  toggle.dataset.active = String(detecting)
  toggle.disabled = !detecting && !cameraSelect.value
}

function releaseRun () {
  const run = active
  if (!run) return
  active = null
  channel.postMessage({ type: 'clear', stream: run.stageStream })
  window.clearInterval(run.metricsTimer)
  run.worker?.terminate()
  closing = Promise.resolve(run.closeCamera?.()).finally(() => {
    closing = null
    start()
  })
  view.dataset.live = 'false'
  videoMessage.hidden = false
  showPose(run, null)
  refresh(run)
}

function stop (errorMessage) {
  detecting = false
  releaseRun()
  updateControls()
  videoMessage.textContent = errorMessage || '检测已停止'
  poseMessage.textContent = '检测到人体后显示骨骼'
  status(byId('camera-status'), errorMessage ? '已中断' : '已断开', errorMessage ? 'error' : 'idle')
  status(byId('pose-status'), '已停止')
}

function selectCamera () {
  const camera = cameras.get(cameraSelect.value)
  byId('camera-title').textContent = camera?.name || '监控画面'
  video.setAttribute('aria-label', camera ? `${camera.name}实时画面` : '监控实时画面')
  if (camera && active?.camera.id === camera.id) {
    active.camera = camera
    return
  }
  if (detecting && !camera) stop()
  view.style.removeProperty('aspect-ratio')
  byId('video-format').textContent = format
  if (detecting) {
    releaseRun()
    refresh()
    videoMessage.textContent = `正在切换到${camera.name}`
    poseMessage.textContent = '正在切换检测源'
    status(byId('camera-status'), '切换中', 'pending')
    status(byId('pose-status'), '等待推理', 'pending')
    start()
  } else {
    refresh()
    videoMessage.textContent = camera ? '开始检测后显示监控画面' : '请选择监控设备'
    poseMessage.textContent = '检测到人体后显示骨骼'
    byId('engine').textContent = engine
    status(byId('camera-status'), '待连接')
    status(byId('pose-status'), '待启动')
  }
  updateControls()
}

async function refreshCameraList () {
  if (catalogRequest) return
  const controller = catalogRequest = new AbortController()
  refreshCameras.disabled = true
  catalogError.hidden = true
  try {
    const listed = await listCameras(controller.signal)
    controller.signal.throwIfAborted()
    const previous = cameras.get(cameraSelect.value)
    const entries = Array.from(listed.values()).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
    const sameName = entries.filter(camera => camera.name === (previous?.name || DEFAULT_CAMERA_NAME))
    const selected = listed.get(previous?.id) || (sameName.length === 1 ? sameName[0] : entries[0])
    cameras = listed
    const placeholder = new Option(entries.length ? '请选择监控设备' : '当前媒体源暂无设备', '')
    placeholder.disabled = true
    cameraSelect.replaceChildren(placeholder, ...entries.map(camera => new Option(camera.name, camera.id)))
    cameraSelect.value = selected?.id || ''
    cameraSelect.disabled = !entries.length
    selectCamera()
  } catch (error) {
    if (controller.signal.aborted) return
    if (!cameras.size) cameraSelect.options[0].text = '设备读取失败'
    catalogError.textContent = `${error.message}，可点击「刷新列表」重试。`
    catalogError.hidden = false
  } finally {
    catalogRequest = null
    refreshCameras.disabled = false
  }
}

function onCameraFrame (run, timestampMs, width, height, sample) {
  if (active !== run) return
  run.frames += 1
  run.frameTimes.push(timestampMs)
  if (run.frameTimes.length > 32) run.frameTimes.shift()
  if (run.width !== width || run.height !== height) {
    run.width = width
    run.height = height
    view.style.aspectRatio = `${width} / ${height}`
    overlay.width = video.width
    overlay.height = video.height
    byId('video-format').textContent = `${format} · ${width} × ${height}`
  }
  if (run.frames === 1) {
    view.dataset.live = 'true'
    videoMessage.hidden = true
    status(byId('camera-status'), example ? '示例' : '实时', 'live')
  }
  if (run.calibrationRequest) sendCalibrationImage(run, width, height)
  if (sample) return onWorkerMessage(run, sample)
  if (!run.delegate || run.inFlight) return
  run.inFlight = true
  const scale = Math.min(1, 768 / width)
  const sampleWidth = Math.round(width * scale)
  const sampleHeight = Math.round(height * scale)
  if (capture.width !== sampleWidth || capture.height !== sampleHeight) {
    capture.width = sampleWidth
    capture.height = sampleHeight
  }
  // 画面合成后 WebGL 会清空绘图缓冲，所以在出帧回调内同步采样。
  captureContext.drawImage(video, 0, 0, capture.width, capture.height)
  createImageBitmap(capture).then(image => {
    if (active !== run) return image.close()
    run.worker.postMessage({ type: 'frame', timestampMs, image }, [image])
  }).catch(() => {
    if (active === run) stop('无法从视频画面读取动捕帧')
  })
}

function onWorkerMessage (run, data) {
  if (active !== run) return
  if (data.type === 'error') {
    console.error(data.message, data.detail)
    stop(data.message)
    return
  }
  if (data.type === 'ready') {
    run.delegate = data.delegate
    byId('engine').textContent = `MediaPipe · ${data.delegate}`
    poseMessage.textContent = '等待有人进入画面'
    status(byId('pose-status'), '等待推理', 'pending')
    return
  }
  run.inFlight = false
  run.inferred += 1
  run.inferenceMs = data.inferenceMs
  const observations = []
  if (performance.now() - data.timestampMs <= stalePoseMs) {
    for (const [index, imageLandmarks] of data.landmarks.entries()) {
      const worldLandmarks = data.worldLandmarks[index]
      if (validLandmarks(imageLandmarks) && validLandmarks(worldLandmarks)) {
        observations.push({ imageLandmarks, worldLandmarks })
      }
    }
  }
  if (!observations.length) {
    if (run.pose) showPose(run, null)
    const message = data.regionLoading ? '正在加载分区检测' : '暂未检出骨骼'
    poseMessage.textContent = message
    status(byId('pose-status'), message, 'pending')
    return
  }

  const people = run.trackPoses(observations, data.timestampMs).map(person => ({
    trackId: person.trackId,
    color: person.color,
    visibleJoints: person.imageLandmarks.filter(point => point.visibility >= 0.5).length,
    imageLandmarks: exportPoints(person.imageLandmarks),
    worldLandmarks: exportPoints(person.worldLandmarks)
  })).sort((a, b) => a.trackId - b.trackId)
  const first = people[0]
  const pose = {
    source: run.camera.name,
    frame: run.inferred,
    sampledAt: new Date(performance.timeOrigin + data.timestampMs).toISOString(),
    model: example ? '示例关节点' : 'MediaPipe Pose Landmarker Full',
    analysisMode: data.analysisMode,
    coordinates: { image: 'normalized', world: 'meters from hip midpoint' },
    inferenceMs: data.inferenceMs,
    visibleJoints: first.visibleJoints,
    connections,
    imageLandmarks: first.imageLandmarks,
    worldLandmarks: first.worldLandmarks,
    people
  }
  run.valid += 1
  run.lastPoseAt = data.timestampMs
  showPose(run, pose)
  status(byId('pose-status'), `追踪中 · ${people.length} 人`, 'live')
  postStagePose(run, pose)
  window.dispatchEvent(new CustomEvent('mocap:pose', { detail: pose }))
}

function start () {
  const camera = cameras.get(cameraSelect.value)
  if (!detecting || active || closing || !camera) return
  const run = active = {
    camera, frames: 0, inferred: 0, valid: 0, frameTimes: [], trackPoses: createPoseTracker(),
    stageStream: `${stagePublisher}-${++stageSequence}`, lastStagePoseAt: -Infinity
  }
  videoMessage.textContent = `正在连接${camera.name}`
  poseMessage.textContent = '正在加载姿态模型'
  byId('video-format').textContent = format
  byId('engine').textContent = engine
  status(byId('camera-status'), '连接中', 'pending')
  status(byId('pose-status'), '初始化', 'pending')
  refresh(run)
  try {
    if (!example) {
      run.worker = new Worker('/pose-worker.js')
      run.worker.onmessage = ({ data }) => onWorkerMessage(run, data)
      run.worker.onerror = () => { if (active === run) stop('姿态推理线程启动失败') }
      run.worker.postMessage({ type: 'init', numPoses: poseColors.length })
    }
    run.closeCamera = openCamera(video, camera, {
      onFrame: (timestamp, width, height, sample) => onCameraFrame(run, timestamp, width, height, sample),
      onStatus: message => { if (active === run) videoMessage.textContent = message },
      onError: message => { if (active === run) stop(message) },
      onBackgroundRenderer: draw => { run.drawInBackground = draw }
    })
    run.metricsTimer = window.setInterval(() => {
      if (run.pose && performance.now() - run.lastPoseAt > stalePoseMs) {
        showPose(run, null)
        poseMessage.textContent = '等待下一帧'
        status(byId('pose-status'), '等待下一帧', 'pending')
      }
      refresh(run)
    }, 250)
  } catch (error) {
    console.error(error.message)
    stop('动捕组件启动失败')
  }
}

toggle.addEventListener('click', () => {
  if (detecting) return stop()
  detecting = true
  updateControls()
  start()
})
cameraSelect.addEventListener('change', selectCamera)
refreshCameras.addEventListener('click', refreshCameraList)
peopleList.addEventListener('click', ({ target }) => {
  if (!active?.pose || !target.dataset.trackId) return
  active.previewId = Number(target.dataset.trackId)
  showPreview(active)
  refresh(active)
})
byId('show-overlay').addEventListener('change', ({ target }) => {
  view.dataset.overlay = String(target.checked)
})
download.addEventListener('click', () => {
  if (!active?.pose) return
  const link = document.createElement('a')
  const url = URL.createObjectURL(new Blob([JSON.stringify(active.pose, null, 2)], { type: 'application/json' }))
  link.href = url
  link.download = `mocap-${Date.now()}.json`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
})
window.addEventListener('pagehide', () => {
  catalogRequest?.abort()
  if (detecting) stop()
})
window.addEventListener('pageshow', ({ persisted }) => {
  if (persisted && !cameras.size) refreshCameraList()
})
refreshCameraList()
