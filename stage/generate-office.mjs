import { writeFile } from 'node:fs/promises'
import {
  BoxGeometry, CylinderGeometry, DodecahedronGeometry, ExtrudeGeometry, Group, Matrix4,
  Mesh, MeshStandardMaterial, Shape
} from 'three'
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'

if (typeof FileReader === 'undefined') {
  globalThis.FileReader = class {
    async readAsArrayBuffer (blob) {
      this.result = await blob.arrayBuffer()
      this.onloadend?.()
    }
  }
}

import { planWidth, planHeight, metersPerPixel } from '../sample-layout.mjs'
const scale = metersPerPixel
const width = planWidth
const depth = planHeight
const x = pixel => (pixel - width / 2) * scale
const z = pixel => (pixel - depth / 2) * scale
const root = new Group()
root.name = 'Example_Office'
const mats = Object.fromEntries(Object.entries({
  slab: 0x8b9295, tile: 0x5b6267, seam: 0x51585d, wall: 0xe5e7e5, glazing: 0x355d71,
  wood: 0x613f2e, woodEdge: 0x493023, pale: 0xf3efe6, metal: 0x737e82, black: 0x1d2331,
  screen: 0x152e43, green: 0x53ac55, leaves: 0x567647, leafLight: 0x82985c,
  pot: 0xdfddd1, stoolRed: 0xb45254, stoolOchre: 0xc89650
}).map(([name, color]) => [name, new MeshStandardMaterial({ name, color, roughness: 0.79 })]))
const rotate = new Matrix4()
const translate = new Matrix4()

function layer (name) {
  const group = new Group()
  group.name = name
  root.add(group)
  return { group, batches: new Map() }
}

function add (target, material, geometry, position, yaw = 0) {
  geometry.applyMatrix4(rotate.makeRotationY(yaw))
  geometry.applyMatrix4(translate.makeTranslation(...position))
  if (!target.batches.has(material)) target.batches.set(material, [])
  target.batches.get(material).push(geometry)
}

function box (target, material, pixels, height, bottom = 0) {
  const [left, top, right, lower] = pixels
  add(target, material, new BoxGeometry((right - left) * scale, height, (lower - top) * scale),
    [x((left + right) / 2), bottom + height / 2, z((top + lower) / 2)])
}

function fixture (target, cx, cy, yaw) {
  const cos = Math.cos(yaw), sin = Math.sin(yaw)
  return (material, geometry, dx, height, dz) => add(target, material, geometry,
    [x(cx) + dx * cos + dz * sin, height, z(cy) - dx * sin + dz * cos], yaw)
}

function chair (target, cx, cy, yaw, material = 'black') {
  const part = fixture(target, cx, cy, yaw)
  part(material, new BoxGeometry(0.48, 0.10, 0.46), 0, 0.48, 0)
  part(material, new BoxGeometry(0.46, 0.38, 0.085), 0, 0.66, 0.22)
  part('metal', new CylinderGeometry(0.038, 0.052, 0.34, 7), 0, 0.23, 0)
  part('black', new BoxGeometry(0.49, 0.06, 0.085), 0, 0.07, 0)
  part('black', new BoxGeometry(0.085, 0.06, 0.48), 0, 0.07, 0)
}

function monitor (target, cx, cy, yaw) {
  const part = fixture(target, cx, cy, yaw)
  part('black', new BoxGeometry(0.25, 0.023, 0.16), 0, 0.755, 0)
  part('metal', new BoxGeometry(0.044, 0.17, 0.048), 0, 0.843, 0.025)
  part('black', new BoxGeometry(0.38, 0.23, 0.046), 0, 0.992, 0.026)
  part('screen', new BoxGeometry(0.34, 0.193, 0.005), 0, 0.99, -0.001)
  part('metal', new BoxGeometry(0.26, 0.014, 0.09), 0, 0.754, -0.22)
}

function plant (target, cx, cy, base = 0) {
  const part = fixture(target, cx, cy, 0)
  part('pot', new CylinderGeometry(0.11, 0.078, 0.16, 8), 0, base + 0.08, 0)
  part('leaves', new DodecahedronGeometry(0.13), -0.052, base + 0.24, 0.032)
  part('leafLight', new DodecahedronGeometry(0.12), 0.069, base + 0.31, 0)
  part('leaves', new DodecahedronGeometry(0.09), 0.035, base + 0.41, -0.021)
}

function desk (target, bounds, material = 'pale') {
  box(target, material, bounds, 0.055, 0.685)
  const [l, t, r, b] = bounds
  for (const px of [l + 4, r - 7]) {
    for (const py of [t + 4, b - 7]) box(target, 'metal', [px, py, px + 3, py + 3], 0.685)
  }
}

