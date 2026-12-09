export const poseColors = [
  '#6fffe0', '#ffd479', '#81b7ff', '#f99fca',
  '#c5ee7c', '#c6a7ff', '#ffa07e', '#72d8ff'
]

export const poseConnections = [
  [7, 0], [0, 8], [11, 12], [11, 13], [13, 15], [15, 17], [15, 19], [15, 21],
  [12, 14], [14, 16], [16, 18], [16, 20], [16, 22], [11, 23], [12, 24], [23, 24],
  [23, 25], [25, 27], [27, 29], [29, 31], [27, 31],
  [24, 26], [26, 28], [28, 30], [30, 32], [28, 32]
]

export function drawSkeleton (context, landmarks, project, { color, lineWidth, pointSize, label, labelSize = 15 }) {
  const points = landmarks.map(point => point?.visibility >= 0.5 && [point.x, point.y, point.z].every(Number.isFinite)
    ? project(point) : null)
  context.lineCap = 'round'
  context.lineWidth = lineWidth
  context.strokeStyle = color
  context.shadowColor = '#092221'
  context.shadowBlur = 3
  context.beginPath()
  for (const [first, second] of poseConnections) {
    if (!points[first] || !points[second]) continue
    context.moveTo(...points[first])
    context.lineTo(...points[second])
  }
  context.stroke()
  context.fillStyle = '#e2fff8'
  for (const point of points) {
    if (!point) continue
    context.beginPath()
    context.arc(point[0], point[1], pointSize, 0, 2 * Math.PI)
    context.fill()
  }
  if (!label) return

  const { width, height } = context.canvas
  const anchor = points.reduce((top, point) => {
    if (!point || point[0] < 0 || point[0] > width || point[1] < 0 || point[1] > height) return top
    return !top || point[1] < top[1] ? point : top
  }, null)
  if (!anchor) return
  const padding = Math.round(labelSize * 0.4)
  const labelHeight = labelSize + padding
  context.font = `600 ${labelSize}px system-ui`
  const labelWidth = context.measureText(label).width + padding * 2
  const left = Math.max(2, Math.min(width - labelWidth - 2, anchor[0] - labelWidth / 2))
  const top = Math.max(2, anchor[1] - labelHeight - Math.round(labelSize / 3))
  context.fillStyle = '#10201e'
  context.fillRect(left, top, labelWidth, labelHeight)
  context.fillStyle = color
  context.fillText(label, left + padding, top + labelSize)
}

export function groundFeet (landmarks) {
  return [[29, 31], [30, 32]].flatMap(indices => {
    const visible = indices.map(index => landmarks[index]).filter(point =>
      point?.visibility >= 0.60 && point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1)
    if (!visible.length) return []
    return [{
      u: visible.reduce((sum, point) => sum + point.x, 0) / visible.length,
      v: visible.reduce((sum, point) => sum + point.y, 0) / visible.length,
      quality: visible.reduce((sum, point) => sum + point.visibility, 0) / visible.length
    }]
  })
}

export function groundPoint (landmarks) {
  const feet = groundFeet(landmarks)
  if (!feet.length) return null
  return {
    u: feet.reduce((sum, foot) => sum + foot.u, 0) / feet.length,
    v: feet.reduce((sum, foot) => sum + foot.v, 0) / feet.length,
    quality: feet.reduce((sum, foot) => sum + foot.quality, 0) / feet.length * (feet.length === 2 ? 1 : 0.9)
  }
}

function shoulders (landmarks) {
  const left = landmarks[11]
  const right = landmarks[12]
  const hips = [landmarks[23], landmarks[24]]
  const x = (left.x + right.x) / 2
  const y = (left.y + right.y) / 2
  const width = Math.hypot(left.x - right.x, left.y - right.y)
  const torso = Math.hypot(x - (hips[0].x + hips[1].x) / 2, y - (hips[0].y + hips[1].y) / 2)
  return { x, y, size: Math.max(width, torso) }
}

export function createPoseTracker () {
  let nextId = 1
  let tracks = []
  return (observations, timestampMs) => {
    const people = observations.slice(0, poseColors.length)
    const centers = people.map(person => shoulders(person.imageLandmarks))
    const recent = tracks.filter(track => timestampMs - track.timestampMs <= 900)
    const candidates = []
    for (const [index, center] of centers.entries()) {
      for (const track of recent) {
        const distance = Math.hypot(center.x - track.center.x, center.y - track.center.y)
        const limit = Math.min(0.16, Math.max(0.05, Math.max(center.size, track.center.size) * 0.8))
        if (distance <= limit) candidates.push({ index, track, distance })
      }
    }
    candidates.sort((a, b) => a.distance - b.distance)
    const matches = new Map()
    const matchedIds = new Set()
    for (const { index, track } of candidates) {
      if (matches.has(index) || matchedIds.has(track.id)) continue
      matches.set(index, track)
      matchedIds.add(track.id)
    }

    // 给短暂漏检的人保留颜色。位置匹配成功的人优先，剩余颜色留给本帧的新检测。
    tracks = recent.filter(track => !matchedIds.has(track.id))
      .sort((a, b) => b.timestampMs - a.timestampMs)
      .slice(0, poseColors.length - people.length)
    const usedColors = new Set([...tracks, ...matches.values()].map(track => track.color))
    return people.map((person, index) => {
      const matched = matches.get(index)
      const id = matched?.id ?? nextId++
      const color = matched?.color ?? poseColors.find(candidate => !usedColors.has(candidate))
      usedColors.add(color)
      tracks.push({ id, color, timestampMs, center: centers[index] })
      return { ...person, trackId: id, color }
    })
  }
}
