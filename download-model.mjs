import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'

const modelUrl = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task'
const target = new URL('./models/pose_landmarker_full.task', import.meta.url)
const response = await fetch(modelUrl, { signal: AbortSignal.timeout(60_000) })
if (!response.ok) throw new Error(`下载姿态模型失败，HTTP ${response.status}`)
const model = Buffer.from(await response.arrayBuffer())
const hash = createHash('sha256').update(model).digest('hex')
if (hash !== '5134a3aad27a58b93da0088d431f366da362b44e3ccfbe3462b3827a839011b1') {
  throw new Error('姿态模型 SHA-256 与 Full v1 文件不符')
}
await mkdir(new URL('./models/', import.meta.url), { recursive: true })
await writeFile(target, model)
console.log(`姿态模型已就绪，SHA-256 ${hash}`)
