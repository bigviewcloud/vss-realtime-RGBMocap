import { createReadStream } from 'node:fs'
import { access, readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { basename, extname, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { sampleEntrance, sampleViews } from './sample-layout.mjs'

const root = fileURLToPath(new URL('./', import.meta.url))
const port = Number(process.env.MOCAP_PORT || 7790)
const sdk = pathToFileURL(resolve(process.env.VSS_SDK_DIR || resolve(root, 'vss-sdk')) + sep)
const vision = new URL('./node_modules/@mediapipe/tasks-vision/', import.meta.url)
const three = new URL('./node_modules/three/', import.meta.url)
const model = new URL('./models/pose_landmarker_full.task', import.meta.url)
const configPath = process.env.VSS_CONFIG || resolve(root, 'vss.config.json')

function angles (preset) {
  if (!preset) return null
  const { pan, tilt, zoom } = preset
  return [pan, tilt, zoom].every(Number.isFinite) && zoom > 0 ? { pan, tilt, zoom } : null
}

async function settings () {
  const file = await readFile(configPath, 'utf8').catch(error => {
    if (error.code === 'ENOENT' && !process.env.VSS_CONFIG) return null
    throw error
  })
  if (!file) {
    const { code, name, presets } = sampleEntrance
    return {
      mode: 'sample',
      defaultCamera: sampleViews[0].name,
      cameras: sampleViews.map(({ code: id, name: label }) => ({ code: id, name: label })),
      entrance: { code, name, presets }
    }
  }

  const { mediaServer, sourceGuid, defaultCamera, cameras = [], entrance } = JSON.parse(file)
  const address = new URL(mediaServer)
  if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password || address.search || address.hash) {
    throw new Error('mediaServer 必须是可由浏览器访问的 HTTP(S) 服务地址。')
  }
  if (typeof sourceGuid !== 'string' || !sourceGuid.trim() || !Array.isArray(cameras) || cameras.length > 8 ||
    cameras.some(camera => typeof camera?.code !== 'string' || !camera.code.trim() || typeof camera.name !== 'string' || !camera.name.trim()) ||
    new Set(cameras.map(camera => camera.code)).size !== cameras.length ||
    new Set(cameras.map(camera => camera.name)).size !== cameras.length) {
    throw new Error('请配置 sourceGuid，并提供最多八路名称与编号各自唯一的三维预览机位。')
  }
  const presets = cameras.flatMap(({ code }) => {
    const preset = angles(entrance?.presets?.[code])
    return preset ? [[code, preset]] : []
  })
  await Promise.all([access(model), ...['webgl', 'common', 'hardware-decoder', 'bigview_player']
    .map(name => access(new URL(`${name}.js`, sdk)))])
    .catch(() => { throw new Error('实流模式需要姿态模型和 VSS Web 播放 SDK。请先按 README 准备文件。') })
  return {
    mode: 'vss', mediaServer: address.href.replace(/\/$/, ''), sourceGuid: sourceGuid.trim(),
    defaultCamera: typeof defaultCamera === 'string' ? defaultCamera : cameras[0]?.name,
    cameras: cameras.map(({ code, name, groundPreset }) => ({ code, name, groundPreset: angles(groundPreset) })),
    entrance: typeof entrance?.name === 'string' && entrance.name.trim()
      ? { name: entrance.name, presets: Object.fromEntries(presets) } : null
  }
}

const config = await settings()
const app = new Map([
  ['/', './index.html'],
  ['/stage', './stage/index.html'],
  ['/stage/', './stage/index.html'],
  ['/ptz-follow.html', './stage/ptz-follow.html'],
  ...['app.mjs', 'styles.css', 'camera.mjs', 'pose-tracker.mjs', 'pose-worker.js', 'sample-layout.mjs', 'sample-camera.mjs']
    .map(name => [`/${name}`, `./${name}`]),
  ...['stage.css', 'stage.mjs', 'character.mjs', 'calibration.mjs', 'multi-camera.mjs', 'ptz-follow.mjs', 'camera-fusion.mjs']
    .map(name => [`/${name}`, `./stage/${name}`]),
  ...['office-reference.png', 'office-plan.glb', 'adult-character.glb'].map(name => [`/${name}`, `./stage/assets/${name}`])
].map(([url, file]) => [url, new URL(file, import.meta.url)]))

const dependencies = new Map([
  ['/vision/vision_bundle.mjs', new URL('vision_bundle.mjs', vision)],
  ['/models/pose_landmarker_full.task', model],
  ...['three.module.js', 'three.core.js'].map(name => [`/three/${name}`, new URL(`build/${name}`, three)]),
  ...['controls/OrbitControls.js', 'loaders/GLTFLoader.js', 'utils/BufferGeometryUtils.js', 'utils/SkeletonUtils.js']
    .map(name => [`/addons/${name}`, new URL(`examples/jsm/${name}`, three)])
])
const mediaTypes = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png', '.glb': 'model/gltf-binary', '.wasm': 'application/wasm'
}

createServer(async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405, { Allow: 'GET, HEAD' }).end()
  const { pathname } = new URL(req.url, 'http://localhost')
  if (pathname === '/healthz' || pathname === '/settings.mjs') {
    const health = pathname === '/healthz'
    res.writeHead(200, { 'Content-Type': health ? 'application/json' : mediaTypes['.mjs'], 'Cache-Control': 'no-store' })
    res.end(req.method === 'HEAD' ? undefined : health ? JSON.stringify({ ready: true, mode: config.mode })
      : `export default ${JSON.stringify(config)}\n`)
    return
  }
  const playerFile = /^\/vss\/[\w-]+\.(?:js|wasm)$/.test(pathname)
  const wasmFile = /^\/vision\/wasm\/vision_wasm_[\w-]+\.(?:js|wasm)$/.test(pathname)
  const file = app.get(pathname) || dependencies.get(pathname) ||
    (config.mode === 'vss' && playerFile ? new URL(basename(pathname), sdk) : null) ||
    (wasmFile ? new URL(`wasm/${basename(pathname)}`, vision) : null)
  const info = file && await stat(file).catch(() => null)
  if (!info?.isFile()) return res.writeHead(404).end()
  const extension = extname(file.pathname)
  res.writeHead(200, { 'Content-Type': mediaTypes[extension] || 'application/octet-stream',
    'Content-Length': info.size, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' })
  if (req.method === 'HEAD') return res.end()
  const stream = createReadStream(file)
  stream.on('error', () => res.destroy())
  res.on('close', () => stream.destroy())
  stream.pipe(res)
}).listen(port, '0.0.0.0', () => console.log(`VSS 实时动捕 Demo (${config.mode}) 正在监听 0.0.0.0:${port}`))
