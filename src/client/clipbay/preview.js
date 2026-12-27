/**
 * The preview area above the timeline (spec §7.2, §11.1).
 *
 * A project with a picture shows that picture; the video is a locked reference
 * frame, so it is displayed and seeked but never edited. A pure-audio project
 * gets the same transport with a silent placeholder, which keeps the layout from
 * jumping between the two kinds of project.
 *
 * Playback position follows the audio clock, not the video element: the audio is
 * what the person is editing, and `<video>` will drift from a WebAudio clock if
 * left to play on its own. The element is seeked when the difference grows past a
 * few frames and scrubbed during a paused seek.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { h, S, C } from '../ui.js'
import { t } from '../i18n.js'
import { API } from '../api.js'

const DRIFT_LIMIT_SEC = 0.2

export function previewUrl(root, projectId) {
  return `${API}/clipbay/video?root=${encodeURIComponent(root)}&project=${encodeURIComponent(projectId)}`
}

export function Preview({ root, projectId, project, transport }) {
  const videoRef = useRef(null)
  const [videoError, setVideoError] = useState('')
  const [seekError, setSeekError] = useState('')
  const failedSeeks = useRef(0)
  const hasVideo = Boolean(project?.video?.path)
  const positionSec = transport?.positionSec ?? 0
  const playing = Boolean(transport?.playing && !transport.preparing)

  // A seek before loadedmetadata (readyState HAVE_NOTHING) is dropped or
  // rejected depending on the container, and the three-failure warning used to
  // fire before the file could even seek. Hold the target until metadata lands.
  const latestRef = useRef({ positionSec, playing })
  latestRef.current = { positionSec, playing }
  const pendingSeekRef = useRef(null)
  const lastSeekRef = useRef({ target: -1, at: 0 })
  const url = previewUrl(root, projectId)
  // Desktop webviews can return the first frame on every media seek even
  // when the same URL supports ranges in a standalone browser. Give the
  // decoder local random access. Keep direct streaming for large movies.
  const [source, setSource] = useState(null)
  const src = typeof document === 'undefined' ? url : source?.url === url ? source.src : null
  useEffect(() => {
    if (!hasVideo || typeof document === 'undefined') return
    const abort = new AbortController()
    const limit = 96 * 1024 * 1024
    let local
    async function load() {
      try {
        const response = await fetch(url, { signal: abort.signal })
        if (!response.ok || Number(response.headers.get('content-length')) > limit || !response.body) {
          await response.body?.cancel()
          throw new Error('Use native media streaming')
        }
        const reader = response.body.getReader()
        const chunks = []
        let bytes = 0
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          bytes += value.byteLength
          if (bytes > limit) {
            await reader.cancel()
            throw new Error('Use native media streaming')
          }
          chunks.push(value)
        }
        if (abort.signal.aborted) return
        local = URL.createObjectURL(new Blob(chunks, { type: response.headers.get('content-type') || 'video/mp4' }))
        setSource({ url, src: local })
      } catch {
        if (!abort.signal.aborted) setSource({ url, src: url })
      }
    }
    load()
    return () => {
      abort.abort()
      if (local) URL.revokeObjectURL(local)
      setSource(null)
    }
  }, [url, hasVideo])

  const clampTarget = (node, seconds) => {
    const value = Math.max(0, Number(seconds) || 0)
    const duration = Number(node.duration)
    return Number.isFinite(duration) && duration > 0.1 ? Math.min(value, duration - 0.05) : value
  }

  const seekTo = useCallback((node, target) => {
    if (node.readyState < 1) {
      pendingSeekRef.current = target
      return false
    }
    const next = clampTarget(node, target)
    try {
      node.currentTime = next
      lastSeekRef.current = { target: next, at: performance.now() }
      pendingSeekRef.current = null
      failedSeeks.current = 0
      setSeekError('')
      return true
    } catch {
      pendingSeekRef.current = next
      failedSeeks.current += 1
      if (failedSeeks.current >= 3) setSeekError('画面读得比声音慢，播放时可能停住；导出完整成片后播放即可。')
      return false
    }
  }, [])

  const settleSeek = useCallback(() => {
    const node = videoRef.current
    if (!node || node.readyState < 1) return
    const { positionSec: nowPos, playing: nowPlaying } = latestRef.current
    const target = clampTarget(node, pendingSeekRef.current ?? nowPos)
    if (pendingSeekRef.current !== null || (!nowPlaying && Math.abs(node.currentTime - target) > 0.03)) {
      seekTo(node, target)
    }
  }, [seekTo])

  useEffect(() => {
    failedSeeks.current = 0
    pendingSeekRef.current = null
    lastSeekRef.current = { target: -1, at: 0 }
    setSeekError('')
    setVideoError('')
  }, [src])

  // Follow the audio clock. While playing, a small drift is ignored so the two
  // clocks do not fight; a large one re-seeks. While paused, the picture follows
  // every seek, which is what makes scrubbing usable.
  //
  // No `play()` here: this effect runs on every position tick, and calling
  // `play()` on an already-playing element once per frame (measured 51 times a
  // second) buys nothing — the second effect below is what starts the picture
  // when the transport starts (improvement plan 03, I-47). It also hid a real
  // failure: a rejected autoplay retried forever, so the error flashed past.
  useEffect(() => {
    const node = videoRef.current
    if (!node || !hasVideo) return
    const target = clampTarget(node, positionSec)
    if (node.readyState < 1) {
      pendingSeekRef.current = target
      return
    }
    if (!playing) {
      if (Math.abs(node.currentTime - target) > 0.03 || pendingSeekRef.current !== null) seekTo(node, target)
      return
    }
    // Do not stack a second seek on an in-flight one unless it is heading
    // somewhere else: interrupting decode every frame keeps the picture black.
    // A slow decoder may already be behind when seeked fires. Give the first
    // frames time to play before correcting drift, without delaying a new jump.
    const settling = performance.now() - lastSeekRef.current.settledAt < 450
    if (node.seeking || settling) {
      const last = lastSeekRef.current
      const elapsed = (performance.now() - last.at) / 1000
      if (Math.abs(last.target - target) < DRIFT_LIMIT_SEC ||
          Math.abs(last.target + elapsed - target) < DRIFT_LIMIT_SEC) return
    }
    if (Math.abs(node.currentTime - target) > DRIFT_LIMIT_SEC) seekTo(node, target)
  }, [positionSec, playing, hasVideo, seekTo, src])

  // Starting the audio transport should also start the picture; pausing should
  // freeze it, otherwise the two drift apart while the person reads the timeline.
  useEffect(() => {
    const node = videoRef.current
    if (!node || !hasVideo) return
    if (playing) {
      const started = node.play()
      if (started && typeof started.catch === 'function') started.catch(() => {})
    } else if (typeof node.pause === 'function') {
      node.pause()
    }
  }, [playing, hasVideo, src])

  return h('div', {
    style: {
      border: `1px solid ${C.border}`, borderRadius: 8, background: '#000', position: 'relative',
      overflow: 'hidden', display: 'flex', alignItems: 'center', justifyContent: 'center',
      // The box takes the height its row gives it and letterboxes the picture
      // inside (`objectFit: contain`). A fixed 16:9 box would grow on a wide
      // screen and eat the room the tracks need; letterboxing is what 剪映 does
      // too, and the user accepted the black bars.
      width: '100%', height: '100%', minHeight: 0,
    },
  },
    hasVideo
      ? !src ? null : h('video', {
        key: src,
        ref: videoRef,
        src,
        style: { width: '100%', height: '100%', objectFit: 'contain', background: '#000' },
        muted: true,
        playsInline: true,
        preload: 'auto',
        onLoadedMetadata: settleSeek,
        onLoadedData: settleSeek,
        onCanPlay: settleSeek,
        onSeeked: () => {
          const node = videoRef.current
          if (!node || node.seeking) return
          if (latestRef.current.playing) {
            lastSeekRef.current.settledAt = performance.now()
            return
          }
          if (Math.abs(node.currentTime - clampTarget(node, latestRef.current.positionSec)) > 0.05) settleSeek()
        },
        onError: () => {
          if (src !== url) setSource({ url, src: url })
          else setVideoError(t('读不出这个工程的视频，时间轴还能用。'))
        },
      })
      : h('div', { style: { color: C.muted, fontSize: 12, textAlign: 'center', padding: 16 } },
        t('这个工程只有音频，没有画面。'),
      ),
    videoError && hasVideo
      ? h('div', { style: { ...S.notice('warn'), position: 'absolute', bottom: 8, left: 8, right: 8 } }, videoError)
      : null,
    // The picture will not seek, so it is standing still while the sound runs.
    // Saying so is the difference between "the plugin is broken" and "this file
    // needs a full export first".
    seekError && hasVideo && !videoError
      ? h('div', { style: { ...S.notice('warn'), position: 'absolute', bottom: 8, left: 8, right: 8 } }, t(seekError))
      : null,
  )
}
