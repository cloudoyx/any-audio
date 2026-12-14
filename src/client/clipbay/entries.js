/**
 * The seven creation entries above the project list (耳朵与剪辑台方案 §2).
 *
 * One row, always the same seven things a person can start: 原创歌曲 / 翻唱歌曲 /
 * 配乐编曲 / 视频制作 / 视频声音重制 / 有声书制作 / ASMR. Clicking one writes a
 * prompt into the chat draft — it never sends a message and never replaces what
 * was already typed (方案 §2: 「沿用『添加到对话』已有的草稿追加能力。按钮只填词，
 * 不自动发送，不清空原文字或附件。」).
 *
 * This module is data and two pure functions on purpose: the panel renders it, and
 * `test/clipbay-entries.mjs` can check the wording and the append rule without a
 * browser, a bundler or React.
 */

/**
 * Prompt text per entry, in both languages.
 *
 * The Chinese strings are the 交互稿 二稿 wording, verbatim. The English ones are
 * written for an English reader rather than translated word for word. They live
 * here instead of in `i18n.js` on purpose: this surface is still being designed,
 * and adding a dozen keys to the shared table for copy that may still change
 * would make every future wording edit a two-file edit.
 */
export const CREATION_ENTRIES = [
  {
    id: 'original',
    label: { zh: '原创歌曲', en: 'Original song' },
    intent: {
      zh: '主题、曲风、语言、声库、人声与伴奏分轨',
      en: 'subject, style, language, voicebank, vocal and backing on separate tracks',
    },
    prompt: {
      zh: '帮我写一首关于夏末海边的中文流行歌，用绮萱演唱，主唱、钢琴、贝斯和鼓分轨，保留可编辑的人声谱。',
      en: 'Write me a Chinese pop song about the seaside at the end of summer, sung by 绮萱, with the vocal, piano, bass and drums on separate tracks, and keep an editable vocal score.',
    },
  },
  {
    id: 'cover',
    label: { zh: '翻唱歌曲', en: 'Cover song' },
    intent: {
      zh: '源文件、声库、保留伴奏，原唱参考轨可选',
      en: 'source file, voicebank, keep the backing, optional reference vocal',
    },
    prompt: {
      zh: '用绮萱翻唱我附上的这首歌，保留原伴奏，主唱单独一轨，生成可编辑的带词谱。',
      en: 'Use 绮萱 to cover the song I attached, keep the original backing, put the lead vocal on its own track and give me an editable lyric score.',
    },
  },
  {
    id: 'score',
    label: { zh: '配乐编曲', en: 'Score and arrange' },
    intent: {
      zh: '场景、时长、配器、循环、是否避让旁白',
      en: 'scene, length, instruments, looping, ducking under narration',
    },
    prompt: {
      zh: '为一段 60 秒的森林探索场景编曲，用钢琴和弦乐，能循环播放，旁白出现时降低配乐。',
      en: 'Score a 60-second forest exploration scene with piano and strings, loopable, and bring the music down whenever the narration comes in.',
    },
  },
  {
    id: 'video',
    label: { zh: '视频制作', en: 'Video' },
    intent: {
      zh: '素材或故事、画面节奏、配音与配乐',
      en: 'material or story, picture rhythm, voice and music',
    },
    prompt: {
      zh: '用我提供的照片制作 30 秒旅行短片，按音乐节奏切换画面，保留环境声。',
      en: 'Turn the photos I provide into a 30-second travel short film, cutting the picture to the music and keeping the ambience.',
    },
  },
  {
    id: 'resound',
    label: { zh: '视频声音重制', en: 'Redo video sound' },
    intent: {
      zh: '保留画面及指定对白，按动作重做环境与音效',
      en: 'keep the picture and the dialogue that stays, rebuild ambience and effects from the action',
    },
    prompt: {
      zh: '保留视频画面和对白，按画面动作重新制作脚步、环境音和配乐，各自独立成轨。',
      en: 'Keep the picture and the dialogue of this video, and rebuild the footsteps, ambience and score from what happens on screen, each on its own track.',
    },
  },
  {
    id: 'audiobook',
    label: { zh: '有声书制作', en: 'Audiobook' },
    intent: {
      zh: '文本制作与已有对白对轨，分别安排角色、音乐和音效',
      en: 'text or already-recorded dialogue, with roles, music and effects arranged separately',
    },
    prompt: {
      zh: '我已经录好并对齐对白，请先听一遍，根据情节加入氛围音、动作音效和配乐，不要移动对白。',
      en: 'My dialogue is already recorded and lined up. Listen through it first, then add atmosphere, action effects and a score to fit the story, and do not move the dialogue.',
    },
  },
  {
    id: 'asmr',
    label: { zh: 'ASMR', en: 'ASMR' },
    intent: {
      zh: '近距离轻声、左右空间、环境层次、避免突发响声',
      en: 'close whisper, left-right space, layered ambience, nothing sudden or loud',
    },
    prompt: {
      zh: '制作一段雨夜书房 ASMR，轻声耳语、翻页声、窗外细雨分轨，避免突然的大声响。',
      en: 'Make an ASMR piece set in a study on a rainy night: whispered voices, turning pages and rain outside the window on separate tracks, and nothing sudden or loud.',
    },
  },
]

