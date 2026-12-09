import settings from './settings.mjs'
import { listCameras, openCamera } from './camera.mjs'
import { fitGround, groundFromPlanImage, projectGround } from './calibration.mjs'
import { sampleEntrance } from './sample-layout.mjs'

const element = id => document.getElementById(`follow-${id}`)
const sampleMode = settings.mode === 'sample'
const video = element('video')
const toggle = element('toggle')
const mode = element('mode')
const select = element('person')
const plan = element('plan')
const record = element('record')
const undo = element('undo')
const ptzButtons = [...document.querySelectorAll('[data-ptz]')]
const channel = new BroadcastChannel('mocap-office-positions')
const degrees = 180 / Math.PI
const normalizePan = value => (value % 360 + 360) % 360
const storageKey = JSON.stringify(['vss-mocap-ptz-v1', settings.mediaServer, settings.sourceGuid, settings.entrance?.name])
const planStart = groundFromPlanImage({ u: 0, v: 0 })
const planEnd = groundFromPlanImage({ u: 1, v: 1 })
const sourceTimeout = 1200
const moveInterval = 500
const regionPresets = new Map(settings.cameras.flatMap(({ code, name }) => {
  const preset = settings.entrance?.presets[code]
  return preset ? [[code, { ...preset, label: name }]] : []
}))
const regionButtons = [...regionPresets].map(([code, preset]) => {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'button'
  button.dataset.region = code
  button.disabled = true
  button.textContent = preset.label
  const count = document.createElement('span')
  count.className = 'follow-region-count'
  count.textContent = '—'
  button.append(count)
  element('regions').append(button)
  return button
})
if (!regionButtons.length) {
  mode.querySelector('[value="regions"]').disabled = true
  mode.value = 'person'
}
const lookup = new AbortController()
let camera
let closeCamera
let drawVideo
let control
let lastVideoAt = -Infinity
let source
let targets = new Map()
let regions = new Map()
let activeRegion
let options = ''
let following
let busy = false
let manualPress
let pickedPoint
let samples = sampleMode ? [...sampleEntrance.calibration] : []
let calibration
let mapBounds = planBoundsFor([])
let planReady = false

function setText (id, value) {
  const node = element(id)
  if (node.textContent !== value) node.textContent = value
}

function videoStatus (label, state, message = '') {
  setText('video-status', label)
  element('video-status').dataset.state = state
  setText('video-message', message)
  element('video-message').hidden = !message
}

function showAngles ({ pan, tilt, zoom }) {
  setText('angles', `水平 ${pan.toFixed(1)}° · 俯仰 ${tilt.toFixed(1)}° · 变焦 ${zoom.toFixed(1)}×`)
}

async function readPosition (ptz) {
  const result = await ptz.read()
  for (const value of [result?.ReturnValue, result?.Message]) {
    if (typeof value !== 'string') continue
    const angles = value.trim().split(/\s+/).map(Number)
    if (angles.length === 3 && angles.every(Number.isFinite) && angles[2] > 0) {
      const position = { pan: normalizePan(angles[0]), tilt: angles[1], zoom: angles[2] }
      showAngles(position)
      return position
    }
  }
  throw new Error('球机未返回有效的云台角度')
}

function sendPosition (ptz, { pan, tilt, zoom }) {
  return ptz.move([pan, tilt, zoom].map(value => value.toFixed(3)).join(' '))
}

function planBoundsFor (points, padding = 0) {
  return {
    left: Math.min(planStart.x, ...points.map(({ x }) => x - padding)),
    right: Math.max(planEnd.x, ...points.map(({ x }) => x + padding)),
    top: Math.min(planStart.z, ...points.map(({ z }) => z - padding)),
    bottom: Math.max(planEnd.z, ...points.map(({ z }) => z + padding))
  }
}

function planPoint ({ x, z }, bounds = mapBounds) {
  return { u: (x - bounds.left) / (bounds.right - bounds.left), v: (z - bounds.top) / (bounds.bottom - bounds.top) }
}

