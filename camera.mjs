import settings from './settings.mjs'
import { openSampleCamera } from './sample-camera.mjs'

export const DEFAULT_CAMERA_NAME = settings.defaultCamera
const { mediaServer, sourceGuid } = settings
const headers = { 'Content-Type': 'application/json' }
let sdkLoading

async function loadSdk () {
  for (const asset of ['webgl', 'common', 'hardware-decoder', 'bigview_player']) {
    await new Promise((resolve, reject) => {
      const script = document.createElement('script')
      script.src = `/vss/${asset}.js`
      script.onload = resolve
      script.onerror = () => { script.remove(); reject(new Error('VSS Web 播放 SDK 加载失败')) }
      document.head.append(script)
    })
  }
  if (!window.BigviewPlayer || !window.Uuid?.Make) throw new Error('VSS Web 播放 SDK 不兼容')
}

async function requestMedia (operation, payload, { keepalive = false } = {}) {
  let response
  try {
    response = await fetch(`${mediaServer}/scriptFunction/StdMedia/${operation}`, {
      method: 'POST', headers, body: JSON.stringify(payload), keepalive,
      credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8000)
    })
  } catch {
    throw Object.assign(new Error('无法连接 VSS 媒体服务，请核对网络和跨域配置'), { retryable: true })
  }
  if (!response.ok) {
    throw Object.assign(new Error(`VSS 媒体接口返回 HTTP ${response.status}`), { retryable: response.status >= 500 })
  }
  const result = await response.json().catch(() => null)
  if (!result || (result.ResultCode != null && Number(result.ResultCode) !== 0) || result.Result === false || result.Result === 3) {
    throw new Error('VSS 未完成媒体请求，请核对授权和设备配置')
  }
  return result
}

function streamUrl (server, sessionId, protocol) {
  const validPort = value => Number.isInteger(Number(value)) && Number(value) > 0 && Number(value) < 65536
  const port = validPort(server.mappingStreamPort) ? server.mappingStreamPort : server.streamPort
  const host = server.address.includes(':') && !server.address.startsWith('[') ? `[${server.address}]` : server.address
  return new URL(`/${encodeURIComponent(sessionId)}`, `${protocol}://${host}:${port}`).href
}

function openVssSession () {
  const sessionID = window.Uuid.Make()
  const request = (method, parameters = {}) => requestMedia(method, { ...parameters, sessionID })
  let opened = false
  let release
  const streamServer = request('createSession').then(result => {
    opened = true
    return result?.ReturnValue?.streamServer
  })
  const destroy = () => requestMedia('destroySession', { sessionID }, { keepalive: true }).catch(() => {})
  const close = () => release ??= opened ? destroy() : streamServer.then(destroy, destroy)
  return { sessionID, streamServer, request, close }
}

export async function listCameras (signal) {
  signal.throwIfAborted()
  if (settings.mode === 'sample') {
    return new Map([...settings.cameras, settings.entrance].map(({ code, name }) => [code, { id: code, name }]))
  }
  sdkLoading ??= loadSdk().catch(error => { sdkLoading = null; throw error })
  await sdkLoading
  signal.throwIfAborted()
  const session = openVssSession()
  signal.addEventListener('abort', session.close, { once: true })
  try {
    await session.streamServer
    signal.throwIfAborted()
    const catalog = await session.request('getDeviceList', { sourceGuid, pageNo: 0, pageSize: 10000 })
    signal.throwIfAborted()
    const devices = catalog?.ReturnValue?.mediaDeviceList
    if (!Array.isArray(devices)) throw new Error('VSS 未返回设备列表')
    const cameras = new Map()
    for (const device of devices) {
      const id = device.deviceGuid?.trim()
      const name = device.viewName?.trim() || device.deviceName?.trim()
      if (id && name) cameras.set(id, { id, name })
    }
    return cameras
  } finally {
    signal.removeEventListener('abort', session.close)
    await session.close()
  }
}

export function openCamera (canvas, camera, callbacks) {
  if (settings.mode === 'sample') return openSampleCamera(canvas, camera, callbacks)
  const { onFrame, onStatus, onError, onBackgroundRenderer, onPtzReady, previewWidth = 1080 } = callbacks
  const session = openVssSession()
  let closed = false
  let player
  let heartbeatTimer
  let frameWatchdog

  function close () {
    closed = true
    clearTimeout(heartbeatTimer)
    clearInterval(frameWatchdog)
    player?.destroy()
    player = null
    return session.close()
  }

  function fail (message) {
    if (closed) return
    close()
    onError(message)
  }

  async function start () {
    const streamServer = await session.streamServer
    if (closed) return
    const protocol = streamServer?.protocols?.find(item => item === 'wss' || (item === 'ws' && location.protocol !== 'https:'))
    if (!protocol || !streamServer.address) throw new Error('VSS 未返回可用的取流地址')

    onStatus('正在等待实时画面')
    let lastFrameAt = performance.now()
    let heartbeatFailures = 0
    const heartbeat = async () => {
      try {
        await session.request('notifyAlive')
        heartbeatFailures = 0
      } catch (error) {
        if (!error.retryable || ++heartbeatFailures >= 3) fail(error.message)
      }
      if (!closed) heartbeatTimer = setTimeout(heartbeat, 3000)
    }
    heartbeatTimer = setTimeout(heartbeat, 3000)
    frameWatchdog = setInterval(() => {
      if (performance.now() - lastFrameAt > 15_000) fail('15 秒内未收到摄像头画面')
    }, 1000)

    player = new window.BigviewPlayer(info => {
      const code = info?.params?.errorCode
      fail(Number.isFinite(Number(code)) ? `VSS 取流失败（${Number(code)}）` : 'VSS 取流中断')
    })
    const display = player.displayVideoFrame
    const activePlayer = player
    let reportPtz = onPtzReady
    player.displayVideoFrame = frame => {
      const width = frame.frame?.displayWidth || activePlayer.videoParam.width
      const height = frame.frame?.displayHeight || activePlayer.videoParam.height
      if (width && height) {
        const scale = Math.min(1, previewWidth / width)
        const drawnWidth = Math.round(width * scale)
        const drawnHeight = Math.round(height * scale)
        if (canvas.width !== drawnWidth || canvas.height !== drawnHeight) {
          activePlayer.webglPlayer.resize(drawnWidth, drawnHeight)
        }
      }
      const displayed = display.call(activePlayer, frame)
      if (displayed === true && width && height) {
        lastFrameAt = performance.now()
        onFrame(lastFrameAt, width, height)
        reportPtz?.({
          read: () => session.request('getPtzPos', { sourceGuid, deviceGuid: camera.id }),
          move: ptzPos => activePlayer.requestPtz('setPtzPos', { ptzPos, ptzSpeed: 3 }),
          start: ptzCmd => activePlayer.requestPtz('startPtz', { ptzCmd, ptzSpeed: 3 }),
          stop: ptzCmd => activePlayer.requestPtz('stopPtz', { ptzCmd })
        })
        reportPtz = null
      }
      return displayed
    }
    const playing = player.startPlay(streamUrl(streamServer, session.sessionID, protocol), canvas, {
      sourceGuid,
      deviceGuid: camera.id,
      streamHint: '1',
      playType: '1',
      timeout: 30_000
    })
    if (playing?.errorCode) fail('VSS 播放器启动失败')
  }

  onBackgroundRenderer?.(() => player?.renderVideoFrameLoop())
  start().catch(error => fail(error.message))
  return close
}