function roundedTable (target, bounds) {
  const [l, t, r, b] = bounds
  const halfWidth = (r - l) * scale / 2, halfDepth = (b - t) * scale / 2
  const radius = Math.min(0.24, halfWidth * 0.42, halfDepth * 0.42)
  const outline = new Shape()
  outline.moveTo(-halfWidth + radius, -halfDepth)
  outline.lineTo(halfWidth - radius, -halfDepth)
  outline.quadraticCurveTo(halfWidth, -halfDepth, halfWidth, -halfDepth + radius)
  outline.lineTo(halfWidth, halfDepth - radius)
  outline.quadraticCurveTo(halfWidth, halfDepth, halfWidth - radius, halfDepth)
  outline.lineTo(-halfWidth + radius, halfDepth)
  outline.quadraticCurveTo(-halfWidth, halfDepth, -halfWidth, halfDepth - radius)
  outline.lineTo(-halfWidth, -halfDepth + radius)
  outline.quadraticCurveTo(-halfWidth, -halfDepth, -halfWidth + radius, -halfDepth)
  const top = new ExtrudeGeometry(outline, { depth: 0.065, bevelEnabled: false, curveSegments: 5 })
  top.rotateX(-Math.PI / 2)
  add(target, 'wood', top, [x((l + r) / 2), 0.685, z((t + b) / 2)])
  const mx = (l + r) / 2
  for (const py of [t * 0.75 + b * 0.25, t * 0.25 + b * 0.75]) {
    box(target, 'woodEdge', [mx - 11, py - 8, mx + 11, py + 8], 0.685)
  }
}

const floor = layer('Floor_Tiled')
box(floor, 'slab', [0, 0, width, depth], 0.15, -0.155)
box(floor, 'tile', [0, 0, width, depth], 0.019, -0.019)
for (let px = 20; px < width; px += 30) box(floor, 'seam', [px, 1, px + 0.37, depth - 1], 0.0015)
for (let py = 20; py < depth; py += 30) box(floor, 'seam', [1, py, width - 1, py + 0.37], 0.0015)

const walls = layer('Walls_Lower')
const upper = layer('Walls_Upper')
for (const segment of [
  [0, 0, 760, 8], [0, 0, 8, 440], [752, 0, 760, 440], [0, 432, 125, 440], [201, 432, 760, 440],
  [252, 8, 260, 178], [8, 224, 137, 232], [195, 224, 258, 232]
]) {
  box(walls, 'wall', segment, 0.78)
  box(upper, 'wall', segment, 1.72, 0.78)
}
box(walls, 'glazing', [312, 8, 685, 14], 0.75)
box(upper, 'glazing', [312, 8, 685, 14], 1.55, 0.75)

const conference = layer('Conference')
roundedTable(conference, [78, 68, 192, 173])
for (const z of [85, 121, 157]) {
  chair(conference, 59, z, -Math.PI / 2)
  chair(conference, 211, z, Math.PI / 2)
}
plant(conference, 41, 28)
plant(conference, 218, 201)

const office = layer('Workstations')
for (const [left, right, seats] of [[307, 414, [330, 386]], [472, 579, [496, 553]], [638, 725, [660, 706]]]) {
  desk(office, [left, 63, right, 126])
  for (const px of seats) {
    monitor(office, px, 87, Math.PI)
    chair(office, px, 146, 0)
  }
  desk(office, [left, 302, right, 365])
  for (const px of seats) {
    monitor(office, px, 340, 0)
    chair(office, px, 281, Math.PI)
  }
}
for (const [xx, yy] of [[284, 72], [443, 73], [607, 74], [283, 394], [609, 390], [729, 391]]) plant(office, xx, yy)

const reception = layer('Reception')
roundedTable(reception, [78, 265, 151, 292])
chair(reception, 112, 253, Math.PI)
box(reception, 'wood', [15, 277, 47, 388], 0.42)
box(reception, 'stoolOchre', [197, 351, 233, 395], 0.44)
plant(reception, 53, 406)

for (const target of [floor, walls, upper, conference, office, reception]) {
  for (const [material, parts] of target.batches) {
    const normalized = parts.map(part => part.index ? part.toNonIndexed() : part)
    const mesh = new Mesh(mergeGeometries(normalized), mats[material])
    mesh.name = target.group.name + '_' + material
    target.group.add(mesh)
  }
}

root.userData = { referencePixels: [width, depth], metersPerPixel: scale }
const glb = await new GLTFExporter().parseAsync(root, { binary: true })
await writeFile(new URL('./assets/office-plan.glb', import.meta.url), Buffer.from(glb))
