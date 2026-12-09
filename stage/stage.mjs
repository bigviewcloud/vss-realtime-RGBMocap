import settings from './settings.mjs'
import {
  ACESFilmicToneMapping, Box3, CircleGeometry, Color, DirectionalLight, GridHelper, HemisphereLight,
  Mesh, MeshBasicMaterial, PerspectiveCamera, Scene, Vector3, WebGLRenderer
} from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { clone } from 'three/addons/utils/SkeletonUtils.js'
import { poseColors } from '../pose-tracker.mjs'
import { LiveCharacter } from './character.mjs'
import { initialCalibration, installCalibrationEditor, mapCameraGround, officeCameras } from './calibration.mjs'

const element = id => document.getElementById(id)
const viewport = element('viewport')
const state = element('connection')
const notice = element('scene-message')
const hint = element('hint')
const list = element('people')
const labels = element('avatar-labels')
const requireFootPoints = element('require-foot-points')
const calibrationButton = element('open-calibration')
element('demo-link').href = '/'
element('ptz-link').hidden = !settings.entrance

const multiMode = new URLSearchParams(location.search).get('mode') === 'multi'
const channel = new BroadcastChannel('realtime-mocap-avatar')
const timeout = 1250
const holdPersonMs = 650
const slotCount = poseColors.length * (multiMode ? officeCameras.length : 1)
const slots = Array.from({ length: slotCount }, (_, index) => index)
const adultHeights = [1.68, 1.71, 1.74, 1.77]
const receivedAt = []
const retiredActors = new Set()
let lastMessageAt = 0
let current
let applied = 0
const profiles = new Map(officeCameras.map(({ name }) => [name, initialCalibration(name)]))
function getCalibration (name) {
  if (!profiles.has(name)) profiles.set(name, initialCalibration(name))
  return profiles.get(name)
}
const startHint = multiMode ? '开始检测后，角色会出现在已标定的区域。' : '在同一浏览器的动捕 Demo 中点击「开始检测」。'
let multiCamera

function status (label, kind) {
  if (state.textContent !== label) state.textContent = label
  if (state.dataset.state !== kind) state.dataset.state = kind
}

function clear () {
  current = null
  receivedAt.length = 0
  retiredActors.clear()
  element('source').textContent = '—'
  element('rate').textContent = '—'
  element('position-mode').textContent = '—'
  calibrationButton.disabled = true
  hint.textContent = startHint
  status('等待骨骼', 'pending')
}

function receivePose (data) {
  if (data?.type === 'clear' && data.stream === current?.stream) {
    clear()
    return
  }
  if (data?.type !== 'pose' || typeof data.stream !== 'string' || typeof data.camera !== 'string' ||
    !Number.isInteger(data.frame) ||
    !Array.isArray(data.people) || data.people.length > slots.length) return
  const now = performance.now()
  if (current?.stream && current.stream !== data.stream && now - lastMessageAt < timeout) return
  if (current?.stream === data.stream && data.frame <= current.frame) return
  const people = new Map()
  for (const person of data.people) {
    if (Number.isInteger(person?.trackId) && person.trackId > 0 &&
      Array.isArray(person.joints) && person.joints.length === 33) people.set(person.trackId, person)
  }
  if (!people.size) return
  if (current?.stream && current.stream !== data.stream) clear()
  current = { ...data, people }
  if (multiMode && Array.isArray(data.retiredTrackIds)) {
    for (const id of data.retiredTrackIds) retiredActors.add(id)
  }
  lastMessageAt = now
  receivedAt.push(now)
  if (receivedAt.length > 24) receivedAt.shift()
  element('source').textContent = data.camera
  if (!multiMode) {
    calibrationButton.disabled = Boolean(getCalibration(data.camera)?.preset)
    element('position-mode').textContent = singleCameraCalibration(data.camera) ? '地面定位' : '相对位置'
  }
}

function requestRelayImage (name, signal) {
  return new Promise((resolve, reject) => {
    const requestId = `frame-${performance.timeOrigin}-${performance.now()}`
    const guidance = '请在同一浏览器的动捕页开始当前机位的检测。'
    const timer = setTimeout(() => finish(null), 4500)
    const aborted = () => finish(null)
    function receive ({ data }) {
      if (data?.type === 'calibration-image' && data.requestId === requestId) finish(data)
    }
    function finish (data) {
      clearTimeout(timer)
      channel.removeEventListener('message', receive)
      signal.removeEventListener('abort', aborted)
      if (data?.camera === name && data.image instanceof Blob) resolve(data)
      else reject(new Error(guidance))
    }
    signal.addEventListener('abort', aborted, { once: true })
    channel.addEventListener('message', receive)
    channel.postMessage({ type: 'calibration-request', requestId, camera: name })
  })
}