async function renderOfficePlan () {
  const [three, { GLTFLoader }] = await Promise.all([
    import('three'), import('three/addons/loaders/GLTFLoader.js')
  ])
  const { scene: office } = await new GLTFLoader().loadAsync('/office-plan.glb')
  lookup.signal.throwIfAborted()
  const upperWalls = office.getObjectByName('Walls_Upper')
  if (upperWalls) upperWalls.visible = false
  const { min, max } = new three.Box3().setFromObject(office)
  const bounds = planBoundsFor([min, max], 0.16)
  const width = bounds.right - bounds.left
  const depth = bounds.bottom - bounds.top
  const midpointX = (bounds.left + bounds.right) / 2
  const midpointZ = (bounds.top + bounds.bottom) / 2
  const view = new three.OrthographicCamera(-width / 2, width / 2, depth / 2, -depth / 2, 0.1, max.y - min.y + 4)
  view.position.set(midpointX, max.y + 2, midpointZ)
  view.up.set(0, 0, -1)
  view.lookAt(midpointX, min.y, midpointZ)
  const scene = new three.Scene()
  scene.background = new three.Color('#253237')
  scene.add(office, new three.HemisphereLight('#f1f7fb', '#77868a', 2.15))

  const canvas = element('plan-view')
  canvas.width = 1280
  canvas.height = Math.round(canvas.width * depth / width)
  // 把模型渲染成静态俯视图，只有目标和标定点需要随数据更新。
  const renderer = new three.WebGLRenderer({ antialias: true })
  try {
    renderer.setSize(canvas.width, canvas.height, false)
    renderer.render(scene, view)
    canvas.getContext('2d').drawImage(renderer.domElement, 0, 0)
  } finally {
    renderer.dispose()
    renderer.forceContextLoss()
  }
  mapBounds = bounds
  canvas.hidden = false
  element('plan-fallback').hidden = true
  element('plan-status').hidden = true
  planReady = true
}

function fitCalibration () {
  calibration = null
  let hint = samples.length ? `已记录 ${samples.length} 个精调点` : '按人员追视需标定四处地面点'
  if (samples.length >= 4) {
    try {
      // 各标定点瞄准同一高度。将水平角和俯角换算成射线在该平面的坐标后复用平面映射。
      const bounds = planBoundsFor(samples.map(({ floor }) => floor))
      const fit = fitGround(samples.map(({ floor, pan, tilt }) => {
        const radius = 1 / Math.tan(tilt / degrees)
        return { image: planPoint(floor, bounds), ground: { x: radius * Math.sin(pan / degrees), z: radius * Math.cos(pan / degrees) } }
      }))
      if (fit.maxError > 0.4) throw new Error('标定角度偏差较大，请检查对应点')
      calibration = { ...fit, bounds }
      hint = `${sampleMode ? '示例标定' : '已标定'} · ${samples.length} 个点`
    } catch (error) {
      calibration = null
      hint = `${error.message}`
    }
  }
  setText('calibration', hint)
}

function saveCalibration () {
  fitCalibration()
  try {
    localStorage.setItem(storageKey, JSON.stringify({ device: camera.id, samples }))
  } catch {
    setText('calibration', '当前浏览器无法保存标定，点位仅本次有效')
  }
}

function loadCalibration () {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey))
    if (saved?.device === camera.id && Array.isArray(saved.samples)) {
      samples = saved.samples.filter(sample => [sample?.pan, sample?.tilt, sample?.floor?.x, sample?.floor?.z]
        .every(Number.isFinite) && sample.tilt >= 1 && sample.tilt <= 89).slice(0, 12)
    }
  } catch {}
  fitCalibration()
}
function aimAt (floor, zoom) {
  if (!floor || !calibration) return null
  const { area, matrix, bounds } = calibration
  const point = planPoint(floor, bounds)
  if (area.some((a, i) => {
    const b = area[(i + 1) % area.length]
    return (b.u - a.u) * (point.v - a.v) - (b.v - a.v) * (point.u - a.u) < -1e-6
  })) return null
  const ray = projectGround(matrix, point)
  if (!ray) return null
  const tilt = Math.atan2(1, Math.hypot(ray.x, ray.z)) * degrees
  if (tilt < 1 || tilt > 89) return null
  return { pan: normalizePan(Math.atan2(ray.x, ray.z) * degrees), tilt, zoom }
}

