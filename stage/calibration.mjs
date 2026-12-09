import settings from './settings.mjs'
import { imagePoint, metersPerPixel, planGround, planHeight, planWidth, sampleCamera, sampleViews } from './sample-layout.mjs'

export const officeCameras = settings.cameras
export const cameraPreset = name => officeCameras.find(camera => camera.name === name)?.groundPreset
const storageKey = name => JSON.stringify(['vss-mocap-ground-v1', settings.mediaServer, settings.sourceGuid, name, cameraPreset(name)])
export const planImage = (x, z) => ({
  u: x / (metersPerPixel * planWidth) + 0.5,
  v: z / (metersPerPixel * planHeight) + 0.5
})
export const groundFromPlanImage = ({ u, v }) => planGround(u * planWidth, v * planHeight)

function cross (a, b, c) {
  return (b.u - a.u) * (c.v - a.v) - (b.v - a.v) * (c.u - a.u)
}

function hull (points) {
  const sorted = [...points].sort((a, b) => a.u - b.u || a.v - b.v)
  const boundary = list => {
    const edge = []
    for (const point of list) {
      while (edge.length >= 2 && cross(edge.at(-2), edge.at(-1), point) <= 0) edge.pop()
      edge.push(point)
    }
    return edge.slice(0, -1)
  }
  return [...boundary(sorted), ...boundary(sorted.reverse())]
}

export function projectGround (matrix, point) {
  const { u, v } = point
  const scale = matrix[6] * u + matrix[7] * v + 1
  if (Math.abs(scale) < 1e-7) return null
  const x = (matrix[0] * u + matrix[1] * v + matrix[2]) / scale
  const z = (matrix[3] * u + matrix[4] * v + matrix[5]) / scale
  return Number.isFinite(x) && Number.isFinite(z) ? { x, z } : null
}

function rectifyFisheye (point, fisheye) {
  if (!fisheye) return point
  const x = point.u - 0.5
  const y = point.v - 0.5
  const radius = Math.hypot(x * fisheye.aspect, y)
  const angle = radius / fisheye.focal
  if (angle >= Math.PI / 2) return null
  if (radius < 1e-8) return point
  const scale = Math.tan(angle) / radius
  return { u: 0.5 + x * scale, v: 0.5 + y * scale }
}

export function fitGround (pairs, fisheye) {
  if (!Array.isArray(pairs) || pairs.length < 4 || pairs.length > 20) {
    throw new Error('需要 4–20 对同一地面点')
  }
  const normal = Array.from({ length: 8 }, () => Array(9).fill(0))
  const accumulate = (row, value) => {
    for (let i = 0; i < 8; i++) {
      for (let j = 0; j < 8; j++) normal[i][j] += row[i] * row[j]
      normal[i][8] += row[i] * value
    }
  }
  for (const { image, ground } of pairs) {
    const { u: rawU, v: rawV } = image || {}
    const { x, z } = ground || {}
    if (![rawU, rawV, x, z].every(Number.isFinite) || rawU < 0 || rawU > 1 || rawV < 0 || rawV > 1) {
      throw new Error('有无效的标定点')
    }
    const rectified = rectifyFisheye(image, fisheye)
    if (!rectified) throw new Error('广角画面边缘超出可标定范围')
    const { u, v } = rectified
    accumulate([u, v, 1, 0, 0, 0, -x * u, -x * v], x)
    accumulate([0, 0, 0, u, v, 1, -z * u, -z * v], z)
  }
  const area = hull(pairs.map(pair => pair.image))
  if (area.length < 3) throw new Error('请选分布在走道两侧的地面点')
  for (let col = 0; col < 8; col++) {
    let pivot = col
    for (let row = col + 1; row < 8; row++) {
      if (Math.abs(normal[row][col]) > Math.abs(normal[pivot][col])) pivot = row
    }
    if (Math.abs(normal[pivot][col]) < 1e-10) throw new Error('标定点过于集中或接近一条直线')
    ;[normal[col], normal[pivot]] = [normal[pivot], normal[col]]
    const divisor = normal[col][col]
    for (let k = col; k <= 8; k++) normal[col][k] /= divisor
    for (let row = 0; row < 8; row++) {
      if (row === col) continue
      const factor = normal[row][col]
      for (let k = col; k <= 8; k++) normal[row][k] -= factor * normal[col][k]
    }
  }
  const matrix = normal.map(row => row[8])
  const signs = area.map(point => {
    const { u, v } = rectifyFisheye(point, fisheye)
    return matrix[6] * u + matrix[7] * v + 1
  })
  if (signs.some(value => Math.sign(value) !== Math.sign(signs[0]) || Math.abs(value) < 1e-6)) {
    throw new Error('点位配对形成了折叠映射，请核对两张图上的编号')
  }
  const maxError = Math.max(...pairs.map(({ image, ground }) => {
    const mapped = projectGround(matrix, rectifyFisheye(image, fisheye))
    return mapped ? Math.hypot(mapped.x - ground.x, mapped.z - ground.z) : Infinity
  }))
  if (!Number.isFinite(maxError)) throw new Error('无法计算有效的地面映射')
  return { matrix, area, maxError, fisheye }
}