const openCalibration = installCalibrationEditor({
  requestImage: (name, signal) => multiMode ? multiCamera.requestImage(name, signal) : requestRelayImage(name, signal),
  getCalibration: name => multiMode ? multiCamera?.activeCalibration(name) : getCalibration(name),
  applyCalibration (name, profile) {
    profiles.set(name, profile)
    multiCamera?.refreshCalibration(name)
    clear()
  }
})

function singleCameraCalibration (name) {
  const profile = getCalibration(name)
  return profile?.preset ? null : profile
}

if (multiMode) {
  document.querySelector('.workspace').dataset.view = 'multi'
  const link = element('scene-mode-link')
  link.href = '/stage/'
  link.textContent = '单机位预览'
  element('stage-title').textContent = '多机位角色预览'
  element('foot-point-option').hidden = false
  element('multi-toggle').hidden = false
  calibrationButton.hidden = true
  element('multi-camera-section').hidden = false
  hint.textContent = startHint
  import('./multi-camera.mjs').then(({ mountMultiCamera }) => {
    multiCamera = mountMultiCamera({ getCalibration, openCalibration, requireFootPoints, onPose: receivePose, onClear: clear })
  }).catch(error => {
    const message = element('multi-error')
    message.textContent = `多机位预览加载失败：${error.message}`
    message.hidden = false
  })
} else {
  calibrationButton.addEventListener('click', () => { if (current?.camera) openCalibration(current.camera) })
  channel.onmessage = ({ data }) => receivePose(data)
}
// 三维预览在前台时，原动捕标签页仍可接着推理。
const poll = setInterval(() => {
  if (!document.hidden) channel.postMessage({ type: 'watch' })
}, 34)
window.addEventListener('pagehide', ({ persisted }) => {
  if (persisted) return
  clearInterval(poll)
  channel.close()
})