function placeMarker (floor, label, kind) {
  const point = planPoint(floor)
  if (point.u < 0 || point.u > 1 || point.v < 0 || point.v > 1) return null
  const mark = document.createElement('span')
  mark.className = 'follow-mark'
  mark.dataset.kind = kind
  mark.style.left = `${point.u * 100}%`
  mark.style.top = `${point.v * 100}%`
  mark.textContent = label
  return mark
}

function refreshControls () {
  const videoAvailable = Boolean(control && performance.now() - lastVideoAt < 2000)
  const controlBusy = busy || Boolean(manualPress)
  toggle.setAttribute('aria-checked', String(Boolean(following)))
  toggle.disabled = !following && (!videoAvailable || controlBusy)
  mode.disabled = Boolean(following) || controlBusy
  element('regions').hidden = mode.value !== 'regions'
  element('person-picker').hidden = mode.value === 'regions'
  select.disabled = Boolean(following) || !targets.size
  plan.disabled = !planReady || !videoAvailable || Boolean(following) || controlBusy || samples.length >= 12
  record.disabled = plan.disabled || !pickedPoint
  undo.disabled = Boolean(following) || controlBusy || !samples.length
  for (const button of ptzButtons) {
    button.disabled = !videoAvailable || Boolean(following) || busy ||
      Boolean(manualPress && (manualPress.stopping || manualPress.button !== button))
  }
  for (const button of regionButtons) {
    button.disabled = !videoAvailable || Boolean(following) || controlBusy
    button.setAttribute('aria-current', String(button.dataset.region === activeRegion?.code))
  }
}

function refreshMap () {
  const marks = samples.map(({ floor }, index) => placeMarker(floor, index + 1, 'sample'))
  if (pickedPoint) marks.push(placeMarker(pickedPoint, '+', 'pending'))
  const target = targets.get(following?.id || select.value)
  if (target) marks.push(placeMarker(target, `#${target.id}`, 'target'))
  element('marks').replaceChildren(...marks.filter(Boolean))
}

function stopFollow (message) {
  following = null
  setText('feedback', message)
  refreshControls()
}

function syncTargets (people) {
  const selected = select.value
  targets = new Map(people.filter(person => Number.isSafeInteger(person?.id) && person.id > 0 &&
    Number.isFinite(person.x) && Number.isFinite(person.z)).map(person => [String(person.id), {
    id: person.id, x: person.x, z: person.z, station: person.station
  }]))
  const choices = [...targets].map(([id, person]) => [id, `人员 ${id}${person.station ? ` · ${person.station}` : ''}`])
  if (selected && !targets.has(selected)) choices.push([selected, `人员 ${selected} · 暂不可见`])
  const signature = JSON.stringify(choices)
  if (signature !== options) {
    options = signature
    select.replaceChildren(new Option('自动选择', ''), ...choices.map(([id, label]) => new Option(label, id)))
    select.value = selected
  }
  setText('source', source ? '动捕在线' : '等待动捕')
  element('source').dataset.state = source ? 'live' : 'pending'
  refreshMap()
  refreshControls()
}

function clearSource () {
  source = null
  select.value = ''
  syncRegions([])
  syncTargets([])
  stopFollow('等待多机位动捕结果。')
}

function syncRegions (entries) {
  regions = new Map(entries.filter(entry => regionPresets.has(entry?.code) && Number.isSafeInteger(entry.count) && entry.count >= 0)
    .map(entry => [entry.code, { ...entry, motion: Number.isFinite(entry.motion) ? entry.motion : 0 }]))
  for (const button of regionButtons) {
    const count = regions.get(button.dataset.region)?.count
    const label = count === undefined ? '—' : `${count} 人`
    const counter = button.querySelector('.follow-region-count')
    if (counter.textContent !== label) counter.textContent = label
  }
}

