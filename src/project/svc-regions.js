// Shared by the editor and the singing tool. Positions are integer frames
// relative to the original vocal, never timeline positions. End is exclusive.
function checkSpan(start, end, frames) {
  if (!Number.isSafeInteger(frames) || !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) || start < 0 || start >= end || end > frames) {
    throw new RangeError('换声选区必须在人声范围内，且结束位置晚于起点')
  }
}

function sameSettings(a, b) {
  return Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(key => Object.hasOwn(b, key) && a[key] === b[key])
}

function append(list, start, end, settings) {
  if (start >= end || !Object.keys(settings).length) return
  const last = list.at(-1)
  if (last && last.end === start && sameSettings(last.settings, settings)) {
    last.end = end
  } else {
    list.push({ start, end, settings: { ...settings } })
  }
}

// Store only explicit overrides. null clears the region, a null field clears
// just that override. An explicit value equal to today's default stays pinned.
export function editSvcRegions(regions, frames, { start, end }, patch) {
  checkSpan(start, end, frames)
  const result = []
  let pos = 0
  function visit(left, right, settings) {
    if (right <= start || left >= end) return append(result, left, right, settings)
    append(result, left, start, settings)
    if (patch !== null) {
      const next = { ...settings, ...patch }
      for (const key of Object.keys(next)) if (next[key] === null) delete next[key]
      append(result, Math.max(left, start), Math.min(right, end), next)
    }
    append(result, end, right, settings)
  }
  for (const region of regions) {
    checkSpan(region.start, region.end, frames)
    if (region.start < pos) throw new RangeError('换声区域重叠或顺序错误')
    visit(pos, region.start, {})
    visit(region.start, region.end, region.settings)
    pos = region.end
  }
  visit(pos, frames, {})
  return result
}

// Both inputs cover the same source context, already aligned to the project
// sample rate. The join never borrows frames from outside the selection.
export function spliceSvcChannel(base, converted, { start, end }, fadeFrames) {
  checkSpan(start, end, base.length)
  if (converted.length !== base.length) throw new RangeError('换声结果与原音频未对齐')
  if (!Number.isSafeInteger(fadeFrames) || fadeFrames < 0) throw new RangeError('无效的过渡长度')
  const out = base.slice()
  const fade = Math.min(fadeFrames, Math.floor((end - start - 1) / 2))
  for (let i = start; i < end; i++) {
    if (!Number.isFinite(converted[i])) throw new Error('换声结果中存在无效采样')
    const distance = Math.min(start ? i - start : Infinity, end < base.length ? end - 1 - i : Infinity)
    const weight = distance < fade ? (1 - Math.cos(Math.PI * distance / fade)) / 2 : 1
    out[i] = weight === 1 ? converted[i] : base[i] + weight * (converted[i] - base[i])
  }
  return out
}