const workstations = [146, 281].flatMap((y, row) =>
  [330, 386, 496, 553, 660, 706].map((x, index) => ({
    ...planGround(x, y), name: String(row + 1) + ' 排 ' + String(index + 1) + ' 号工位'
  })))

function projectCalibratedGround (profile, point) {
  const rectified = rectifyFisheye(point, profile.fisheye)
  return rectified ? projectGround(profile.matrix, rectified) : null
}
function projectCoveredGround (profile, point, size) {
  if (!profile || !point || !size || ![point.u, point.v, size.width, size.height].every(Number.isFinite) ||
    !(size.width > 0 && size.height > 0) || Math.abs(size.width / size.height - profile.aspect) > 0.015) return null
  if (profile.area.some((start, index) => cross(start, profile.area[(index + 1) % profile.area.length], point) < -0.002)) return null
  const mapped = projectCalibratedGround(profile, point)
  return mapped && Math.abs(mapped.x) <= planWidth * metersPerPixel / 2 && Math.abs(mapped.z) <= planHeight * metersPerPixel / 2 ? mapped : null
}

function withStation (mapped) {
  let distance = 0.94
  let station = '走道'
  for (const desk of workstations) {
    const separation = Math.hypot(mapped.x - desk.x, mapped.z - desk.z)
    if (separation >= distance) continue
    distance = separation
    station = desk.name
  }
  return { ...mapped, station }
}

export function mapCameraGround (profile, point, size) {
  const mapped = projectCoveredGround(profile, point, size)
  return mapped ? withStation(mapped) : null
}

function groundOrientation (profile, point) {
  const origin = projectCalibratedGround(profile, point)
  const right = projectCalibratedGround(profile, { u: point.u + 0.01, v: point.v })
  const length = origin && right && Math.hypot(right.x - origin.x, right.z - origin.z)
  return length ? { cosine: (right.x - origin.x) / length, sine: (origin.z - right.z) / length } : null
}

export function locateCameraFeet (profile, feet, size) {
  const grounded = feet.flatMap(point => {
    const floor = projectCoveredGround(profile, point, size)
    return floor ? [{ point, floor }] : []
  })
  if (!grounded.length) return null

  // 先将各自落点投影到地面，再在平面坐标中取中点。
  const count = grounded.length
  const average = select => grounded.reduce((sum, foot) => sum + select(foot), 0) / count
  const floor = withStation({ x: average(foot => foot.floor.x), z: average(foot => foot.floor.z) })
  const point = { u: average(foot => foot.point.u), v: average(foot => foot.point.v) }
  return { floor, orientation: groundOrientation(profile, point), quality: average(foot => foot.point.quality) * (count === 2 ? 1 : 0.9) }
}