channel.onmessage = ({ data }) => {
  if (data?.type === 'closed' && data.stream === source?.stream) return clearSource()
  if (data?.type !== 'positions' || typeof data.stream !== 'string' || !Array.isArray(data.people) ||
      !Number.isFinite(data.at) || Math.abs(Date.now() - data.at) > sourceTimeout) return
  if (source && source.stream !== data.stream) return
  const first = !source
  const hadTargets = targets.size > 0
  source = { stream: data.stream, at: data.at, hasRegions: Array.isArray(data.regions) }
  syncRegions(source.hasRegions ? data.regions : [])
  syncTargets(data.people)
  if (!following && (first || hadTargets !== (targets.size > 0))) {
    setText('feedback', mode.value === 'regions' ? '开启自动追踪后，球机会切到最近有人活动的机位。'
      : targets.size ? '开启自动追踪后，会自动锁定范围内的人员。' : '等待人员的有效落点。')
  }
  if (following && document.hidden) drawVideo?.()
  updateFollow()
}

async function useControl (action) {
  if (!control || busy || manualPress) return
  busy = true
  refreshControls()
  try {
    await action(control)
  } catch (error) {
    stopFollow(error.message)
  } finally {
    busy = false
    refreshControls()
  }
}

async function moveToRegion (ptz, code, stillActive) {
  const target = regionPresets.get(code)
  activeRegion = null
  refreshControls()
  setText('feedback', `正在转向 ${target.label}。`)
  await sendPosition(ptz, target)
  const deadline = performance.now() + 6500
  let settled = false
  while (stillActive() && performance.now() < deadline) {
    const position = await readPosition(ptz)
    if (!stillActive()) return
    const panError = Math.abs(normalizePan(position.pan - target.pan + 180) - 180)
    const within = panError <= 1 && Math.abs(position.tilt - target.tilt) <= 0.8 && Math.abs(position.zoom - target.zoom) <= 0.15
    if (within && settled) {
      activeRegion = { code, pan: position.pan }
      setText('feedback', `已转到 ${target.label} · 水平 ${position.pan.toFixed(1)}°`)
      return
    }
    settled = within
    await new Promise(resolve => setTimeout(resolve, 350))
  }
  if (stillActive()) throw new Error(`${target.label} 未确认到位，请检查球机画面。`)
}

function updateRegionFollow (run) {
  if (!source || !source.hasRegions) {
    setText('feedback', source ? '请刷新多机位预览，接收各机位的人体检出结果。' : '等待多机位动捕。')
    return
  }
  const candidates = [...regions.values()].filter(({ count }) => count > 0)
  const activity = region => Math.max(0, region.motion - 0.021)
  candidates.sort((a, b) => activity(b) - activity(a) || b.count - a.count)
  const best = candidates[0]
  if (!best) {
    run.candidate = null
    setText('feedback', '等待配置机位检出人体。')
    return
  }
  const current = regions.get(run.region)
  // 当前区域还有人时，只有别处有明显活动才换位，避免因坐着的人数波动来回转动。
  if (best.code === run.region || (current?.count && activity(best) <= activity(current) + 0.012)) {
    run.candidate = null
    if (activeRegion?.code === run.region) {
      setText('feedback', `已转到 ${regionPresets.get(run.region).label} · 水平 ${activeRegion.pan.toFixed(1)}°`)
    }
    return
  }
  const now = performance.now()
  if (run.candidate?.code !== best.code) run.candidate = { code: best.code, since: now }
  if (run.region && (now - run.candidate.since < 260 || now - run.switchedAt < 1500)) return
  useControl(async ptz => {
    await moveToRegion(ptz, best.code, () => following === run && control === ptz)
    if (following === run) {
      run.region = best.code
      run.switchedAt = performance.now()
    }
  })
}

