import { poseColors } from '../pose-tracker.mjs'

const freshMs = 380
const retainMs = 1050
const overlapMeters = 0.55
const reuniteMeters = 0.28
const reuniteMs = 360
const handoffMs = 340
const distance = (a, b) => Math.hypot(a.x - b.x, a.z - b.z)

function orientedJoints (joints, orientation) {
  if (!orientation) return joints
  const { cosine, sine } = orientation
  return joints.map(({ x, z, ...joint }) => ({ ...joint, x: cosine * x - sine * z, z: sine * x + cosine * z }))
}

function present (track, contributingCameras, positionHeld = false) {
  return {
    trackId: track.id,
    color: poseColors[(track.id - 1) % poseColors.length],
    joints: track.joints,
    floor: track.displayFloor ?? track.floor,
    anchor: track.anchor,
    sourceCamera: track.camera,
    contributingCameras,
    cameraTracks: [],
    positionHeld
  }
}

export function createCameraFusion (onMerge) {
  const tracks = new Map()
  const agreements = new Map()
  let nextId = 1

  function reconcile (matches) {
    const ordered = [...matches.keys()].sort((a, b) => a.id - b.id)
    const overlapping = new Set()
    for (const [index, first] of ordered.entries()) {
      const group = matches.get(first)
      if (!group) continue
      for (const second of ordered.slice(index + 1)) {
        const other = matches.get(second)
        if (!other || [...other.keys()].some(camera => group.has(camera))) continue
        const near = [...group.values()].every(a =>
          [...other.values()].every(b => distance(a.floor, b.floor) <= reuniteMeters))
        if (!near) continue
        const key = `${first.id}:${second.id}`
        const sampledAt = Math.min(Math.max(...[...group.values()].map(point => point.at)),
          Math.max(...[...other.values()].map(point => point.at)))
        const separate = [...first.members].some(([camera, member]) => {
          const secondMember = second.members.get(camera)
          return secondMember && member.id !== secondMember.id &&
            sampledAt - Math.min(member.at, secondMember.at) <= retainMs
        })
        if (separate) continue
        const previous = agreements.get(key)
        const since = previous && sampledAt - previous.sampledAt <= freshMs ? previous.since : sampledAt
        if (sampledAt - since < reuniteMs) {
          overlapping.add(key)
          agreements.set(key, { since, sampledAt })
          continue
        }
        // 两路持续看到相同落点后，合并此前因标定偏差或遮挡分出的编号。
        for (const [camera, observation] of other) group.set(camera, observation)
        for (const [camera, member] of second.members) {
          if (member.at > (first.members.get(camera)?.at ?? -Infinity)) first.members.set(camera, member)
        }
        matches.delete(second)
        tracks.delete(second.id)
        onMerge?.(second.id)
      }
    }
    for (const key of agreements.keys()) {
      if (!overlapping.has(key)) agreements.delete(key)
    }
  }

  return (observations, now, requireFootPoints = true) => {
    for (const [id, track] of tracks) {
      if (now - track.seenAt > retainMs) tracks.delete(id)
    }
    const fresh = observations.filter(observation => now - observation.at <= freshMs)
    const grounded = fresh.filter(observation => observation.floor)
    const used = new Set()
    const matches = new Map()

    function assign (track, observation) {
      const group = matches.get(track) || new Map()
      if (used.has(observation) || group.has(observation.camera)) return
      // 同一机位看到的两个人始终独立。异机位的落脚点也须在重叠误差内。
      if ([...group.values()].some(other => distance(other.floor, observation.floor) > overlapMeters + 0.2)) return
      group.set(observation.camera, observation)
      matches.set(track, group)
      used.add(observation)
    }

    const candidates = []
    for (const track of tracks.values()) {
      for (const observation of grounded) {
        const member = track.members.get(observation.camera)
        const linked = member?.id === observation.localId && now - member.at <= retainMs
        if (observation.overlapOnly && (!linked || !track.floor)) continue
        if (!track.floor) {
          // 预览中的角色取得同一机位的脚点后，沿用原编号进入地面定位。
          if (linked) candidates.push({ track, observation, linked, separation: 0 })
          continue
        }
        const separation = distance(track.floor, observation.floor)
        // 脚点间歇不可见时，同一机位连续跟踪的人有时间离开原落点。
        const sinceLocation = Math.max(0, observation.at - track.positionAt - 250)
        const limit = linked ? 1.05 + Math.min(1.15, sinceLocation / 850)
          : overlapMeters + Math.min(0.30, (now - track.seenAt) / 2600)
        if (separation <= limit) {
          candidates.push({ track, observation, linked, separation })
        }
      }
    }
    candidates.sort((a, b) => Number(b.linked) - Number(a.linked) || a.separation - b.separation)
    for (const { track, observation } of candidates) assign(track, observation)

    const perCamera = new Map()
    for (const observation of grounded) {
      if (used.has(observation) || observation.overlapOnly) continue
      const group = perCamera.get(observation.camera) || []
      group.push(observation)
      perCamera.set(observation.camera, group)
    }
    const created = []
    // 人数较多的画面先提供初始位置，减少相邻两人的异机位合并。
    for (const group of [...perCamera.values()].sort((a, b) => b.length - a.length)) {
      const overlaps = created.flatMap(track => group.map(observation => ({
        track, observation, separation: distance(track.floor, observation.floor)
      }))).filter(candidate => candidate.separation <= overlapMeters)
      overlaps.sort((a, b) => a.separation - b.separation)
      for (const { track, observation } of overlaps) assign(track, observation)
      for (const observation of group) {
        if (used.has(observation)) continue
        const id = nextId++
        const track = { id, floor: observation.floor, members: new Map() }
        created.push(track)
        tracks.set(id, track)
        assign(track, observation)
      }
    }

    // 局部试标机位先与同一时段的地面轨迹配对，之后才可沿用该角色编号。
    const handoffs = grounded.filter(observation => observation.overlapOnly && !used.has(observation))
      .flatMap(observation => [...matches].flatMap(([track, group]) => {
        const separation = Math.min(...[...group.values()].filter(peer => !peer.overlapOnly)
          .map(peer => distance(peer.floor, observation.floor)))
        return separation <= overlapMeters ? [{ track, observation, separation }] : []
      }))
    handoffs.sort((a, b) => a.separation - b.separation)
    for (const { track, observation } of handoffs) assign(track, observation)

    reconcile(matches)
    const people = []
    const linkedObservations = new Map()
    for (const [track, group] of matches) {
      const score = observation => observation.quality - (now - observation.at) / 1800 +
        (track.camera === observation.camera ? 0.12 : 0) - (observation.overlapOnly ? 0.1 : 0)
      const selected = [...group.values()].sort((a, b) => score(b) - score(a))[0]
      for (const observation of group.values()) {
        track.members.set(observation.camera, { id: observation.localId, at: observation.at, orientation: observation.orientation })
        linkedObservations.set(observation, track.id)
      }
      track.seenAt = Math.max(track.seenAt ?? 0, ...[...group.values()].map(observation => observation.at))
      if (track.positionCamera && track.positionCamera !== selected.camera) {
        const prior = track.displayFloor ?? track.floor
        track.handoff = { at: now, x: prior.x - selected.floor.x, z: prior.z - selected.floor.z }
      }
      track.floor = selected.floor
      track.positionCamera = selected.camera
      const blend = track.handoff ? Math.max(0, 1 - (now - track.handoff.at) / handoffMs) : 0
      track.displayFloor = blend ? {
        ...selected.floor, x: selected.floor.x + blend * track.handoff.x, z: selected.floor.z + blend * track.handoff.z
      } : selected.floor
      if (!blend) track.handoff = null
      track.positionAt = Math.max(track.positionAt ?? 0, selected.at)
      track.camera = selected.camera
      track.joints = orientedJoints(selected.joints, selected.orientation)
      people.push(present(track, [...group.keys()]))
    }

    const withoutGround = new Map()
    for (const observation of fresh) {
      if (observation.floor) continue
      let owner
      let latestLink = -Infinity
      for (const track of tracks.values()) {
        const member = track.members.get(observation.camera)
        if (member?.id === observation.localId && now - member.at <= retainMs && member.at > latestLink) {
          owner = track
          latestLink = member.at
        }
      }
      if (!owner) {
        if (requireFootPoints) continue
        owner = { id: nextId++, floor: null, members: new Map(), seenAt: observation.at }
        tracks.set(owner.id, owner)
      }
      const member = owner.members.get(observation.camera)
      owner.members.set(observation.camera, { ...member, id: observation.localId, at: observation.at })
      linkedObservations.set(observation, owner.id)
      owner.seenAt = Math.max(owner.seenAt, observation.at)
      if (matches.has(owner) || (requireFootPoints && !owner.floor)) continue
      const selected = withoutGround.get(owner)
      if (!selected || observation.camera === owner.camera ||
        (selected.camera !== owner.camera && observation.at > selected.at)) withoutGround.set(owner, observation)
    }
    for (const [track, observation] of withoutGround) {
      if (requireFootPoints) {
        people.push(present(track, [], true))
        continue
      }
      const { orientation } = track.members.get(observation.camera)
      track.joints = orientedJoints(observation.joints, orientation)
      track.anchor = observation.anchor
      track.camera = observation.camera
      people.push(present(track, [observation.camera], Boolean(track.floor)))
    }
    const actorById = new Map(people.map(person => [person.trackId, person]))
    for (const [{ camera, localId, at }, id] of linkedObservations) {
      actorById.get(id)?.cameraTracks.push({ camera, localId, at })
    }
    return people.sort((a, b) => a.trackId - b.trackId)
  }
}
