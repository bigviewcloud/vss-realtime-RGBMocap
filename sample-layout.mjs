import { PerspectiveCamera, Vector3 } from 'three'

export const planWidth = 760
export const planHeight = 440
export const metersPerPixel = 0.02
export const planGround = (x, y) => ({ x: (x - planWidth / 2) * metersPerPixel, z: (y - planHeight / 2) * metersPerPixel })

export const sampleViews = [
  { code: 'A', name: '办公区 A', width: 960, height: 540,
    eye: [6.4, 5.6, 6.2], aim: [2.3, 0.35, -0.35], corners: [[-0.9, -1.28], [6.05, -1.28], [6.05, 1.56], [-0.9, 1.56]] },
  { code: 'B', name: '工位区 B', width: 960, height: 540,
    eye: [2, 5.5, -6.8], aim: [2.8, 0.4, 0], corners: [[0, -2.6], [6.2, -2.6], [6.2, 2.1], [0, 2.1]] },
  { code: 'C', name: '门厅 C', width: 960, height: 540,
    eye: [-7.3, 5.4, 4.7], aim: [-3.3, 0.4, 1.7], corners: [[-6.6, -1], [-1.2, -1], [-1.2, 2.7], [-6.6, 2.7]] },
  { code: 'D', name: '细节 D', width: 960, height: 540,
    eye: [8.5, 4.2, -1], aim: [3.6, 0.5, 0.5], corners: [[1.5, -1.65], [5.8, -1.65], [5.8, 1.9], [1.5, 1.9]] }
]

const entranceEye = [-5.9, 3.4, 3.85]
const degrees = 180 / Math.PI

function entranceAim ({ x, z }, zoom) {
  const [cameraX, cameraY, cameraZ] = entranceEye
  const east = x - cameraX
  const north = cameraZ - z
  return {
    pan: (Math.atan2(east, north) * degrees + 360) % 360,
    tilt: Math.atan2(cameraY - 1.25, Math.hypot(east, north)) * degrees,
    zoom
  }
}

export const sampleEntrance = {
  code: 'PTZ',
  name: '入口球机',
  eye: entranceEye,
  aim: [1.9, 1.25, 1.15],
  width: 960,
  height: 540,
  presets: {
    A: entranceAim({ x: 1.9, z: 1.15 }, 1.6),
    B: entranceAim({ x: 4.25, z: -0.85 }, 1.9),
    C: entranceAim({ x: -3.7, z: 2.1 }, 1.05),
    D: entranceAim({ x: 4.3, z: 1.1 }, 2.15)
  },
  calibration: [
    { x: -5, z: -2.8 }, { x: 6.4, z: -2.8 }, { x: 6.4, z: 3.25 }, { x: -5, z: 3.25 }
  ].map(floor => ({ floor, ...entranceAim(floor, 1) }))
}

export function sampleCamera (view) {
  const camera = new PerspectiveCamera(55, view.width / view.height, 0.1, 60)
  camera.position.set(...view.eye)
  camera.lookAt(...view.aim)
  camera.updateMatrixWorld()
  return camera
}

export function imagePoint (camera, x, y, z) {
  const point = new Vector3(x, y, z).project(camera)
  return { x: 0.5 + point.x / 2, y: 0.5 - point.y / 2, z: point.z }
}