/**
 * The stroke path per entry, for the small icon in front of the label.
 *
 * Kept as data so the panel can draw it with one `h('svg', …)` call and this file
 * stays importable without React.
 */
export const ENTRY_ICONS = {
  original: 'M9 17V5l11-2v12M9 17a3 3 0 1 1-6 0 3 3 0 1 1 6 0M20 15a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  cover: 'M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0M12 18v4m-3 0h6',
  score: 'M3 6h5m4 0h9M3 12h11m4 0h3M3 18h3m4 0h11M8 4v4m8 2v4M8 16v4',
  video: 'M3 5h18v14H3zM10 9l5 3-5 3z',
  resound: 'M3 8v8m5-12v16m5-13v10m5-14v18m4-11v4',
  audiobook: 'M12 6Q7 2 2 4v15q5-2 10 2 5-4 10-2V4q-5-2-10 2v15',
  asmr: 'M4 11a8 8 0 1 1 15 4c-3 4-3 7-7 7-3 0-4-2-4-4m0-7a4 4 0 1 1 7 2l-2 2',
}

/**
 * Append one entry's prompt to whatever is already in the draft.
 *
 * Three rules, all from 方案 §2 and all visible in the accept criteria:
 *  - the existing text is never replaced — the prompt goes on its own line;
 *  - an untouched earlier fill is swapped for the new one, so clicking through the
 *    entries does not pile seven prompts into one message;
 *  - once the person has edited around the earlier fill, nothing is removed —
 *    their words win over the convenience.
 *
 * `previous` is the text this surface wrote last (or null). It is only recognised
 * as "still untouched" when the draft ends with it.
 */
export function draftWithEntry(currentDraft, promptText, previous) {
  const current = typeof currentDraft === 'string' ? currentDraft : ''
  const text = typeof promptText === 'string' ? promptText : ''
  if (text === '') return current

  let base = current
  if (typeof previous === 'string' && previous !== '') {
    const trimmed = base.replace(/\s+$/, '')
    if (trimmed.endsWith(previous)) {
      base = trimmed.slice(0, trimmed.length - previous.length).replace(/\s+$/, '')
    }
  }
  if (base.trim() === '') return text
  return `${base.replace(/\s+$/, '')}\n${text}`
}

/** One entry's label / intent / prompt in the language the page is showing. */
export function entryText(entry, lang) {
  const pick = (field) => (field && (field[lang] ?? field.zh)) || ''
  return {
    label: pick(entry?.label),
    intent: pick(entry?.intent),
    prompt: pick(entry?.prompt),
  }
}