export function initialCalibration (name) {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey(name)))
    if (saved?.pairs && Number.isFinite(saved.aspect) && saved.aspect > 0) {
      return { ...fitGround(saved.pairs), pairs: saved.pairs, aspect: saved.aspect, kind: 'manual', preset: cameraPreset(name) }
    }
  } catch {}
  const view = settings.mode === 'sample' && sampleViews.find(camera => camera.name === name)
  if (!view) return null
  const camera = sampleCamera(view)
  const pairs = view.corners.map(([x, z]) => {
    const point = imagePoint(camera, x, 0, z)
    return { image: { u: point.x, v: point.y }, ground: { x, z } }
  })
  return { ...fitGround(pairs), pairs, aspect: view.width / view.height, kind: 'sample' }
}
export function installCalibrationEditor ({ requestImage, getCalibration, applyCalibration }) {
  const element = id => document.getElementById(id)
  const dialog = element('calibration-dialog')
  const camera = element('calibration-camera')
  const plan = element('calibration-plan')
  const requestButton = element('calibration-request')
  const check = element('calibration-check')
  const save = element('calibration-save')
  const feedback = element('calibration-feedback')
  let pairs = []
  let pending
  let aspect
  let imageSize
  let photo
  let cameraName
  let request
  let checking = false
  let checkPoint

  function mark (panel, point, text, kind) {
    const dot = document.createElement('span')
    dot.className = 'calibration-dot'
    if (kind) dot.dataset.kind = kind
    dot.style.left = `${point.u * 100}%`
    dot.style.top = `${point.v * 100}%`
    dot.textContent = text
    panel.append(dot)
  }

  function refresh () {
    for (const panel of [camera, plan]) panel.querySelectorAll('.calibration-dot').forEach(node => node.remove())
    for (const [index, pair] of pairs.entries()) {
      if (photo) mark(camera, pair.image, index + 1)
      mark(plan, planImage(pair.ground.x, pair.ground.z), index + 1)
    }
    if (pending) mark(camera, pending, pairs.length + 1)
    if (checkPoint) {
      mark(camera, checkPoint.image, '校', 'projected')
      if (checkPoint.floor) mark(plan, planImage(checkPoint.floor.x, checkPoint.floor.z), '投', 'projected')
      if (checkPoint.actual) mark(plan, planImage(checkPoint.actual.x, checkPoint.actual.z), '实', 'actual')
    }
    const readyToCheck = Boolean(photo) && !request && !pending
    const canFit = readyToCheck && pairs.length >= 4
    save.disabled = checking || !canFit
    check.disabled = !checking && !canFit
    check.textContent = checking ? '结束校验' : '校验落点'
    check.setAttribute('aria-pressed', String(checking))
    element('calibration-undo').disabled = checking || (!pending && !pairs.length)
    element('calibration-clear').disabled = checking || (!pending && !pairs.length)
    if (checking) {
      if (checkPoint?.problem) feedback.textContent = checkPoint.problem
      else if (checkPoint?.actual) {
        const difference = Math.hypot(checkPoint.floor.x - checkPoint.actual.x, checkPoint.floor.z - checkPoint.actual.z)
        feedback.textContent = `投影点与实际点相差 ${difference.toFixed(2)} 米。`
      } else if (checkPoint?.floor) feedback.textContent = '「投」是计算出的落点。点平面图上对应的实际位置，即可查看偏差。'
      else feedback.textContent = '在监控画面上点一处未参与配对的地面位置。'
    } else {
      feedback.textContent = pending ? '请在平面图点同一个地面位置。' : `已配对 ${pairs.length} 个点。先点监控画面，再点平面图。`
    }
  }

  function pointAt (event, panel) {
    const bounds = panel.getBoundingClientRect()
    return { u: (event.clientX - bounds.left) / bounds.width, v: (event.clientY - bounds.top) / bounds.height }
  }

  async function capture () {
    if (request) return
    const controller = request = new AbortController()
    requestButton.disabled = true
    save.disabled = true
    feedback.textContent = '正在读取当前画面。'
    let problem
    try {
      const { image, width, height } = await requestImage(cameraName, controller.signal)
      if (controller.signal.aborted) return
      if (!(image instanceof Blob) || !(width > 0 && height > 0)) throw new Error('暂未收到可用于标定的画面。')
      const nextAspect = width / height
      if (aspect && Math.abs(aspect - nextAspect) > 0.015) {
        pairs = []
        pending = null
        checking = false
      }
      aspect = nextAspect
      imageSize = { width, height }
      checkPoint = null
      if (photo) URL.revokeObjectURL(photo)
      photo = URL.createObjectURL(image)
      camera.style.aspectRatio = String(aspect)
      element('calibration-image').src = photo
      element('calibration-placeholder').hidden = true
    } catch (error) {
      problem = error.message
    } finally {
      if (request === controller) {
        request = null
        requestButton.disabled = false
        refresh()
        if (problem) feedback.textContent = problem
      }
    }
  }

  function fitSelectedPairs () {
    const fit = fitGround(pairs)
    if (fit.maxError > 0.55) throw new Error(`配对偏差达 ${fit.maxError.toFixed(2)} 米，请检查对应点`)
    return { ...fit, pairs, aspect, kind: 'manual', preset: cameraPreset(cameraName) }
  }

  function profileForCheck () {
    const saved = getCalibration(cameraName)
    if (saved && Math.abs(saved.aspect - aspect) <= 0.015 &&
      saved.pairs.length === pairs.length && pairs.every((pair, index) => pair === saved.pairs[index])) return saved
    return fitSelectedPairs()
  }

  requestButton.addEventListener('click', capture)
  check.addEventListener('click', () => {
    checking = !checking
    checkPoint = null
    refresh()
  })
  camera.addEventListener('click', event => {
    if (!photo || request) return
    const image = pointAt(event, camera)
    if (checking) {
      try {
        const floor = mapCameraGround(profileForCheck(), image, imageSize)
        checkPoint = floor ? { image, floor } : { image, problem: '这个点无法投到当前标定覆盖的办公室区域。' }
      } catch (error) {
        checkPoint = { image, problem: error.message }
      }
    } else if (pairs.length < 20) pending = image
    refresh()
  })
  plan.addEventListener('click', event => {
    if (request || (checking ? !checkPoint?.floor : !pending)) return
    const point = pointAt(event, plan)
    const ground = groundFromPlanImage(point)
    if (checking) checkPoint.actual = ground
    else {
      pairs.push({ image: pending, ground })
      pending = null
    }
    refresh()
  })
  element('calibration-undo').addEventListener('click', () => {
    if (pending) pending = null
    else pairs.pop()
    refresh()
  })
  element('calibration-clear').addEventListener('click', () => {
    pairs = []
    pending = null
    refresh()
  })
  save.addEventListener('click', () => {
    try {
      const profile = fitSelectedPairs()
      if (profile.kind !== 'manual') return dialog.close()
      localStorage.setItem(storageKey(cameraName), JSON.stringify({ pairs, aspect }))
      applyCalibration(cameraName, profile)
      dialog.close()
    } catch (error) {
      feedback.textContent = error.message
    }
  })
  dialog.addEventListener('close', () => {
    request?.abort()
    request = null
    requestButton.disabled = false
    if (photo) URL.revokeObjectURL(photo)
    photo = null
    imageSize = null
    element('calibration-image').removeAttribute('src')
    element('calibration-placeholder').hidden = false
    camera.style.removeProperty('aspect-ratio')
  })
  window.addEventListener('pagehide', ({ persisted }) => {
    if (!persisted && photo) URL.revokeObjectURL(photo)
  })

  return name => {
    if (dialog.open) return
    cameraName = name
    const profile = getCalibration(name)
    pairs = [...(profile?.pairs || [])]
    aspect = profile?.aspect
    pending = null
    checking = false
    checkPoint = null
    element('calibration-title').textContent = `${name} 地面标定`
    dialog.showModal()
    refresh()
    capture()
  }
}