function updateFollow () {
  if (source && Date.now() - source.at > sourceTimeout) clearSource()
  const run = following
  if (!run || busy) return
  if (performance.now() - lastVideoAt > 2000) return stopFollow('球机画面已中断。')
  if (run.mode === 'regions') return updateRegionFollow(run)
  if (!run.last) return
  if (!run.id) {
    let nearest = Infinity
    for (const person of targets.values()) {
      const aim = aimAt(person, run.last.zoom)
      if (!aim) continue
      const distance = Math.abs(normalizePan(aim.pan - run.last.pan + 180) - 180)
      if (distance >= nearest) continue
      nearest = distance
      run.id = String(person.id)
    }
    if (run.id) refreshMap()
  }
  const target = targets.get(run.id)
  const next = aimAt(target, run.last.zoom)
  if (!next) {
    run.point = null
    const message = !source ? '等待多机位动捕。' : !run.id ? '等待追踪范围内的人员落点。'
      : target ? '已暂停，目标在标定范围外。' : '已暂停，等待原目标重新出现。'
    setText('feedback', message)
    return
  }
  // 只平滑持续可见的落点。目标重新出现时从最新有效坐标开始。
  const { x, z } = target
  run.point = run.point ? { x: (run.point.x + x) / 2, z: (run.point.z + z) / 2 } : { x, z }
  const desired = aimAt(run.point, run.last.zoom) ?? next
  setText('feedback', `正在追踪人员 ${run.id}。`)
  const panDelta = Math.abs(normalizePan(desired.pan - run.last.pan + 180) - 180)
  const now = performance.now()
  if (now - run.sentAt < moveInterval || (panDelta < 0.8 && Math.abs(desired.tilt - run.last.tilt) < 0.6)) return
  run.sentAt = now
  useControl(async ptz => {
    await sendPosition(ptz, desired)
    run.last = desired
  })
}

toggle.addEventListener('click', async () => {
  if (following) return stopFollow('自动追踪已关闭。')
  const id = select.value
  const ptz = control
  if (!ptz || toggle.disabled) return
  const run = following = { mode: mode.value, id, sentAt: -Infinity, switchedAt: -Infinity }
  if (run.mode === 'regions') {
    refreshControls()
    updateFollow()
    return
  }
  setText('feedback', '正在读取云台角度。')
  refreshControls()
  try {
    const last = await readPosition(ptz)
    if (following !== run) return
    if (document.hidden || control !== ptz) {
      return stopFollow('自动追踪已关闭，请确认球机和目标状态。')
    }
    run.last = last
    updateFollow()
  } catch (error) {
    if (following === run) stopFollow(error.message)
  }
})

mode.addEventListener('change', () => {
  setText('feedback', mode.value === 'regions' ? '开启自动追踪，或点击机位试转球机。' : '开启后根据人员落点跟随。')
  refreshControls()
})
for (const button of regionButtons) {
  button.addEventListener('click', () => useControl(ptz => moveToRegion(ptz, button.dataset.region, () => control === ptz)))
}
select.addEventListener('change', refreshMap)
select.addEventListener('change', refreshControls)
plan.addEventListener('click', event => {
  if (!event.detail) return
  const box = plan.getBoundingClientRect()
  const { left, right, top, bottom } = mapBounds
  pickedPoint = {
    x: left + (right - left) * (event.clientX - box.left) / box.width,
    z: top + (bottom - top) * (event.clientY - box.top) / box.height
  }
  refreshMap()
  refreshControls()
})
record.addEventListener('click', () => useControl(async ptz => {
  const { pan, tilt } = await readPosition(ptz)
  if (tilt < 1 || tilt > 89) throw new Error('请先将镜头对准球机下方的标定目标')
  samples.push({ floor: pickedPoint, pan, tilt })
  pickedPoint = null
  saveCalibration()
  refreshMap()
}))
undo.addEventListener('click', () => {
  samples.pop()
  saveCalibration()
  refreshMap()
  refreshControls()
})
function stopManual () {
  const press = manualPress
  if (!press || press.stopping) return
  press.stopping = true
  delete press.button.dataset.active
  // 松手就发送停止指令，无需等待启动指令应答。
  press.ptz.stop(press.command).catch(error => {
    if (control === press.ptz) setText('feedback', error.message)
  }).finally(() => {
    manualPress = null
    refreshControls()
  })
  refreshControls()
}

