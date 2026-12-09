import { Box3, Group, MathUtils, Quaternion, Vector3 } from 'three'

const up = new Vector3(0, 1, 0)
const restSpot = new Vector3(2.8, 0, 0.26)
const identity = new Quaternion()
const bindings = [
  ['Skeleton_torso_joint_2', 'torso_joint_3', [23, 24], [11, 12]],
  ['Skeleton_neck_joint_1', 'Skeleton_neck_joint_2', [11, 12], [7, 8]],
  ['Skeleton_arm_joint_L__4_', 'Skeleton_arm_joint_L__3_', [11], [13]],
  ['Skeleton_arm_joint_L__3_', 'Skeleton_arm_joint_L__2_', [13], [15]],
  ['Skeleton_arm_joint_R', 'Skeleton_arm_joint_R__2_', [12], [14]],
  ['Skeleton_arm_joint_R__2_', 'Skeleton_arm_joint_R__3_', [14], [16]],
  ['leg_joint_L_1', 'leg_joint_L_2', [23], [25]],
  ['leg_joint_L_2', 'leg_joint_L_3', [25], [27]],
  ['leg_joint_R_1', 'leg_joint_R_2', [24], [26]],
  ['leg_joint_R_2', 'leg_joint_R_3', [26], [28]]
]

function jointCenter (joints, indexes, target) {
  target.set(0, 0, 0)
  for (const index of indexes) {
    const point = joints[index]
    if (!(point?.visibility >= 0.48) || ![point.x, point.y, point.z].every(Number.isFinite)) return false
    // MediaPipe 的向下与相机深度轴转换到 Three.js 的向上与面向观察者坐标。
    target.x += point.x
    target.y -= point.y
    target.z -= point.z
  }
  target.divideScalar(indexes.length)
  return true
}

export class LiveCharacter {
  constructor (model, { anchor, floor, height = 1.72 } = {}) {
    this.root = new Group()
    this.root.name = '实时动捕角色'
    this.height = height
    this.position = restSpot.clone()
    this.setAnchor(anchor)
    if (floor) this.setGround(floor)
    model.updateMatrixWorld(true)
    const bounds = new Box3().setFromObject(model, true)
    const modelHeight = bounds.max.y - bounds.min.y
    if (!(modelHeight > 0)) throw new Error('角色模型没有有效高度')
    const factor = height / modelHeight
    const center = bounds.getCenter(new Vector3())
    model.scale.multiplyScalar(factor)
    model.position.set(-center.x * factor, -bounds.min.y * factor + 0.015, -center.z * factor)
    this.skeletons = new Set()
    model.traverse(node => {
      if (!node.isMesh) return
      node.frustumCulled = false
      if (node.isSkinnedMesh) this.skeletons.add(node.skeleton)
    })
    this.root.add(model)
    this.root.position.copy(this.position)
    this.root.updateMatrixWorld(true)

    const node = name => {
      const found = model.getObjectByName(name)
      if (!found) throw new Error(`角色骨骼缺少 ${name}`)
      return found
    }
    this.joints = bindings.map(([name, tip, from, to]) => {
      const bone = node(name)
      const rest = bone.quaternion.clone()
      const parentRotation = bone.parent.getWorldQuaternion(new Quaternion()).invert()
      const direction = node(tip).getWorldPosition(new Vector3())
        .sub(bone.getWorldPosition(new Vector3())).applyQuaternion(parentRotation).normalize()
      return { bone, rest, direction, from, to }
    })
    this.feet = ['L', 'R'].map(side => node(`leg_joint_${side}_5`))
    this.footRestY = Math.min(...this.feet.map(foot => foot.getWorldPosition(new Vector3()).y))
    const left = node('Skeleton_arm_joint_L__4_').getWorldPosition(new Vector3())
    const right = node('Skeleton_arm_joint_R').getWorldPosition(new Vector3())
    this.head = node('Skeleton_neck_joint_2')
    this.bindYaw = Math.atan2(left.x - right.x, left.z - right.z)
    this.from = new Vector3()
    this.to = new Vector3()
    this.target = new Vector3()
    this.parentRotation = new Quaternion()
    this.rotation = new Quaternion()
    this.yaw = new Quaternion()
  }

  setAnchor (anchor) {
    if (!anchor || !Number.isFinite(anchor.x) || !Number.isFinite(anchor.y)) return
    // 参考图中部横向走廊约在像素 x=340–1075、y=235–267。
    this.position.x = -4.55 + MathUtils.clamp(anchor.x, 0, 1) * 14.7
    this.position.z = -0.06 + MathUtils.clamp(anchor.y, 0, 1) * 0.64
  }

  setGround ({ x, z }) {
    this.position.x = x
    this.position.z = z
  }

  update (person, deltaSeconds) {
    const { from, to, target, rotation, parentRotation, yaw, position } = this
    const points = person?.joints
    const amount = 1 - Math.exp(-Math.min(deltaSeconds, 0.1) * 15)
    if (!person) {
      position.copy(restSpot)
      yaw.identity()
    } else if (person.floor) {
      this.setGround(person.floor)
    } else if (!person.useGroundPosition) {
      this.setAnchor(person.anchor)
    }
    if (points && jointCenter(points, [11], from) && jointCenter(points, [12], to)) {
      target.subVectors(from, to)
      if (Math.hypot(target.x, target.z) > 0.075) {
        yaw.setFromAxisAngle(up, Math.atan2(target.x, target.z) - this.bindYaw)
      }
    }
    this.root.position.x = MathUtils.lerp(this.root.position.x, position.x, amount)
    this.root.position.z = MathUtils.lerp(this.root.position.z, position.z, amount)
    this.root.quaternion.slerp(yaw, amount)

    let driven = 0
    for (const joint of this.joints) {
      const { bone, rest, direction } = joint
      if (points && jointCenter(points, joint.from, from) && jointCenter(points, joint.to, to) &&
        target.subVectors(to, from).lengthSq() > 0.0009) {
        bone.parent.getWorldQuaternion(parentRotation).invert()
        target.normalize().applyQuaternion(parentRotation)
        rotation.setFromUnitVectors(direction, target)
        if (bone.name === 'Skeleton_torso_joint_2') {
          // 高机位的估计会带入俯角，限制躯干倾斜以保留竖直基准。
          const angle = 2 * Math.acos(MathUtils.clamp(rotation.w, -1, 1))
          if (angle > 0.5) rotation.slerp(identity, 1 - 0.5 / angle)
        }
        bone.quaternion.slerp(rotation.multiply(rest), amount)
        driven++
      } else {
        bone.quaternion.slerp(rest, person ? amount * 0.35 : amount)
      }
    }
    const lowestFoot = Math.min(...this.feet.map(foot => foot.getWorldPosition(from).y))
    const floorOffset = this.footRestY - (lowestFoot - this.root.position.y)
    this.root.position.y = MathUtils.lerp(this.root.position.y, MathUtils.clamp(floorOffset, -0.36, 0.16), amount)
    return driven
  }

  dispose () {
    this.root.removeFromParent()
    for (const skeleton of this.skeletons) skeleton.dispose()
  }
}