async function createScene () {
  const scene = new Scene()
  scene.background = new Color(0x18282f)
  scene.add(new HemisphereLight(0xe4f4ff, 0x445252, 2.05))
  const key = new DirectionalLight(0xffead7, 2.65)
  key.position.set(4, 8, 6)
  scene.add(key)
  const fill = new DirectionalLight(0x90cfff, 1.25)
  fill.position.set(-5, 4, -2)
  scene.add(fill)
  const grid = new GridHelper(34, 34, 0x37545a, 0x273f46)
  grid.position.y = -0.21
  scene.add(grid)

  const renderer = new WebGLRenderer({ antialias: true })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.4))
  renderer.toneMapping = ACESFilmicToneMapping
  renderer.toneMappingExposure = 1.05
  viewport.append(renderer.domElement)
  const camera = new PerspectiveCamera(44, 1, 0.1, 80)
  const controls = new OrbitControls(camera, renderer.domElement)
  let showingDefaultView = true
  let needsRender = true
  let viewWidth, viewHeight
  controls.enableDamping = true
  controls.minDistance = 2.5
  controls.maxDistance = 45
  controls.maxPolarAngle = Math.PI * 0.47
  controls.addEventListener('start', () => { showingDefaultView = false })
  controls.addEventListener('change', () => { needsRender = true })
  renderer.domElement.addEventListener('webglcontextrestored', () => { needsRender = true })

  function resetView () {
    controls.enableDamping = false
    controls.update()
    if (multiMode) {
      // 窄屏按办公室画幅调整俯视距离。
      const height = 16.6 * Math.max(1, 1.42 / camera.aspect)
      controls.target.set(0, 0, 0)
      camera.position.set(0, height, 0.001)
    } else {
      controls.target.set(0, 0.3, 0)
      camera.position.set(7.2, 12.4, 16.6)
    }
    controls.update()
    controls.enableDamping = true
    showingDefaultView = true
    needsRender = true
  }
  element('reset-view').addEventListener('click', resetView)

  const resize = () => {
    const { clientWidth, clientHeight } = viewport
    if (!clientWidth || !clientHeight) return
    if (viewWidth === clientWidth && viewHeight === clientHeight) return
    viewWidth = clientWidth
    viewHeight = clientHeight
    camera.aspect = clientWidth / clientHeight
    camera.updateProjectionMatrix()
    renderer.setSize(clientWidth, clientHeight, false)
    if (multiMode && showingDefaultView) resetView()
    needsRender = true
  }
  new ResizeObserver(resize).observe(viewport)
  resize()
  if (!multiMode) resetView()

  const loader = new GLTFLoader()
  const [room, adult] = await Promise.all([
    loader.loadAsync(element('office-model-download').getAttribute('href')),
    loader.loadAsync('/adult-character.glb?v=rocketbox-male-adult-16')
  ])
  const upperWalls = room.scene.getObjectByName('Walls_Upper')
  if (upperWalls) upperWalls.visible = false
  scene.add(room.scene)
  notice.hidden = true

  const actors = new Map()
  const contactGeometry = new CircleGeometry(0.38, 24)
  const projected = new Vector3()
  const focus = element('focus-avatar')
  function focusOn (entries) {
    const bounds = new Box3()
    for (const { avatar } of entries) {
      if (avatar.root.visible) bounds.expandByPoint(avatar.root.position)
    }
    if (bounds.isEmpty()) return
    showingDefaultView = false
    bounds.getCenter(controls.target)
    controls.target.y = 0.9
    const spread = bounds.max.x - bounds.min.x
    camera.position.copy(controls.target).add(new Vector3(1.55, 1.15, 3.4 + spread * 1.25))
    controls.update()
  }
  focus.addEventListener('click', () => focusOn(actors.values()))

  function hasAnchor (person) {
    return Number.isFinite(person.anchor?.x) && Number.isFinite(person.anchor?.y)
  }

  function addActor (person) {
    const id = person.trackId
    const color = /^#[0-9a-f]{6}$/i.test(person.color) ? person.color : '#74e2c7'
    const used = new Set([...actors.values()].map(actor => actor.slot))
    const slot = slots.find(candidate => !used.has(candidate))
    const anchor = hasAnchor(person) ? person.anchor : { x: (slot + 0.5) / slots.length, y: 1 }
    const avatar = new LiveCharacter(clone(adult.scene), {
      anchor, floor: person.floor, height: adultHeights[(id - 1) % adultHeights.length]
    })
    avatar.root.name = `人员 ${id}`
    scene.add(avatar.root)
    const contact = new Mesh(contactGeometry, new MeshBasicMaterial({
      color, transparent: true, opacity: 0.37, depthWrite: false
    }))
    contact.rotation.x = -Math.PI / 2
    scene.add(contact)

    const label = document.createElement('span')
    label.className = 'avatar-label'
    label.dataset.trackId = id
    label.style.setProperty('--person-color', color)
    label.textContent = `#${id}`
    labels.append(label)
    const row = document.createElement('li')
    row.dataset.trackId = id
    const button = document.createElement('button')
    button.type = 'button'
    button.style.setProperty('--person-color', color)
    button.title = `聚焦人员 ${id}`
    const activity = document.createElement('span')
    button.append(`人员 ${id}`, activity)
    row.append(button)
    list.append(row)
    const entry = { avatar, contact, label, row, activity, slot }
    button.addEventListener('click', () => focusOn([entry]))
    actors.set(id, entry)
    return entry
  }

  function removeActor (id, entry) {
    entry.avatar.dispose()
    entry.contact.removeFromParent()
    entry.contact.material.dispose()
    entry.label.remove()
    entry.row.remove()
    actors.delete(id)
    needsRender = true
  }

  function syncPeople () {
    for (const id of retiredActors) {
      const entry = actors.get(id)
      if (entry) removeActor(id, entry)
    }
    retiredActors.clear()
    const incoming = [...current.people].filter(([id]) => !actors.has(id)).length
    const overflow = actors.size + incoming - slots.length
    if (overflow > 0) {
      const stale = [...actors].filter(([id]) => !current.people.has(id)).sort((a, b) => a[1].seenAt - b[1].seenAt)
      for (const [id, entry] of stale.slice(0, overflow)) removeActor(id, entry)
    }
    for (const [id, sample] of current.people) {
      const preview = multiMode && !sample.floor
      const profile = multiMode ? null : singleCameraCalibration(current.camera)
      const useGroundPosition = !preview && (multiMode || Boolean(profile))
      const floor = multiMode ? sample.floor : useGroundPosition
        ? mapCameraGround(profile, sample.ground, current.imageSize) : null
      const person = { ...sample, useGroundPosition, floor, preview }
      const entry = actors.get(id) || addActor(person)
      entry.pose = person
      const label = preview ? `#${id} · 预览` : `#${id}`
      if (entry.label.textContent !== label) entry.label.textContent = label
      entry.label.dataset.preview = String(preview)
      entry.frame = current.frame
      entry.seenAt = lastMessageAt
      entry.located ||= useGroundPosition ? Boolean(floor) : hasAnchor(person)
      if (floor) entry.station = floor.station
      entry.avatar.root.visible = !useGroundPosition || entry.located
      entry.contact.visible = entry.avatar.root.visible
    }
  }

  function positionLabel (entry) {
    entry.avatar.head.getWorldPosition(projected)
    projected.y += entry.avatar.height * 0.23
    projected.project(camera)
    const shown = entry.avatar.root.visible &&
      Math.abs(projected.x) <= 1 && Math.abs(projected.y) <= 1 && Math.abs(projected.z) <= 1
    entry.label.hidden = !shown
    if (shown) {
      const x = (projected.x + 1) * viewWidth / 2
      const y = (1 - projected.y) * viewHeight / 2
      entry.label.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -100%)`
    }
  }

  let lastRender
  let lastRate = 0
  let renderedStream
  let renderedFrame
  renderer.setAnimationLoop(() => {
    const now = performance.now()
    if (current && now - lastMessageAt > timeout) clear()
    const locationStatus = multiCamera?.update(now)
    if (renderedStream !== current?.stream) {
      for (const [id, entry] of actors) removeActor(id, entry)
      renderedStream = current?.stream
      renderedFrame = undefined
    }
    const fresh = current && current.frame !== renderedFrame
    if (fresh) {
      syncPeople()
      renderedFrame = current.frame
    }
    const delta = (now - (lastRender ?? now - 16)) / 1000
    let live = false
    let appliedFrame = false
    let previewCount = 0

    controls.update()
    if (actors.size) camera.updateMatrixWorld()
    for (const [id, entry] of actors) {
      const age = now - entry.seenAt

      if ((entry.pose.preview && requireFootPoints.checked) || age > holdPersonMs) {
        removeActor(id, entry)
        continue
      }
      const held = entry.frame !== current.frame || age > 250
      const positionHeld = entry.pose.positionHeld === true
      if (entry.pose.preview) previewCount++
      const driven = entry.avatar.update(entry.pose, delta)
      const { position } = entry.avatar.root
      entry.contact.position.set(position.x, 0.006, position.z)
      entry.label.dataset.held = String(held || positionHeld)
      positionLabel(entry)
      let activity = held ? '暂时遮挡' : !entry.located ? '等待定位' : driven ? '实时' : '等待关节'
      if (entry.pose.preview) activity = held ? '预览 · 暂时遮挡' : '姿态预览'
      if (!held) {
        if (entry.pose.useGroundPosition) {
          activity = entry.pose.floor ? entry.station : entry.pose.ground ? '标定范围外' : '等待可见脚点'
          if (positionHeld) activity = '脚点遮挡 · 保留位置'
        }
        if (multiMode && entry.pose.sourceCamera) {
          const source = officeCameras.find(camera => camera.name === entry.pose.sourceCamera)
          activity = `${activity} · ${source.code}`
        }
      }
      if (entry.activity.textContent !== activity) entry.activity.textContent = activity
      if (!held && (!positionHeld || !requireFootPoints.checked) && driven && entry.avatar.root.visible) live = true
      if (fresh && entry.frame === current.frame && driven && entry.avatar.root.visible) {
        appliedFrame = true
        window.dispatchEvent(new CustomEvent('mocap:character-frame', {
          detail: { camera: entry.pose.sourceCamera || current.camera, contributingCameras: entry.pose.contributingCameras,
            trackId: id, frame: current.frame, drivenJoints: driven,
            position: position.toArray(), grounded: Boolean(entry.pose.floor) && !positionHeld,
            workstation: entry.station }
        }))
      }
    }
    lastRender = now
    if (needsRender || actors.size) {
      renderer.render(scene, camera)
      needsRender = false
    }
    list.hidden = focus.disabled = !actors.size
    if (element('people-count').textContent !== String(actors.size)) element('people-count').textContent = actors.size
    if (multiMode) {
      const mode = [actors.size > previewCount && '地面坐标融合',
        previewCount && '姿态预览'].filter(Boolean).join(' / ') || '—'
      const positioning = element('position-mode')
      if (positioning.textContent !== mode) positioning.textContent = mode
    }
    const tip = actors.size
      ? (multiMode ? '点击人员可聚焦角色。人员列表显示工位和当前定位机位。' : '编号对应动捕画面，点击可聚焦该角色。')
      : startHint
    if (hint.textContent !== tip) hint.textContent = tip
    if (appliedFrame) element('applied').textContent = ++applied
    if (current) {
      const pending = locationStatus || (multiMode || getCalibration(current.camera) ? '等待脚部定位' : '等待可见关节')
      status(live ? '实时驱动' : pending, live ? 'live' : 'pending')
    } else status(locationStatus || '等待骨骼', 'pending')
    if (now - lastRate >= 300) {
      lastRate = now
      const duration = receivedAt.at(-1) - receivedAt[0]
      element('rate').textContent = duration > 0 ? `${((receivedAt.length - 1) * 1000 / duration).toFixed(1)} fps` : '—'
    }
  })
}

createScene().catch(error => {
  console.error(error)
  notice.textContent = '场景加载失败，请检查 WebGL 或刷新页面'
  status('加载失败', 'error')
})
