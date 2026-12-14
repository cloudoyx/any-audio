/**
 * What a track is, said in colour (交互稿 二稿 §3).
 *
 * Four families — 演唱 / 音源 / 音效 / 配音 — and one neutral for everything else.
 * Within a family the shade steps, so six instrument tracks read as six instruments
 * instead of one blue wall; the family is what the eye groups, the shade is what it
 * separates.
 *
 * The family is derived, never stored: a track's `category` alone cannot answer
 * the question. Old projects file a singing track under `tts` (方案 §4 核查: 「不能
 * 靠轨道分类判断能否编辑」), so a `sing` material on the track is what makes it a
 * singing track. Reading that here means the colour follows the material when a
 * project is imported or repaired, without a schema field to migrate.
 */

/** The four families, plus the neutral one for material nobody has classified. */
export const TRACK_FAMILIES = ['sing', 'instrument', 'sfx', 'tts', 'other']

/**
 * Three shades per family: the middle one is the family's own colour, the other two
 * are the same hue lifted and deepened. Hand-picked rather than computed: a hue
 * shift computed from a base drifts between browsers once colour spaces differ.
 */
const SHADES = {
  sing: ['#5fd8c0', '#8fe4d3', '#3fb8a2'],
  instrument: ['#81a6ff', '#a8c1ff', '#5f88e8'],
  sfx: ['#eeac64', '#f2c692', '#d08e44'],
  tts: ['#a58bf6', '#c0adf9', '#8a6ae0'],
  other: ['#8f98a8', '#aab2c0', '#73798a'],
}

/** The name shown when someone asks what a colour means. */
export const FAMILY_LABEL = {
  sing: { zh: '演唱', en: 'Vocals' },
  instrument: { zh: '音源', en: 'Instruments' },
  sfx: { zh: '音效', en: 'Effects' },
  tts: { zh: '配音', en: 'Voice' },
  other: { zh: '其他', en: 'Other' },
}

/**
 * Which family a track belongs to.
 *
 * `materialById` maps material id → material record, so a `sing` material can be
 * found without walking the project. A missing material (a broken reference)
 * simply does not contribute — the track keeps its category's answer.
 */
export function trackFamily(track, materialById) {
  const materials = (track?.items ?? [])
    .map((item) => materialById?.get?.(item.material))
    .filter(Boolean)
  // Singing first: it is the one family that decides what the person can edit, and
  // the draft is explicit that the stored category cannot be trusted for it.
  if (materials.some((material) => material.kind === 'sing')) return 'sing'
  switch (track?.category) {
    case 'music':
      return 'instrument'
    case 'tts':
      return 'tts'
    case 'foley':
    case 'ambience':
      return 'sfx'
    default:
      // 'video-audio' and 'other' land here on purpose: the picture's own sound is
      // source material, not something the four families describe.
      return 'other'
  }
}

/**
 * The colour of every track, plus the family it was read as.
 *
 * The shade index counts within the family in project order, so a track keeps its
 * shade as long as it stays where it is — reordering the project re-shades it,
 * which is the honest behaviour: the numbers mean "third instrument", not "this
 * particular instrument forever".
 */
export function trackStyles(tracks, materialById) {
  const counts = new Map()
  const styles = new Map()
  for (const track of tracks ?? []) {
    const family = trackFamily(track, materialById)
    const index = counts.get(family) ?? 0
    counts.set(family, index + 1)
    styles.set(track.id, { family, shade: index % 3, color: SHADES[family][index % 3] })
  }
  return styles
}

/** The colour a style entry resolves to, defaulting to the neutral family. */
export function trackColor(style) {
  const family = TRACK_FAMILIES.includes(style?.family) ? style.family : 'other'
  return SHADES[family][((style?.shade ?? 0) + 3) % 3]
}