function startManual (button, input) {
  if (!control || document.hidden || button.disabled || manualPress) return false
  const press = manualPress = { button, input, command: Number(button.dataset.ptz), ptz: control }
  activeRegion = null
  button.dataset.active = 'true'
  refreshControls()
  press.ptz.start(press.command).catch(error => {
    if (manualPress !== press || press.stopping) return
    stopManual()
    if (control === press.ptz) setText('feedback', error.message)
  })
  return true
}

for (const button of ptzButtons) {
  button.addEventListener('pointerdown', event => {
    if (event.button === 0 && event.isPrimary && startManual(button, event.pointerId)) {
      button.setPointerCapture(event.pointerId)
    }
  })
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    button.addEventListener(type, event => {
      if (manualPress?.button === button && manualPress.input === event.pointerId) stopManual()
    })
  }
  button.addEventListener('keydown', event => {
    if (event.key !== ' ' && event.key !== 'Enter') return
    event.preventDefault()
    if (!event.repeat) startManual(button, event.key)
  })
  button.addEventListener('keyup', event => {
    if (event.key !== ' ' && event.key !== 'Enter') return
    event.preventDefault()
    if (manualPress?.button === button && manualPress.input === event.key) stopManual()
  })
  button.addEventListener('blur', () => {
    if (manualPress?.button === button) stopManual()
  })
  button.addEventListener('contextmenu', event => event.preventDefault())
}

const clock = setInterval(() => {
  if (document.hidden && !following) return
  if (manualPress && performance.now() - lastVideoAt > 2000) stopManual()
  channel.postMessage({ type: 'watch' })
  updateFollow()
}, 60)

window.addEventListener('blur', stopManual)
document.addEventListener('visibilitychange', () => { if (document.hidden) stopManual() })
window.addEventListener('pagehide', () => {
  stopManual()
  following = null
  control = null
  lookup.abort()
  closeCamera?.()
  clearInterval(clock)
  channel.close()
})
window.addEventListener('pageshow', ({ persisted }) => { if (persisted) location.reload() })

renderOfficePlan().catch(async () => {
  if (lookup.signal.aborted) return
  try {
    await element('plan-fallback').decode()
    planReady = true
    setText('plan-status', '办公室模型加载失败，当前显示备用平面图。')
  } catch {
    setText('plan-status', '办公室平面图加载失败。')
  }
}).finally(() => {
  if (lookup.signal.aborted) return
  refreshMap()
  refreshControls()
})

listCameras(lookup.signal).then(cameras => {
  const matches = [...cameras.values()].filter(({ name }) => name === settings.entrance?.name)
  if (matches.length !== 1) throw new Error(matches.length ? '设备目录存在重名的入口球机' : '设备目录未找到入口球机')
  camera = matches[0]
  loadCalibration()
  closeCamera = openCamera(video, camera, {
    onStatus: message => videoStatus('连接中', 'pending', message),
    onBackgroundRenderer: draw => { drawVideo = draw },
    onFrame (at, width, height, sample) {
      const resumed = at - lastVideoAt > 1000
      lastVideoAt = at
      if (sample?.angles) showAngles(sample.angles)
      if (resumed) {
        videoStatus(sampleMode ? '示例球机' : '实时', 'live')
        refreshControls()
      }
    },
    onPtzReady (ptz) {
      control = ptz
      refreshControls()
    },
    onError (message) {
      control = null
      stopManual()
      stopFollow(message)
      videoStatus('连接中断', 'error', message)
    }
  })
}).catch(error => {
  if (!lookup.signal.aborted) videoStatus('连接失败', 'error', error.message)
})
