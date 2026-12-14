/**
 * 卷帘窗的宿主接口（方案 §4 第 6 条）。
 *
 * 谱、导入、试听、应用和草稿都走 `/api/dsh-any-audio/clipbay/*`；试听返回的
 * 是工程内临时 WAV 的地址。所有请求带客户端头，只有试听音频本身由
 * `fetch` 直接取回解码（和媒体路由同一类）。
 */
import { API } from '../../api.js'

const CLIENT_HEADER = { 'x-any-audio-client': 'any-audio/1' }

function query(params) {
  return Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&')
}

async function request(path, { method = 'GET', body, signal } = {}) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...CLIENT_HEADER,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  })
  let data = {}
  try {
    data = await response.json()
  } catch {
    data = {}
  }
  if (!response.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${response.status}`)
  }
  return data
}

export function scorePath(root, projectId, materialId) {
  return `/clipbay/score?${query({ root, project: projectId, id: materialId })}`
}

export function getScore(root, projectId, materialId, options = {}) {
  return request(scorePath(root, projectId, materialId), options)
}

export function importScore(root, projectId, materialId, { score, notes, source = 'imported', estimated, replace = false } = {}) {
  return request(`/clipbay/score/import?${query({ root, project: projectId })}`, {
    method: 'POST',
    body: { id: materialId, score, notes, source, estimated, replace },
  })
}

export function renderPreview({ root, projectId, materialId, notes, voicebank, device, signal }) {
  return request(`/clipbay/score/render?${query({ root, project: projectId })}`, {
    method: 'POST',
    body: { id: materialId, notes, voicebank, device },
    signal,
  })
}

export function applyScore({ root, projectId, materialId, notes, voicebank, device, previewId }) {
  return request(`/clipbay/score/apply?${query({ root, project: projectId })}`, {
    method: 'POST',
    body: { id: materialId, notes, voicebank, device, previewId },
  })
}

/** 旧演唱素材：调用耳朵恢复一份估算谱。只有用户点击时调用。 */
export function recognizeScore({ root, projectId, materialId, lyrics, language }) {
  return request(`/clipbay/score/recognize?${query({ root, project: projectId })}`, {
    method: 'POST',
    body: { id: materialId, lyrics, language },
  })
}

export function getDrafts(root, projectId) {
  return request(`/clipbay/score/draft?${query({ root, project: projectId })}`)
}

export function saveDraft(root, projectId, { itemId, trackId, materialId, score }) {
  return request(`/clipbay/score/draft?${query({ root, project: projectId })}`, {
    method: 'POST',
    body: { itemId, trackId, materialId, score },
  })
}

export function deleteDraft(root, projectId, itemId) {
  return request(`/clipbay/score/draft?${query({ root, project: projectId, item: itemId })}`, { method: 'DELETE' })
}

export async function loadPeaks(url, signal) {
  const response = await fetch(url, { signal })
  if (!response.ok) return null
  return response.json()
}

export async function loadAudioBuffer(context, url, signal) {
  if (!context) throw new Error('浏览器不支持 WebAudio，无法试听')
  const response = await fetch(url, { signal })
  if (!response.ok) throw new Error(`试听音频读取失败（HTTP ${response.status}）`)
  const bytes = await response.arrayBuffer()
  return context.decodeAudioData(bytes)
}
