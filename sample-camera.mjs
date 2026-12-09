import { Color, DirectionalLight, HemisphereLight, MathUtils, Scene, Vector3, WebGLRenderer } from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { clone } from 'three/addons/utils/SkeletonUtils.js'
import { LiveCharacter } from './character.mjs'
import { imagePoint, sampleCamera, sampleEntrance, sampleViews } from './sample-layout.mjs'

let worldPromise
const heightOptions = [1.68, 1.76, 1.72]
const shirts = [0x173e67, 0x316656, 0xa65d43]
const motions = [
  { x: 2, z: 1.15, phase: 0 },
  { x: 4, z: -0.85, phase: 1.8 },
  { x: -3.7, z: 2.1, phase: 3.1 }
]

async function createWorld () {
  const loader = new GLTFLoader()
  const [office, figure] = await Promise.all([
    loader.loadAsync('/office-plan.glb'), loader.loadAsync('/adult-character.glb')
  ])
  const scene = new Scene()
  scene.background = new Color(0xcbd6d9)
  scene.add(office.scene)
  office.scene.getObjectByName('Walls_Upper').visible = false
  scene.add(new HemisphereLight(0xebf8ff, 0x63716a, 2.3))
  const light = new DirectionalLight(0xfff4e4, 2.6)
  light.position.set(4, 8, 5)
  scene.add(light)
  const actors = heightOptions.map((height, index) => {
    const model = clone(figure.scene)
    model.traverse(node => {
      if (!node.isMesh) return
      const tint = material => {
        const shade = material.clone()
        shade.color.lerp(new Color(shirts[index]), 0.28)
        return shade
      }
      node.material = Array.isArray(node.material) ? node.material.map(tint) : tint(node.material)
    })
    const actor = new LiveCharacter(model, { height, floor: motions[index] })
    scene.add(actor.root)
    return actor
  })
  return { scene, actors, renderer: new WebGLRenderer({ antialias: true }) }
}

function poseAt (time, index) {
  const center = motions[index]
  const travel = Math.sin(time / 3.1 + center.phase)
  const phase = time * 5.4 + center.phase
  const swing = Math.sin(phase)
  const direction = Math.cos(time / 3.1 + center.phase) < 0 ? -1 : 1
  const floor = { x: center.x + (index === 2 ? 0.8 : 1.45) * travel, z: center.z }
  const joints = Array.from({ length: 33 }, () => new Vector3(floor.x + 0.09 * direction, 1.57, floor.z))
  const joint = (number, advance, y, across = 0) => {
    joints[number].set(floor.x + advance * direction, y, floor.z + across * direction)
  }
  for (const [side, sign] of [[0, -1], [1, 1]]) {
    const stride = swing * sign
    const lift = Math.max(0, Math.cos(phase) * sign) * 0.12
    const offset = 0.11 * sign
    joint(11 + side, 0, 1.38, 0.18 * sign)
    joint(13 + side, -stride * 0.16, 1.11, 0.23 * sign)
    joint(15 + side, 0.08 - stride * 0.25, 0.9, 0.22 * sign)
    for (const hand of [17, 19, 21]) joints[hand + side].copy(joints[15 + side])
    joint(23 + side, 0, 0.94, offset)
    joint(25 + side, stride * 0.17 + 0.05, 0.51 + lift * 0.55, offset)
    joint(27 + side, stride * 0.34, 0.08 + lift, offset)
    joint(29 + side, stride * 0.34 - 0.065, lift, offset)
    joint(31 + side, stride * 0.34 + 0.085, lift, offset)
  }
  return { floor, joints }
}

function relativePose ({ floor, joints }, rightX = 1, rightZ = 0) {
  return joints.map(point => {
    const x = point.x - floor.x
    const z = point.z - floor.z
    return { x: rightX * x + rightZ * z, y: 0.94 - point.y,
      z: rightZ * x - rightX * z, visibility: 1 }
  })
}

