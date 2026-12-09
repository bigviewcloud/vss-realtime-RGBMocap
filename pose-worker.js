let landmarker
let createPortraitLandmarker
let portraitLandmarker
let portraitLoad
let portraitUnavailable = false
let crop
let misses = 0
let multipleOutput = false

async function initialize (numPoses) {
  const { FilesetResolver, PoseLandmarker } = await import('./vision/vision_bundle.mjs')
  const vision = await FilesetResolver.forVisionTasks('/vision/wasm')
  const modelAssetPath = new URL('./models/pose_landmarker_full.task', self.location.href).href
  // 已经打开的旧页面会在切换设备时重新创建 Worker，仍按单人结构读取结果。
  multipleOutput = Number.isInteger(numPoses) && numPoses > 0
  const options = {
    numPoses: multipleOutput ? numPoses : 1,
    minPoseDetectionConfidence: 0.55,
    minPosePresenceConfidence: 0.55,
    minTrackingConfidence: 0.55
  }
  const create = (runningMode, delegate) => PoseLandmarker.createFromOptions(vision, {
    ...options, runningMode, baseOptions: { modelAssetPath, delegate }
  })
  let delegate = 'GPU'
  try {
    landmarker = await create('VIDEO', delegate)
  } catch (error) {
    delegate = 'CPU'
    landmarker = await create('VIDEO', delegate)
  }
  createPortraitLandmarker = async () => {
    try {
      return await create('IMAGE', delegate)
    } catch (error) {
      if (delegate === 'CPU') throw error
      return create('IMAGE', 'CPU')
    }
  }
  self.postMessage({ type: 'ready', delegate })
}

function overlaps (candidate, existing) {
  // 上下区域重叠，两个候选的双肩位置都相近时只保留其中一条骨骼。
  return [11, 12].every(index =>
    Math.hypot(candidate[index].x - existing[index].x, candidate[index].y - existing[index].y) < 0.045)
}

function detectPortrait (image) {
  const landmarks = []
  const worldLandmarks = []
  crop ??= new OffscreenCanvas(image.width, image.height)
  const context = crop.getContext('2d', { alpha: false })
  for (const [start, end] of [[0, 0.67], [0.27, 1]]) {
    const top = Math.round(start * image.height)
    crop.width = image.width
    crop.height = Math.round(end * image.height) - top
    context.drawImage(image, 0, top, crop.width, crop.height, 0, 0, crop.width, crop.height)
    const result = portraitLandmarker.detect(crop)
    for (const [index, points] of result.landmarks.entries()) {
      const mapped = points.map(point => ({ ...point, y: (top + point.y * crop.height) / image.height }))
      if (landmarks.some(existing => overlaps(mapped, existing))) continue
      landmarks.push(mapped)
      worldLandmarks.push(result.worldLandmarks[index])
    }
  }
  return { landmarks, worldLandmarks }
}

self.onmessage = async ({ data }) => {
  if (data.type === 'init') {
    try {
      await initialize(data.numPoses)
    } catch (error) {
      self.postMessage({ type: 'error', message: '姿态模型加载失败', detail: String(error.message) })
    }
    return
  }
  if (data.type !== 'frame') return
  try {
    const start = performance.now()
    let result = landmarker.detectForVideo(data.image, data.timestampMs)
    const isPortraitMiss = data.image.height > data.image.width && !result.landmarks.length
    misses = isPortraitMiss ? misses + 1 : 0
    let analysisMode = 'full-frame'
    let regionLoading = false
    if (misses >= 2 && !portraitUnavailable) {
      portraitLoad ??= createPortraitLandmarker()
        .then(model => { portraitLandmarker = model })
        .catch(error => {
          portraitUnavailable = true
          console.warn('画面分区模型加载失败', error.message)
        })
      regionLoading = !portraitLandmarker
      if (portraitLandmarker) {
        try {
          result = detectPortrait(data.image)
          analysisMode = 'portrait-regions'
        } catch (error) {
          portraitUnavailable = true
          portraitLandmarker.close()
          portraitLandmarker = null
          console.warn('画面分区检测失败', error.message)
        }
      }
    }
    self.postMessage({
      type: 'result',
      timestampMs: data.timestampMs,
      inferenceMs: performance.now() - start,
      analysisMode,
      regionLoading,
      landmarks: multipleOutput ? result.landmarks : (result.landmarks[0] || []),
      worldLandmarks: multipleOutput ? result.worldLandmarks : (result.worldLandmarks[0] || [])
    })
  } catch (error) {
    self.postMessage({ type: 'error', message: '帧推理失败', detail: String(error.message) })
  } finally {
    data.image.close()
  }
}