function createSamplePtz (camera) {
  const position = { ...sampleEntrance.presets.A }
  const target = { ...position }
  const directions = {
    8: ['pan', -42], 2: ['pan', 42], 1: ['tilt', -32], 4: ['tilt', 32], 32: ['zoom', 1.5], 16: ['zoom', -1.5]
  }
  const wrap = angle => (angle % 360 + 360) % 360
  const approach = (value, goal, step) => value + MathUtils.clamp(goal - value, -step, step)
  let pressed
  let updatedAt = performance.now()

  function update () {
    const at = performance.now()
    const seconds = Math.min(0.1, (at - updatedAt) / 1000)
    updatedAt = at
    if (pressed) {
      const [axis, speed] = pressed
      target[axis] += speed * seconds
    }
    target.pan = wrap(target.pan)
    target.tilt = MathUtils.clamp(target.tilt, 1, 85)
    target.zoom = MathUtils.clamp(target.zoom, 1, 4)
    const turn = wrap(target.pan - position.pan + 180) - 180
    position.pan = wrap(approach(position.pan, position.pan + turn, 120 * seconds))
    position.tilt = approach(position.tilt, target.tilt, 85 * seconds)
    position.zoom = approach(position.zoom, target.zoom, 4 * seconds)
  }

  return {
    async read () {
      update()
      return { ReturnValue: [position.pan, position.tilt, position.zoom].join(' ') }
    },
    async move (angles) {
      update()
      const [pan, tilt, zoom] = angles.trim().split(/\s+/).map(Number)
      Object.assign(target, { pan, tilt, zoom })
    },
    async start (code) {
      update()
      pressed = directions[code]
    },
    async stop () {
      update()
      pressed = null
      Object.assign(target, position)
    },
    apply () {
      update()
      const pan = MathUtils.degToRad(position.pan)
      const tilt = MathUtils.degToRad(position.tilt)
      const { x, y, z } = camera.position
      camera.lookAt(x + Math.sin(pan) * Math.cos(tilt), y - Math.sin(tilt), z - Math.cos(pan) * Math.cos(tilt))
      camera.updateMatrixWorld()
      if (camera.zoom !== position.zoom) {
        camera.zoom = position.zoom
        camera.updateProjectionMatrix()
      }
      return { ...position }
    }
  }
}

export function openSampleCamera (canvas, device, { onFrame, onStatus, onError, onBackgroundRenderer, onPtzReady, previewWidth }) {
  const view = device.id === sampleEntrance.code ? sampleEntrance : sampleViews.find(item => item.name === device.name)
  const camera = sampleCamera(view)
  const ptz = view === sampleEntrance ? createSamplePtz(camera) : null
  const right = new Vector3().setFromMatrixColumn(camera.matrixWorld, 0).setY(0).normalize()
  const width = Math.min(previewWidth || view.width, view.width)
  const height = Math.round(width * view.height / view.width)
  const ctx = canvas.getContext('2d', { alpha: false })
  canvas.width = width
  canvas.height = height
  let world
  let frame
  let closed = false
  let last = -Infinity
  let reportPtz = onPtzReady
  function draw (timestamp = performance.now()) {
    if (!world || closed || timestamp - last < 64) return
    last = timestamp
    const t = (performance.timeOrigin + timestamp) / 1000
    const poses = world.actors.map((actor, index) => {
      const pose = poseAt(t, index)
      actor.update({ floor: pose.floor, joints: relativePose(pose) }, 0.1)
      return pose
    })
    const angles = ptz?.apply()
    if (angles) right.setFromMatrixColumn(camera.matrixWorld, 0).setY(0).normalize()
    const surface = world.renderer.domElement
    if (surface.width !== width || surface.height !== height) world.renderer.setSize(width, height, false)
    world.renderer.render(world.scene, camera)
    ctx.drawImage(surface, 0, 0)
    ctx.font = '600 13px system-ui'
    ctx.fillStyle = '#12252d'
    ctx.fillRect(10, 9, 92, 24)
    ctx.fillStyle = '#bdf2df'
    ctx.fillText(ptz ? '示例球机' : '示例画面  ' + view.code, 18, 26)
    const landmarks = []
    const worldLandmarks = []
    for (const pose of poses) {
      const projected = pose.joints.map(({ x, y, z }) => {
        const point = imagePoint(camera, x, y, z)
        return { ...point, visibility: point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1 && point.z < 1 ? 1 : 0 }
      })
      if (!projected[23].visibility || !projected[24].visibility || !projected[11].visibility || !projected[12].visibility) continue
      landmarks.push(projected)
      worldLandmarks.push(relativePose(pose, right.x, right.z))
    }
    onFrame(timestamp, view.width, view.height, { type: 'result', timestampMs: timestamp,
      landmarks, worldLandmarks, inferenceMs: null, analysisMode: 'sample', angles })
    if (ptz && reportPtz) {
      reportPtz(ptz)
      reportPtz = null
    }
  }
  function animate (timestamp) {
    draw(timestamp)
    if (!closed) frame = requestAnimationFrame(animate)
  }
  onStatus('正在加载示例画面')
  worldPromise ??= createWorld().catch(error => { worldPromise = null; throw error })
  worldPromise.then(result => {
    if (closed) return
    world = result
    frame = requestAnimationFrame(animate)
  }).catch(() => { if (!closed) onError('示例场景加载失败，请检查 WebGL') })
  onBackgroundRenderer?.(draw)
  return () => {
    closed = true
    cancelAnimationFrame(frame)
  }
}
