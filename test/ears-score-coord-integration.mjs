import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { analyzeScoreCoord } from '../src/audio/ears-score-coord.js'
import { buildProjectScore, scoreCoordLines } from '../src/audio/ears-score-coord-project.js'
import { createProject, readProject, saveProject, writeMaterialIndex } from '../src/project/store.js'
import { projectDir } from '../src/project/paths.js'
import { earsToolDefinition, setEarsJobRunner } from '../src/tools/ears.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const scratch = join(root, '.anyaudio', 'test-score-coord-integration')
const workspace = join(scratch, 'workspace')
const hostHome = join(scratch, 'host-home')
let passed = 0
let failed = 0

async function step(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok   ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL ${name}\n     ${error?.stack ?? error}`)
  }
}

function losslessPath(value, path = '$', seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return null
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0) ? null : path
  if (typeof value !== 'object') return `${path}: ${typeof value}`
  if (seen.has(value) || !Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) return `${path}: non-plain or cycle`
  if (Array.isArray(value) && Object.getPrototypeOf(value) !== Array.prototype) return `${path}: non-plain array`
  seen.add(value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwn(value, i)) return `${path}[${i}]: sparse array`
      const bad = losslessPath(value[i], `${path}[${i}]`, seen)
      if (bad) return bad
    }
  } else {
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string' || !Object.prototype.propertyIsEnumerable.call(value, key)) return `${path}: non-plain key`
      const bad = losslessPath(value[key], `${path}.${key}`, seen)
      if (bad) return bad
    }
  }
  seen.delete(value)
  return null
}

const assertHost = (value) => assert.equal(losslessPath(value), null)
const textOf = (value) => earsToolDefinition.output.render({}, value).map((block) => block.text).join('\n')

function material(id, label, durationSec, snapshot = 'sources/group.score.json', kind = 'music-stem') {
  return {
    id,
    file: `materials/${id}.wav`,
    durationSec,
    sampleRate: 48000,
    channels: 2,
    kind,
    bytes: 1024,
    peakDb: -12,
    rmsDb: -24,
    source: {
      kind: 'generated',
      ...(snapshot ? { snapshot } : {}),
      tool: 'anyaudio_music',
      label,
    },
  }
}

function singMaterial(id, { kind = 'sing', durationSec = 5, score = `sources/${id}.score.json`, tool = 'anyaudio_sing' } = {}) {
  return {
    id,
    file: `materials/${id}.wav`,
    durationSec,
    sampleRate: 48000,
    channels: 2,
    kind,
    bytes: 1024,
    peakDb: -12,
    rmsDb: -24,
    source: {
      kind: 'generated',
      snapshot: `sources/${id}.sing.json`,
      ...(score ? { score, scoreVersion: 1 } : {}),
      tool,
      label: '单唱夹具',
    },
  }
}

function singScoreDocument(materialId, overrides = {}) {
  return {
    kind: 'anyaudio-sing-score',
    version: 1,
    materialId,
    source: 'anyaudio_sing',
    method: 'direct',
    estimated: false,
    createdAt: '2026-12-22T00:00:00.000Z',
    timebase: 'absolute',
    durationSec: 5,
    materialDurationSec: 5,
    sampleRate: 48000,
    voicebank: 'OwnBank_v1',
    device: 'cpu',
    notes: [{ id: 'n1', start: 1, dur: 1, midi: 67, lyric: '啊' }],
    phrases: [],
    seq: 2,
    ...overrides,
  }
}

function item(id, materialId, { startSec = 0, inSec = 0, outSec = 5, muted = false, label = '' } = {}) {
  return {
    id,
    material: materialId,
    label,
    startSec,
    inSec,
    outSec,
    gainDb: 0,
    pan: 0,
    fadeInSec: 0,
    fadeOutSec: 0,
    muted,
  }
}

function track(id, name, items, { muted = false, solo = false } = {}) {
  return { id, name, category: 'music', muted, solo, items }
}

async function fixtureProject(id, name, snapshot, tracks, materials) {
  await createProject(workspace, { id, name, by: 'agent', note: '集成测试夹具' })
  const project = await readProject(workspace, id)
  project.tracks = tracks
  await saveProject(workspace, project, { by: 'agent', note: '写入测试轨道' })
  const dir = projectDir(workspace, id)
  await mkdir(join(dir, 'sources'), { recursive: true })
  if (snapshot) await writeFile(join(dir, 'sources', 'group.score.json'), `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
  await writeMaterialIndex(workspace, id, { materials })
}

async function writeSourceFixture(projectId, name, document) {
  const path = join(projectDir(workspace, projectId), 'sources', name)
  await writeFile(path, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
}

async function fileSnapshot(path) {
  const info = await stat(path)
  const body = await readFile(path)
  return { size: info.size, mtimeMs: info.mtimeMs, sha256: createHash('sha256').update(body).digest('hex') }
}

async function footprint(dir) {
  const rows = []
  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      rows.push(`${relative(dir, full).replace(/\\/g, '/')}${entry.isDirectory() ? '/' : ''}`)
      if (entry.isDirectory()) await walk(full)
    }
  }
  await walk(dir)
  return rows.sort()
}

const previousEnv = {}
for (const key of ['ANYAUDIO_HOME', 'ANYAUDIO_CONFIG', 'ANYAUDIO_STATE', 'ANYAUDIO_EARS_DIR', 'ANYAUDIO_WORKSPACE']) previousEnv[key] = process.env[key]
for (const key of ['ANYAUDIO_STATE', 'ANYAUDIO_EARS_DIR', 'ANYAUDIO_WORKSPACE']) delete process.env[key]
process.env.ANYAUDIO_HOME = hostHome
process.env.ANYAUDIO_CONFIG = join(scratch, 'host-config.json')

await rm(scratch, { recursive: true, force: true })
await mkdir(workspace, { recursive: true })

const originalScore = {
  title: '小二度夹具',
  tracks: [
    { name: '甲', notes: [[0, 1, 60, 88]] },
    { name: '乙', notes: [[0.1, 1, 61, 88]] },
  ],
}
const exportedScore = {
  kind: 'anyaudio-score-file-v1',
  version: 1,
  title: '导出谱夹具',
  durationSec: 2,
  tracks: [
    { name: '甲', notes: [[0, 1, 60, 88]] },
    { name: '乙', notes: [[0.1, 1, 61, 88]] },
  ],
}
const exec = { agent: { workspaceRoot: workspace } }
let jobCalls = 0
setEarsJobRunner(async () => {
  jobCalls += 1
  throw new Error('score_coord must never call the ears worker')
})

const sharedGroup = {
  title: '分组原谱',
  tracks: [
    { name: 'A', notes: [[0, 1, 60, 88]] },
    { name: 'B', notes: [[0.1, 1, 61, 88]] },
    { name: 'C', notes: [[0, 1, 48, 88]] },
  ],
}
await fixtureProject(
  'prj_scshift',
  '移位与重复快照夹具',
  sharedGroup,
  [
    track('trk_a_renamed', '甲的工程轨（改名）', [item('itm_a', 'mat_a', { startSec: 10, outSec: 3 })]),
    track('trk_b_renamed', '乙的工程轨（改名）', [item('itm_b', 'mat_b', { startSec: 10, outSec: 3 })]),
  ],
  [material('mat_a', 'A', 5), material('mat_b', 'B', 5)],
)

const clipSnapshot = {
  title: '裁剪夹具',
  tracks: [
    {
      name: '主奏',
      notes: [
        [0.5, 0.2, 72, 88],
        [0.8, 0.6, 61, 88],
        [1, 1, 59, 88],
        [2.5, 0.5, 64, 88],
        [2.9, 0.6, 67, 88],
        [3, 0.5, 69, 88],
      ],
    },
    { name: '鼓组', drums: true, notes: [[2, 0.2, 36, 88], [2.95, 0.4, 38, 88]] },
    { name: '未被选中的第三声部', notes: [[1, 1, 43, 88]] },
  ],
}
await fixtureProject(
  'prj_scclip',
  '片段起点与裁剪夹具',
  clipSnapshot,
  [
    track('trk_lead', '主奏轨（改名）', [item('itm_lead', 'mat_lead', { startSec: 10, inSec: 1, outSec: 3 })]),
    track('trk_drum', '节奏轨（改名）', [item('itm_drum', 'mat_drum', { startSec: 10, inSec: 1, outSec: 3.5 })]),
  ],
  [material('mat_lead', '主奏', 5), material('mat_drum', '鼓组', 2.98)],
)

const muteSnapshot = {
  title: '静音独奏夹具',
  tracks: [
    { name: '甲', notes: [[0, 1, 60, 88], [4, 1, 64, 88]] },
    { name: '乙', notes: [[0.1, 1, 61, 88]] },
    { name: '丙', notes: [[0, 1, 48, 88]] },
  ],
}
await fixtureProject(
  'prj_scmute',
  '静音独奏与覆盖缺口夹具',
  muteSnapshot,
  [
    track('trk_plain', '普通非独奏轨', [item('itm_plain', 'mat_off', { outSec: 6 })]),
    track('trk_muted_solo', '静音但独奏轨', [item('itm_muted_solo', 'mat_c', { outSec: 6 })], { muted: true, solo: true }),
    track('trk_solo_a', '独奏甲轨描述', [
      item('itm_clip_muted', 'mat_a', { muted: true, outSec: 6 }),
      item('itm_no_snapshot', 'mat_nosnap', { startSec: 1, outSec: 3 }),
      item('itm_unmapped', 'mat_unmapped', { startSec: 1, outSec: 3 }),
      item('itm_missing_material', 'mat_absent', { startSec: 1, outSec: 3 }),
      item('itm_bad_snapshot', 'mat_badjson', { startSec: 1, outSec: 3 }),
      item('itm_a_live', 'mat_a', { startSec: 2, outSec: 3 }),
    ], { solo: true }),
    track('trk_solo_b', '独奏乙轨描述', [item('itm_b_live', 'mat_b', { startSec: 4, outSec: 3 })], { solo: true }),
  ],
  [
    material('mat_off', '甲', 6),
    material('mat_a', '甲', 6),
    material('mat_b', '乙', 6),
    material('mat_c', '丙', 6),
    material('mat_nosnap', '甲', 6, null),
    material('mat_unmapped', '幽灵', 6),
    material('mat_badjson', '甲', 6, 'sources/missing.score.json'),
  ],
)

await fixtureProject(
  'prj_scmix',
  '普通混音展开夹具',
  sharedGroup,
  [track('trk_mix', '整曲混音轨', [item('itm_mix', 'mat_mix', { startSec: 5, outSec: 3 })])],
  [material('mat_mix', '分组原谱', 5, 'sources/group.score.json', 'music')],
)

const ownSingScore = singScoreDocument('mat_vox', {
  durationSec: 4.05,
  materialDurationSec: 3.2,
  notes: [
    { id: 'n1', start: 0.4, dur: 0.3, midi: 65, lyric: '前' },
    { id: 'n2', start: 1, dur: 1, midi: 67, lyric: '裁' },
    { id: 'n3', start: 2.4, dur: 0.9, midi: 69, lyric: '尾' },
    { id: 'n4', start: 3.1, dur: 0.4, midi: 70, lyric: '残' },
    { id: 'n5', start: 3.2, dur: 0.5, midi: 71, lyric: '外' },
  ],
  seq: 6,
})
await fixtureProject(
  'prj_scsing',
  '自有声库单唱与铺底夹具',
  { title: '单唱铺底', tracks: [{ name: '铺底', notes: [[0.1, 0.8, 68, 88]] }] },
  [
    track('trk_vox', '主唱轨（工程改名）', [item('itm_vox', 'mat_vox', { startSec: 10, inSec: 1.1, outSec: 5 })]),
    track('trk_vox_muted', '静音的另一条单唱轨', [item('itm_vox_muted', 'mat_vox', { startSec: 20, outSec: 5 })], { muted: true }),
    track('trk_bed', '铺底轨（工程改名）', [item('itm_bed', 'mat_bed', { startSec: 10, outSec: 4 })]),
  ],
  [singMaterial('mat_vox', { durationSec: 3.2 }), material('mat_bed', '铺底', 5)],
)
await writeSourceFixture('prj_scsing', 'mat_vox.score.json', ownSingScore)

const rejectedSing = [
  ['miss', '缺谱文件', { score: 'sources/absent.score.json' }, singScoreDocument('mat_miss')],
  ['legacy', '只有旧演唱元数据', { score: null }, { text: '旧歌词', device: 'cpu' }],
  ['ears', '识谱恢复估算谱', {}, singScoreDocument('mat_ears', { source: 'ears', method: 'ears', estimated: true })],
  ['estimated', '估算直唱谱', {}, singScoreDocument('mat_estimated', { estimated: true })],
  ['imported', '导入替换谱', {}, singScoreDocument('mat_imported', { source: 'imported' })],
  ['owner', '归属别的素材', {}, singScoreDocument('mat_someone_else')],
  ['relative', '时间基准不明', {}, singScoreDocument('mat_relative', { timebase: 'phrase-relative' })],
  ['novoice', '未记录声库', {}, singScoreDocument('mat_novoice', { voicebank: null })],
]
await fixtureProject(
  'prj_scsinggaps',
  '单唱覆盖缺口不猜测夹具',
  { title: '仅铺底有效', tracks: [{ name: '铺底', notes: [[0, 1, 48, 88]] }] },
  [
    track('trk_gap_bed', '铺底轨', [item('itm_gap_bed', 'mat_gap_bed', { outSec: 5 })]),
    ...rejectedSing.map(([key, name]) => track(`trk_gap_${key}`, name, [item(`itm_gap_${key}`, `mat_${key}`, { outSec: 5 })])),
  ],
  [
    material('mat_gap_bed', '铺底', 5),
    ...rejectedSing.map(([key, name, options]) => singMaterial(`mat_${key}`, options)),
  ],
)
for (const [key, , , document] of rejectedSing) {
  if (key === 'miss' || key === 'legacy') continue
  await writeSourceFixture('prj_scsinggaps', `mat_${key}.score.json`, document)
}
await writeSourceFixture('prj_scsinggaps', 'mat_legacy.sing.json', rejectedSing[1][3])

await createProject(workspace, { id: 'prj_scempty', name: '空工程夹具', by: 'agent', note: '集成测试夹具' })

const scoreDir = join(workspace, 'score-fixtures')
await mkdir(scoreDir, { recursive: true })
await writeFile(join(scoreDir, 'clash.json'), `${JSON.stringify(originalScore)}\n`, 'utf8')
await writeFile(join(scoreDir, 'malformed.json'), '{"tracks": [', 'utf8')
await writeFile(join(scoreDir, 'array.json'), '[]\n', 'utf8')

try {
  await step('schema documents standalone score_coord, exclusive inputs and preserved audio tasks', () => {
    const schema = earsToolDefinition.parameters
    const props = schema.properties
    for (const task of ['separate', 'transcribe', 'score', 'music', 'perform', 'coord', 'checkup', 'score_coord']) {
      assert.ok(props.tasks.items.enum.includes(task), `missing task ${task}`)
    }
    assert.equal(props.scoreData.type, 'object')
    assert.equal(props.scoreData.additionalProperties, true)
    assert.match(earsToolDefinition.description, /"score_coord" is a standalone pure-score task/)
    assert.match(earsToolDefinition.description, /no audio input, model, ears runtime or settings check/)
    assert.match(earsToolDefinition.description, /original or exported score object/)
    assert.match(earsToolDefinition.description, /frozen score snapshots/)
    assert.match(props.score.description, /perform/)
    assert.match(props.score.description, /score_coord/)
    assert.match(props.project.description, /committed project\.json/)
    assert.match(props.project.description, /score_coord/)
    assert.match(props.scoreTracks.description, /score_coord/)
    assert.match(props.range.description, /score_coord/)
    assert.equal(earsToolDefinition.output.schema.properties.scoreCoord.oneOf[0].type, 'object')
    assert.match(props.tasks.description, /tasks:\["score_coord"\]/)
    assert.match(props.input.description, /score_coord/)
  })

  await step('inline original scoreData is pure, structured, reported and lossless', async () => {
    const before = JSON.stringify(originalScore)
    const expected = analyzeScoreCoord(originalScore)
    const got = await earsToolDefinition.execute({ tasks: ['score_coord'], scoreData: originalScore }, exec)
    assertHost(got)
    assert.equal(got.ok, true)
    assert.deepEqual(got.tasks, ['score_coord'])
    assert.ok(got.outDir, 'score_coord stores its result in a job folder')
    assert.ok(got.products?.scoreCoord)
    assert.equal(got.score, undefined, 'score_coord must not replace the transcription score result')
    assert.equal(got.scoreCoord.source.kind, 'scoreData')
    assert.equal(got.scoreCoord.source.timeOrigin, 'score')
    assert.equal(got.scoreCoord.source.title, '小二度夹具')
    assert.deepEqual(got.scoreCoord.summary, expected.summary)
    assert.deepEqual(got.scoreCoord.issues, expected.issues)
    assert.equal(got.scoreCoord.issues.length, 1)
    const issue = got.scoreCoord.issues[0]
    assert.equal(issue.kind, 'cross-track-semitone-overlap')
    assert.equal(issue.startSec, 0.1)
    assert.equal(issue.endSec, 1)
    assert.deepEqual(issue.tracks, ['甲', '乙'])
    assert.ok(Array.isArray(issue.notes) && issue.notes.length === 2)
    assert.equal(issue.evidence.overlapSec, 0.9)
    assert.equal(issue.evidence.intervalClass, 1)
    assert.ok(Array.isArray(got.scoreCoord.limits) && got.scoreCoord.limits.length > 0)
    assert.equal(JSON.stringify(originalScore), before, 'inline input must not be mutated')
    assert.equal(jobCalls, 0)
    const text = textOf(got)
    assert.match(text, /只核谱面，不读取音频/)
    assert.match(text, /跨轨半音重叠/)
    assert.match(text, /甲、乙/)
    assert.match(text, /重叠 0\.9 秒/)
    assert.match(text, /各声部音名：甲 C4；乙 C#4/)
    assert.match(text, /范围与限制/)
    assert.doesNotMatch(text, /undefined|NaN|Infinity|产物目录/)
  })

  await step('inline exported earScore is accepted with the same pure analysis', async () => {
    const expected = analyzeScoreCoord(exportedScore)
    const got = await earsToolDefinition.execute({ tasks: ['score_coord'], scoreData: exportedScore }, exec)
    assertHost(got)
    assert.deepEqual(got.scoreCoord.summary, expected.summary)
    assert.deepEqual(got.scoreCoord.issues, expected.issues)
    assert.equal(got.scoreCoord.source.kind, 'scoreData')
    assert.equal(got.scoreCoord.source.title, '导出谱夹具')
    assert.equal(got.scoreCoord.issues[0].kind, 'cross-track-semitone-overlap')
  })

  await step('score path accepts workspace-relative and absolute files without touching audio', async () => {
    const expected = analyzeScoreCoord(JSON.parse(await readFile(join(scoreDir, 'clash.json'), 'utf8')))
    const relativeResult = await earsToolDefinition.execute({ tasks: ['score_coord'], score: 'score-fixtures/clash.json' }, exec)
    assertHost(relativeResult)
    assert.equal(relativeResult.scoreCoord.source.kind, 'score')
    assert.equal(relativeResult.scoreCoord.source.file, 'score-fixtures/clash.json')
    assert.equal(relativeResult.scoreCoord.source.timeOrigin, 'score')
    assert.deepEqual(relativeResult.scoreCoord.issues, expected.issues)
    const absoluteResult = await earsToolDefinition.execute({ tasks: ['score_coord'], score: join(scoreDir, 'clash.json') }, exec)
    assertHost(absoluteResult)
    assert.deepEqual(absoluteResult.scoreCoord.issues, expected.issues)
    assert.equal(jobCalls, 0)
  })

  await step('scoreTracks and score range filter direct scores on score time', async () => {
    const one = await earsToolDefinition.execute({ tasks: ['score_coord'], scoreData: originalScore, scoreTracks: ['甲'] }, exec)
    assertHost(one)
    assert.equal(one.scoreCoord.summary.tracks, 1)
    assert.equal(one.scoreCoord.summary.issueCount, 0)
    assert.deepEqual(one.scoreCoord.coverage.selection.matched, ['甲'])
    assert.match(textOf(one), /曲名筛选：请求 甲；命中 甲/)
    const range = await earsToolDefinition.execute({ tasks: ['score_coord'], scoreData: originalScore, range: { startSec: 0.2, endSec: 0.8 } }, exec)
    assertHost(range)
    assert.equal(range.scoreCoord.issues.length, 1)
    assert.equal(range.scoreCoord.issues[0].startSec, 0.2)
    assert.equal(range.scoreCoord.issues[0].endSec, 0.8)
    assert.equal(range.scoreCoord.issues[0].evidence.overlapSec, 0.6)
    assert.equal(range.scoreCoord.summary.durationSec, 0.6)
    assert.match(textOf(range), /核对区间：0\.2–0\.8 秒（已指定 range）/)
  })

  await step('source exclusivity, audio options and mixed tasks are rejected before any worker', async () => {
    const cases = [
      [{ tasks: ['score_coord'] }, /需要且只能选择一种输入/],
      [{ tasks: ['score_coord'], score: 'score-fixtures/clash.json', scoreData: originalScore }, /只能选择一种输入，现在同时给了/],
      [{ tasks: ['score_coord'], scoreData: originalScore, project: 'prj_scshift' }, /只能选择一种输入/],
      [{ tasks: ['score_coord'], score: 'score-fixtures/clash.json', scoreData: originalScore, project: 'prj_scshift' }, /score、scoreData、project/],
      [{ tasks: ['score_coord'], scoreData: [] }, /必须是包含 tracks 的谱面对象/],
      [{ tasks: ['score_coord'], scoreData: {} }, /缺少 tracks 数组/],
      [{ tasks: ['score_coord'], scoreData: originalScore, input: 'absent.wav' }, /不接受音频输入 input/],
      [{ tasks: ['score_coord'], scoreData: originalScore, outDir: 'score-job' }, /不接受任务目录 outDir/],
      [{ tasks: ['score_coord'], scoreData: originalScore, sources: [{ path: 'a.wav' }] }, /不接受音频声部 sources/],
      [{ tasks: ['score_coord'], scoreData: originalScore, materials: ['mat_a'] }, /不接受素材选择 materials/],
      [{ tasks: ['score_coord'], scoreData: originalScore, compareWith: { project: 'prj_x' } }, /不接受声音对比 compareWith/],
    ]
    for (const [args, pattern] of cases) await assert.rejects(() => earsToolDefinition.execute(args, exec), pattern)
    for (const other of ['checkup', 'music', 'perform', 'coord', 'score', 'transcribe', 'separate']) {
      await assert.rejects(
        () => earsToolDefinition.execute({ tasks: ['score_coord', other], scoreData: originalScore }, exec),
        /只能写成 tasks:\["score_coord"\]/,
      )
      await assert.rejects(
        () => earsToolDefinition.execute({ tasks: [other, 'score_coord'], scoreData: originalScore }, exec),
        /只能写成 tasks:\["score_coord"\]/,
      )
    }
    await assert.rejects(() => earsToolDefinition.execute({ tasks: ['score_coord', 'score_coord'], scoreData: originalScore }, exec), /只能写成 tasks:\["score_coord"\]/)
    assert.equal(jobCalls, 0)
  })

  await step('missing, malformed and non-object score files fail clearly', async () => {
    await assert.rejects(() => earsToolDefinition.execute({ tasks: ['score_coord'], score: 'score-fixtures/absent.json' }, exec), /谱面文件读不到|文件不存在/)
    await assert.rejects(() => earsToolDefinition.execute({ tasks: ['score_coord'], score: 'score-fixtures/malformed.json' }, exec), /不是有效的 JSON/)
    await assert.rejects(() => earsToolDefinition.execute({ tasks: ['score_coord'], score: 'score-fixtures/array.json' }, exec), /必须是包含 tracks 的谱面对象/)
    await assert.rejects(() => earsToolDefinition.execute({ tasks: ['score_coord'], project: 'prj_not_here' }, exec), /读取已保存工程 prj_not_here 失败/)
    await assert.rejects(() => earsToolDefinition.execute({ tasks: ['score_coord'], project: '../outside' }, exec), /读取已保存工程.*失败/)
    await assert.rejects(() => earsToolDefinition.execute({ tasks: ['score_coord'], project: 'prj_scempty' }, exec), /没有可核查的谱面声部/)
  })

  await step('project adapter follows material labels, picks one voice per stem snapshot and shifts to clip start', async () => {
    const built = await buildProjectScore({ workspaceRoot: workspace, projectId: 'prj_scshift' })
    assert.equal(built.source.kind, 'project')
    assert.equal(built.source.projectId, 'prj_scshift')
    assert.deepEqual(built.score.tracks.map((entry) => entry.name), ['A', 'B'])
    assert.deepEqual(built.score.tracks[0].notes, [[10, 1, 60, 88]])
    assert.deepEqual(built.score.tracks[1].notes, [[10.1, 1, 61, 88]])
    assert.deepEqual(built.coverage.counts, {
      projectTracks: 2,
      audibleProjectTracks: 2,
      audibleClips: 2,
      mappedClips: 2,
      sourceVoices: 2,
      voicesInScore: 2,
      notesRead: 2,
      notesIncluded: 2,
      clippedNotes: 0,
      trimmedOutNotes: 0,
      invalidNotes: 0,
    })
    assert.deepEqual(built.coverage.ignored, [])
  })

  await step('saved project returns scoreCoord on project time, with filtering, range and explicit limits', async () => {
    const built = await buildProjectScore({ workspaceRoot: workspace, projectId: 'prj_scshift' })
    const expected = analyzeScoreCoord(built.score)
    const got = await earsToolDefinition.execute({ tasks: ['score_coord'], project: 'prj_scshift' }, exec)
    assertHost(got)
    assert.equal(got.ok, true)
    assert.deepEqual(got.tasks, ['score_coord'])
    assert.ok(got.outDir)
    assert.equal(got.scoreCoord.source.kind, 'project')
    assert.equal(got.scoreCoord.source.projectId, 'prj_scshift')
    assert.equal(got.scoreCoord.source.timeOrigin, 'project')
    assert.deepEqual(got.scoreCoord.summary, expected.summary)
    assert.deepEqual(got.scoreCoord.issues, expected.issues)
    assert.equal(got.scoreCoord.issues.length, 1)
    assert.equal(got.scoreCoord.issues[0].kind, 'cross-track-semitone-overlap')
    assert.equal(got.scoreCoord.issues[0].startSec, 10.1)
    assert.equal(got.scoreCoord.issues[0].endSec, 11)
    assert.deepEqual(got.scoreCoord.issues[0].tracks, ['A', 'B'])
    assert.equal(got.scoreCoord.coverage.project.counts.voicesInScore, 2)
    assert.ok(got.scoreCoord.limits.length >= 10)
    assert.ok(got.scoreCoord.limits.some((line) => line.includes('工程模式只重建磁盘上已保存工程')))
    assert.ok(got.scoreCoord.limits.some((line) => line.includes('不模拟增益')))
    const text = textOf(got)
    assert.match(text, /来源：已保存工程「移位与重复快照夹具」（prj_scshift）/)
    assert.match(text, /跨轨半音重叠｜A、B：音程 minor-second，重叠 0\.9 秒/)
    assert.match(text, /工程重建：检查 2 条轨道，其中发声 2 条/)
    assert.match(text, /送入分析 2 个/)
    assert.match(text, /不模拟增益/)
    assert.doesNotMatch(text, /undefined|NaN|Infinity|产物目录/)

    const one = await earsToolDefinition.execute({ tasks: ['score_coord'], project: 'prj_scshift', scoreTracks: ['A'] }, exec)
    assertHost(one)
    assert.equal(one.scoreCoord.summary.tracks, 1)
    assert.equal(one.scoreCoord.summary.issueCount, 0)
    assert.deepEqual(one.scoreCoord.coverage.selection.matched, ['A'])
    assert.equal(one.scoreCoord.coverage.project.voices.length, 2)

    const inRange = await earsToolDefinition.execute({ tasks: ['score_coord'], project: 'prj_scshift', range: { startSec: 10.1, endSec: 11 } }, exec)
    assertHost(inRange)
    assert.equal(inRange.scoreCoord.issues.length, 1)
    assert.equal(inRange.scoreCoord.issues[0].startSec, 10.1)
    assert.equal(inRange.scoreCoord.issues[0].endSec, 11)
    assert.equal(inRange.scoreCoord.summary.durationSec, 0.9)
    const scoreTime = await earsToolDefinition.execute({ tasks: ['score_coord'], project: 'prj_scshift', range: { startSec: 0, endSec: 1 } }, exec)
    assertHost(scoreTime)
    assert.equal(scoreTime.scoreCoord.summary.issueCount, 0)
    assert.equal(scoreTime.scoreCoord.summary.inRangeEvents, 0)
    assert.ok(scoreTime.scoreCoord.coverage.gaps.some((gap) => gap.code === 'no-events-in-range'))
    assert.match(textOf(scoreTime), /分析缺口/)
    assert.equal(jobCalls, 0)
  })

  await step('project clips apply start, in/out trims and material duration; clipped notes carry explicit coverage', async () => {
    const built = await buildProjectScore({ workspaceRoot: workspace, projectId: 'prj_scclip' })
    assert.deepEqual(built.score.tracks.map((entry) => entry.name), ['主奏', '鼓组'])
    const lead = built.score.tracks[0]
    const drums = built.score.tracks[1]
    assert.equal(lead.drums, undefined)
    assert.equal(drums.drums, true)
    assert.deepEqual(lead.notes, [
      [10, 0.4, 61, 88],
      [10, 1, 59, 88],
      [11.5, 0.5, 64, 88],
      [11.9, 0.1, 67, 88],
    ])
    assert.deepEqual(drums.notes, [[11, 0.2, 36, 88], [11.95, 0.03, 38, 88]])
    assert.deepEqual(built.coverage.counts, {
      projectTracks: 2,
      audibleProjectTracks: 2,
      audibleClips: 2,
      mappedClips: 2,
      sourceVoices: 2,
      voicesInScore: 2,
      notesRead: 8,
      notesIncluded: 6,
      clippedNotes: 3,
      trimmedOutNotes: 2,
      invalidNotes: 0,
    })
    const leadCoverage = built.coverage.voices.find((voice) => voice.name === '主奏')
    assert.equal(leadCoverage.notesRead, 6)
    assert.equal(leadCoverage.notesIncluded, 4)
    assert.equal(leadCoverage.clippedNotes, 2)
    assert.equal(leadCoverage.trimmedOutNotes, 2)
    assert.equal(leadCoverage.invalidNotes, 0)
    assert.deepEqual(leadCoverage.projectTracks, ['主奏轨（改名）'])
    const drumCoverage = built.coverage.voices.find((voice) => voice.name === '鼓组')
    assert.equal(drumCoverage.drums, true)
    assert.equal(drumCoverage.clippedNotes, 1)
    const drumClip = built.coverage.clips.find((clip) => clip.clipId === 'itm_drum')
    assert.equal(drumClip.requestedOutSec, 3.5)
    assert.equal(drumClip.nativeOutSec, 2.98)
    assert.deepEqual(drumClip.voices, ['鼓组'])
    assert.ok(!built.score.tracks.some((entry) => entry.name.includes('未被选中')))
    const got = await earsToolDefinition.execute({ tasks: ['score_coord'], project: 'prj_scclip' }, exec)
    assertHost(got)
    assert.equal(got.scoreCoord.coverage.project.counts.notesIncluded, 6)
    assert.equal(got.scoreCoord.coverage.project.counts.clippedNotes, 3)
    assert.equal(got.scoreCoord.summary.rawEntries, 6)
    assert.equal(got.scoreCoord.summary.invalidEntries, 0)
    const text = textOf(got)
    assert.match(text, /写入 6，裁剪截短 3，落在片段窗口外 2/)
    assert.match(text, /「主奏」裁剪截短 2 个音符/)
    assert.match(text, /「鼓组」裁剪截短 1 个音符/)
    assert.match(text, /跨越裁剪边界的音符按交叠部分保留并截短/)
    assert.doesNotMatch(got.scoreCoord.coverage.project.voices.length ? built.coverage.voices.map((voice) => voice.name).join(',') : '', /未被选中/)
  })

  await step('project mute/solo apply and unmapped, missing or unreadable voices are reported not guessed', async () => {
    const built = await buildProjectScore({ workspaceRoot: workspace, projectId: 'prj_scmute' })
    assert.deepEqual(built.score.tracks.map((entry) => entry.name), ['甲', '乙'])
    assert.deepEqual(built.score.tracks[0].notes, [[2, 1, 60, 88]])
    assert.deepEqual(built.score.tracks[1].notes, [[4.1, 1, 61, 88]])
    assert.equal(built.coverage.counts.projectTracks, 4)
    assert.equal(built.coverage.counts.audibleProjectTracks, 2)
    assert.equal(built.coverage.counts.audibleClips, 6)
    assert.equal(built.coverage.counts.mappedClips, 2)
    assert.equal(built.coverage.counts.sourceVoices, 2)
    assert.equal(built.coverage.counts.voicesInScore, 2)
    assert.equal(built.coverage.counts.notesRead, 3)
    assert.equal(built.coverage.counts.notesIncluded, 2)
    assert.equal(built.coverage.counts.trimmedOutNotes, 1)
    assert.deepEqual(built.coverage.ignored.map((row) => `${row.reason}:${row.trackId}:${row.clipId ?? ''}`), [
      'track-not-soloed:trk_plain:',
      'track-muted:trk_muted_solo:',
      'clip-muted:trk_solo_a:itm_clip_muted',
      'material-has-no-score-snapshot:trk_solo_a:itm_no_snapshot',
      'material-voice-unmapped:trk_solo_a:itm_unmapped',
      'material-missing:trk_solo_a:itm_missing_material',
      'material-score-snapshot-unreadable:trk_solo_a:itm_bad_snapshot',
    ])
    assert.ok(!built.score.tracks.some((entry) => entry.name === '丙'))
    const got = await earsToolDefinition.execute({ tasks: ['score_coord'], project: 'prj_scmute' }, exec)
    assertHost(got)
    assert.equal(got.ok, true)
    assert.equal(got.scoreCoord.summary.tracks, 2)
    assert.equal(got.scoreCoord.coverage.project.ignored.length, 7)
    assert.deepEqual(got.scoreCoord.coverage.project.voices.map((voice) => voice.name), ['甲', '乙'])
    const text = textOf(got)
    assert.match(text, /未进入谱面核查 7 项/)
    assert.match(text, /轨道已静音/)
    assert.match(text, /其他轨道处于独奏状态/)
    assert.match(text, /片段已静音/)
    assert.match(text, /没有配乐谱面快照/)
    assert.match(text, /没有唯一对应项/)
    assert.doesNotMatch(text, /undefined|NaN|Infinity/)
  })

  await step('ordinary mix material expands the shared snapshot voices once', async () => {
    const built = await buildProjectScore({ workspaceRoot: workspace, projectId: 'prj_scmix' })
    assert.deepEqual(built.score.tracks.map((entry) => entry.name), ['A', 'B', 'C'])
    assert.deepEqual(built.score.tracks.map((entry) => entry.notes), [
      [[5, 1, 60, 88]],
      [[5.1, 1, 61, 88]],
      [[5, 1, 48, 88]],
    ])
    assert.equal(built.coverage.counts.sourceVoices, 3)
    assert.equal(built.coverage.counts.voicesInScore, 3)
    assert.equal(built.coverage.counts.notesIncluded, 3)
    const got = await earsToolDefinition.execute({ tasks: ['score_coord'], project: 'prj_scmix', scoreTracks: ['A', 'B'] }, exec)
    assertHost(got)
    assert.equal(got.scoreCoord.summary.tracks, 2)
    assert.equal(got.scoreCoord.summary.issueCount, 1)
    assert.equal(got.scoreCoord.issues[0].startSec, 5.1)
    assert.equal(got.scoreCoord.issues[0].endSec, 6)
    assert.equal(got.scoreCoord.coverage.project.counts.notesIncluded, 3)
  })

  await step('own-voicebank singing score is one voice on real material time with clip trims and mute applied', async () => {
    const built = await buildProjectScore({ workspaceRoot: workspace, projectId: 'prj_scsing' })
    assert.deepEqual(built.score.tracks.map((entry) => entry.name), ['单唱谱 mat_vox', '铺底'])
    const vocal = built.score.tracks[0]
    assert.deepEqual(vocal.notes.map(({ start, dur, midi }) => [start, dur, midi]), [[10, 0.9, 67], [11.3, 0.8, 69], [12, 0.1, 70]])
    assert.deepEqual(vocal.notes.map((note) => note.id), ['n2', 'n3', 'n4'])
    assert.equal(vocal.drums, undefined)
    assert.deepEqual(built.score.tracks[1].notes, [[10.1, 0.8, 68, 88]])
    assert.deepEqual(built.coverage.counts, {
      projectTracks: 3,
      audibleProjectTracks: 2,
      audibleClips: 2,
      mappedClips: 2,
      sourceVoices: 2,
      voicesInScore: 2,
      notesRead: 6,
      notesIncluded: 4,
      clippedNotes: 3,
      trimmedOutNotes: 2,
      invalidNotes: 0,
    })
    assert.deepEqual(built.coverage.ignored.map((row) => `${row.reason}:${row.trackId}`), ['track-muted:trk_vox_muted'])
    const voice = built.coverage.voices.find((row) => row.name === '单唱谱 mat_vox')
    assert.deepEqual(voice, {
      name: '单唱谱 mat_vox',
      drums: false,
      included: true,
      materialIds: ['mat_vox'],
      projectTracks: ['主唱轨（工程改名）'],
      clipIds: ['itm_vox'],
      notesRead: 5,
      notesIncluded: 3,
      clippedNotes: 3,
      trimmedOutNotes: 2,
      invalidNotes: 0,
    })
    const clip = built.coverage.clips.find((row) => row.clipId === 'itm_vox')
    assert.equal(clip.snapshot, 'sources/mat_vox.score.json')
    assert.equal(clip.nativeOutSec, 3.2)
    assert.deepEqual(clip.voices, ['单唱谱 mat_vox'])

    const got = await earsToolDefinition.execute({ tasks: ['score_coord'], project: 'prj_scsing' }, exec)
    assertHost(got)
    assert.equal(got.ok, true)
    assert.equal(got.scoreCoord.summary.rawEntries, 4)
    assert.equal(got.scoreCoord.summary.invalidEntries, 0)
    assert.equal(got.scoreCoord.summary.byKind['cross-track-semitone-overlap'], 1)
    const issue = got.scoreCoord.issues.find((row) => row.kind === 'cross-track-semitone-overlap')
    assert.deepEqual(issue.tracks, ['单唱谱 mat_vox', '铺底'])
    assert.equal(issue.startSec, 10.1)
    assert.equal(issue.endSec, 10.9)
    assert.equal(issue.evidence.overlapSec, 0.8)
    assert.equal(issue.notes.find((note) => note.track === '单唱谱 mat_vox').pitch, 'G4')
    assert.equal(issue.notes.find((note) => note.track === '铺底').pitch, 'G#4')
    const text = textOf(got)
    assert.match(text, /跨轨半音重叠｜单唱谱 mat_vox、铺底：音程 minor-second，重叠 0\.8 秒/)
    assert.match(text, /工程重建：检查 3 条轨道，其中发声 2 条/)
    assert.match(text, /写入 4，裁剪截短 3，落在片段窗口外 2/)
    assert.match(text, /「单唱谱 mat_vox」裁剪截短 3 个音符/)
    assert.match(text, /轨道已静音/)
    assert.doesNotMatch(text, /undefined|NaN|Infinity/)
    assert.equal(jobCalls, 0)
  })

  await step('missing or unowned singing scores stay explicit gaps and never become guessed voices', async () => {
    const built = await buildProjectScore({ workspaceRoot: workspace, projectId: 'prj_scsinggaps' })
    assert.deepEqual(built.score.tracks.map((entry) => entry.name), ['铺底'])
    assert.deepEqual(built.coverage.clips.map((row) => row.materialId), ['mat_gap_bed'])
    assert.equal(built.coverage.counts.mappedClips, 1)
    assert.equal(built.coverage.counts.sourceVoices, 1)
    assert.equal(built.coverage.counts.voicesInScore, 1)
    assert.equal(built.coverage.counts.notesRead, 1)
    assert.equal(built.coverage.counts.notesIncluded, 1)
    const rows = built.coverage.ignored.filter((row) => row.materialId !== 'mat_gap_bed')
    assert.deepEqual(rows.map((row) => row.materialId), rejectedSing.map(([key]) => `mat_${key}`))
    for (const [key, name] of rejectedSing) {
      const row = rows.find((entry) => entry.materialId === `mat_${key}`)
      assert.equal(row.trackId, `trk_gap_${key}`)
      assert.equal(row.clipId, `itm_gap_${key}`)
      assert.equal(row.trackName, name)
      assert.ok(row.detail.length > 0)
      if (key === 'miss' || key === 'legacy') assert.equal(row.reason, 'material-score-snapshot-unreadable')
      else assert.equal(row.reason, 'material-sing-score-not-own-voicebank')
    }
    assert.match(rows.find((row) => row.materialId === 'mat_miss').detail, /文件不存在|读不到/)
    assert.match(rows.find((row) => row.materialId === 'mat_legacy').detail, /缺少 tracks 数组/)
    assert.match(rows.find((row) => row.materialId === 'mat_ears').detail, /来源为 ears.*不是 anyaudio_sing 直唱/)
    assert.match(rows.find((row) => row.materialId === 'mat_estimated').detail, /非估算/)
    assert.match(rows.find((row) => row.materialId === 'mat_imported').detail, /not|imported|不是 anyaudio_sing/)
    assert.match(rows.find((row) => row.materialId === 'mat_owner').detail, /归属.*不一致/)
    assert.match(rows.find((row) => row.materialId === 'mat_relative').detail, /时间基准/)
    assert.match(rows.find((row) => row.materialId === 'mat_novoice').detail, /没有记录声库/)
    const got = await earsToolDefinition.execute({ tasks: ['score_coord'], project: 'prj_scsinggaps' }, exec)
    assertHost(got)
    assert.equal(got.scoreCoord.summary.tracks, 1)
    assert.equal(got.scoreCoord.coverage.project.ignored.length, rejectedSing.length)
    assert.equal(got.scoreCoord.coverage.project.voices.some((voice) => voice.name.includes('mat_vox')), false)
    const text = textOf(got)
    assert.match(text, /未进入谱面核查 8 项/)
    assert.match(text, /不是 anyaudio_sing 直唱/)
    assert.match(text, /未标明非估算/)
    assert.doesNotMatch(text, /undefined|NaN|Infinity/)
    assert.equal(jobCalls, 0)
  })

  await step('text formatter prioritizes sustained and repeated friction, keeps cap, totals and narrowing hint without mutating issues', () => {
    const kinds = [
      'onset-deviation', 'long-note-harmony-change', 'invalid-event', 'missing-track',
      'cross-track-semitone-overlap', 'repeated-short-tension', 'sustained-tension',
      'cross-track-semitone-overlap', 'onset-deviation', 'repeated-short-tension',
      'sustained-tension', 'long-note-harmony-change', 'repeated-short-tension',
      'cross-track-semitone-overlap', 'invalid-event',
    ]
    const evidenceByKind = {
      'onset-deviation': { pattern: 'isolated-onset-offset', direction: 'late', deviationMs: 42, onsetSec: 1.042, referenceSec: 1 },
      'long-note-harmony-change': { heldDurationSec: 3, crossedChangeCount: 1, changes: [{ timeSec: 2, addedPitchClasses: ['E'], removedPitchClasses: ['F'] }] },
      'invalid-event': { reason: 'invalid-start', entryIndex: 3, action: 'excluded from all note calculations' },
      'missing-track': { requestedTrack: '不存在', availableTracks: ['甲', '乙'] },
      'cross-track-semitone-overlap': { intervalName: 'minor-second', overlapSec: 0.6 },
      'sustained-tension': { intervalName: 'tritone', overlapSec: 0.7 },
      'repeated-short-tension': { occurrenceCount: 3, totalOverlapSec: 0.24, repeatKey: { pitchClasses: ['G', 'G#'] }, intervalNames: ['minor-second'] },
    }
    const many = kinds.map((kind, index) => ({
      kind,
      startSec: index,
      endSec: index + 0.5,
      tracks: ['甲', '乙'],
      notes: [],
      evidence: evidenceByKind[kind],
    }))
    const originalOrder = many.map(({ kind, startSec }) => `${kind}@${startSec}`)
    const byKind = {
      'cross-track-semitone-overlap': 3,
      'sustained-tension': 2,
      'repeated-short-tension': 3,
      'long-note-harmony-change': 2,
      'onset-deviation': 2,
      'invalid-event': 2,
      'missing-track': 1,
    }
    const text = scoreCoordLines({
      source: { kind: 'score', file: 'fixture.json', title: '文本夹具' },
      summary: { tracks: 2, rawEntries: 20, coveredEntries: 18, events: 22, inRangeEvents: 22, melodicEventsInRange: 22, drumEventsInRange: 0, invalidEntries: 2, issueCount: many.length, byKind },
      issues: many,
      coverage: { range: { startSec: 0, endSec: 20, explicitEnd: false }, gaps: [{ code: 'invalid-event', track: '甲', reason: 'invalid-start' }], project: { counts: { projectTracks: 2, audibleProjectTracks: 2, audibleClips: 2, mappedClips: 2, sourceVoices: 2, voicesInScore: 1, notesRead: 4, notesIncluded: 2, clippedNotes: 1, trimmedOutNotes: 1, invalidNotes: 1 }, voices: [{ name: '甲', included: true, clippedNotes: 1, invalidNotes: 0 }, { name: '乙', included: false, clippedNotes: 0, invalidNotes: 0 }], ignored: [{ trackName: '旁轨', clipId: 'itm_x', detail: '素材没有配乐谱面快照' }] } },
      limits: ['只核谱面', '工程限制'],
    }).join('\n')
    assert.deepEqual(many.map(({ kind, startSec }) => `${kind}@${startSec}`), originalOrder)
    const issueLines = text.split('\n').filter((line) => line.startsWith('- ') && line.includes('秒 ') && line.includes('｜'))
    assert.equal(issueLines.length, 12)
    assert.deepEqual(issueLines.map((line) => Number(line.match(/^- ([0-9.]+)/)[1])), [4, 6, 7, 10, 13, 5, 9, 12, 0, 1, 2, 3])
    assert.deepEqual(issueLines.map((line) => line.split('秒 ')[1].split('｜')[0]), [
      '跨轨半音重叠', '持续张力', '跨轨半音重叠', '持续张力', '跨轨半音重叠',
      '短促张力反复', '短促张力反复', '短促张力反复',
      '孤立起音偏离', '长音跨过和声变化', '无效音符', '未找到声部',
    ])
    assert.match(text, /跨轨半音重叠｜甲、乙：音程 minor-second，重叠 0\.6 秒/)
    assert.match(text, /持续张力｜甲、乙：音程 tritone，重叠 0\.7 秒/)
    assert.match(text, /短促张力反复｜甲、乙：同对声部与音级反复 3 次，合计重叠 0\.24 秒，音级 G \/ G#，minor-second/)
    assert.match(text, /孤立起音偏离｜甲、乙：相对其他轨共同起音偏晚 \+42 毫秒/)
    assert.match(text, /长音跨过和声变化/)
    assert.match(text, /无效音符/)
    assert.match(text, /未找到声部/)
    assert.match(text, /谱面线索共 15 条（跨轨半音重叠 3、持续张力 2、短促张力反复 3、长音跨过和声变化 2、孤立起音偏离 2、无效音符 2、未找到声部 1）；是可复核线索，不等于创作错误或实际听感。/)
    assert.match(text, /文本仅列前 12 条；其余 3 条见结构化结果 scoreCoord\.issues；可按声部用 scoreTracks、按时间用 range:\{startSec,endSec\} 缩小范围后复核。/)
    for (const omitted of ['- 8.000–8.500秒', '- 11.000–11.500秒', '- 14.000–14.500秒']) {
      assert.equal(issueLines.some((line) => line.startsWith(omitted)), false)
    }
    assert.match(text, /分析缺口 1 项/)
    assert.match(text, /工程重建/)
    assert.match(text, /「乙」在生效片段中没有写入音符，未送入分析/)
    assert.match(text, /未进入谱面核查 1 项/)
    assert.match(text, /范围与限制/)
    assert.doesNotMatch(text, /undefined|NaN|Infinity|\{"pattern"/)
  })

  await step('text summary maps octave pitch names from each note voice and never guesses missing pitch', () => {
    const lines = scoreCoordLines({
      source: { kind: 'scoreData', title: '摘要音名夹具' },
      summary: { issueCount: 4, byKind: { 'cross-track-semitone-overlap': 2, 'onset-deviation': 2 } },
      issues: [
        {
          kind: 'cross-track-semitone-overlap', startSec: 1, endSec: 2,
          tracks: ['甲声部', '乙声部'],
          evidence: { intervalName: 'minor-second', overlapSec: 1 },
          notes: [
            { track: '乙声部', trackIndex: 3, pitch: 'E4', midi: 64 },
            { track: '甲声部', trackIndex: 1, pitch: 'C4', midi: 60 },
            { track: '乙声部', trackIndex: 3, pitch: 'G#4', midi: 68 },
            { track: '乙声部', trackIndex: 3, pitch: 'E4', midi: 64 },
          ],
        },
        {
          kind: 'onset-deviation', startSec: 3, endSec: 3.1,
          tracks: ['丙声部', '鼓组', '无音高声部', '未标八度'],
          evidence: { pattern: 'isolated-onset-offset', direction: 'late', deviationMs: 42, onsetSec: 3.042, referenceSec: 3 },
          notes: [
            { track: '丙声部', trackIndex: 5, midi: 67 },
            { track: '鼓组', trackIndex: 9, pitch: 'C2', midi: 36, percussion: true, piece: 'kick' },
            { track: '未标八度', pitch: 'G' },
            { track: '丙声部', trackIndex: 5, pitch: 'D5', midi: 74 },
            { track: '无音高声部', midi: 61 },
          ],
        },
        {
          kind: 'onset-deviation', startSec: 4, endSec: 4.1,
          tracks: ['鼓组', '无音高声部', '未标八度'],
          evidence: { pattern: 'isolated-onset-offset', direction: 'early', deviationMs: -42, onsetSec: 4, referenceSec: 4.042 },
          notes: [
            { track: '鼓组', trackIndex: 9, pitch: 'C2', midi: 36, percussion: true, piece: 'snare' },
            { track: '无音高声部', trackIndex: 10, midi: 61 },
            { track: '未标八度', pitch: 'G' },
            { midi: 60, pitch: 'C4' },
          ],
        },
        {
          kind: 'sustained-tension', startSec: 5, endSec: 6,
          tracks: ['同名', '同名'],
          evidence: { intervalName: 'tritone', overlapSec: 1 },
          notes: [
            { track: '同名', trackIndex: 0, pitch: 'C4', midi: 60 },
            { track: '同名', trackIndex: 1, pitch: 'B3', midi: 59 },
          ],
        },
      ],
      coverage: {},
      limits: ['只核谱面'],
    }).join('\n')
    const issueLines = lines.split('\n').filter((line) => line.startsWith('- ') && line.includes('｜'))
    assert.equal(issueLines.length, 4)
    assert.match(issueLines[0], /｜甲声部、乙声部：音程 minor-second，重叠 1 秒；各声部音名：乙声部 E4、G#4；甲声部 C4$/)
    assert.doesNotMatch(issueLines[0], /甲声部 E4|乙声部 C4|乙声部 E4、G#4、E4/)
    assert.equal(issueLines[1].split('；各声部音名：')[1], '丙声部 D5')
    assert.doesNotMatch(issueLines[1], /各声部音名：.*(?:G4|C2|C#4|未标八度|无音高声部)/)
    assert.equal(issueLines[2].includes('各声部音名'), false, 'an issue with no real pitches must not invent names')
    assert.doesNotMatch(issueLines[2], /C2|C#4|C4|G4|未标八度 G/)
    assert.equal(issueLines[3].split('；各声部音名：')[1], '同名 C4；同名 B3')
    assert.doesNotMatch(lines, /undefined|NaN|Infinity/)
  })

  await step('MCP hosts expose scoreData and run score_coord without readiness, reminders or bridge writes', async () => {
    const { engineTools: codexEngineTools } = await import('../codex/mcp/engine-tools.mjs')
    const { engineTools: workbuddyEngineTools } = await import('../workbuddy/mcp/engine-tools.mjs')
    for (const [label, buildTools] of [['codex', codexEngineTools], ['workbuddy', workbuddyEngineTools]]) {
      const ears = buildTools().find((tool) => tool.name === 'anyaudio_ears')
      assert.ok(ears, `${label} must expose anyaudio_ears`)
      assert.match(ears.description, /唯一例外是 anyaudio_ears 单独调用 tasks:\["score_coord"\].*不要为它调用 anyaudio_settings/)
      const schema = ears.inputSchema
      assert.ok(schema.required.includes('workspaceRoot'))
      assert.ok(schema.properties.tasks.items.enum.includes('score_coord'))
      assert.equal(schema.properties.scoreData.type, 'object')
      const got = await ears.run({ workspaceRoot: workspace, tasks: ['score_coord'], scoreData: originalScore })
      assertHost(got)
      assert.equal(got.ok, true, `${label} returned ${JSON.stringify(got).slice(0, 300)}`)
      assert.deepEqual(got.tasks, ['score_coord'])
      assert.equal(got.scoreCoord.source.kind, 'scoreData')
      assert.equal(got.scoreCoord.issues.length, 1)
      assert.equal(got.reminders, undefined, `${label} must not add reminder state to a pure-score call`)
      assert.equal(existsSync(join(hostHome, 'status.json')), false, `${label} must not probe or write host status for score_coord`)
      const projectResult = await ears.run({ workspaceRoot: workspace, tasks: ['score_coord'], project: 'prj_scshift', scoreTracks: ['B'] })
      assertHost(projectResult)
      assert.equal(projectResult.ok, true)
      assert.equal(projectResult.scoreCoord.source.kind, 'project')
      assert.equal(projectResult.scoreCoord.summary.tracks, 1)
      await assert.rejects(
        () => ears.run({ workspaceRoot: workspace, tasks: ['score_coord', 'checkup'], scoreData: originalScore }),
        /只能写成 tasks:\["score_coord"\]/,
      )
      assert.equal(existsSync(join(hostHome, 'status.json')), false, `${label} mixed-task guard must stay environment-free`)
    }
    assert.equal(existsSync(join(hostHome, '.anyaudio')), false, 'score_coord writes under workspace only')
    assert.equal(jobCalls, 0)
  })

  await step('real saved project prj_ub4rqahc is read-only, deduplicated across stems and fully counted', async () => {
    const realWorkspace = 'D:/Animation and Sound'
    const realDir = join(realWorkspace, '.anyaudio', 'projects', 'prj_ub4rqahc')
    if (!existsSync(join(realDir, 'project.json'))) {
      console.log('     (gated: real project folder is not present on this machine)')
      return
    }
    const beforeTree = await footprint(realDir)
    const projectFile = join(realDir, 'project.json')
    const indexFile = join(realDir, 'materials', 'index.json')
    const sources = (await readdir(join(realDir, 'sources'))).filter((name) => name.endsWith('.score.json')).sort()
    const before = {
      project: await fileSnapshot(projectFile),
      index: await fileSnapshot(indexFile),
      sources: Object.fromEntries(await Promise.all(sources.map(async (name) => [name, await fileSnapshot(join(realDir, 'sources', name))]))),
    }
    const started = Date.now()
    const got = await earsToolDefinition.execute({ tasks: ['score_coord'], project: 'prj_ub4rqahc' }, { agent: { workspaceRoot: realWorkspace } })
    const elapsed = Date.now() - started
    assertHost(got)
    assert.equal(got.ok, true)
    assert.deepEqual(got.tasks, ['score_coord'])
    assert.equal(got.scoreCoord.source.projectId, 'prj_ub4rqahc')
    assert.equal(got.scoreCoord.source.name, '日落海岸线')
    assert.equal(got.scoreCoord.coverage.project.counts.projectTracks, 12)
    assert.equal(got.scoreCoord.coverage.project.counts.audibleClips, 12)
    assert.equal(got.scoreCoord.coverage.project.counts.mappedClips, 12)
    assert.equal(got.scoreCoord.coverage.project.counts.sourceVoices, 12)
    assert.equal(got.scoreCoord.coverage.project.counts.voicesInScore, 12)
    assert.equal(got.scoreCoord.coverage.project.counts.notesRead, 2171)
    assert.equal(got.scoreCoord.coverage.project.counts.notesIncluded, 2171)
    assert.equal(got.scoreCoord.coverage.project.counts.clippedNotes, 0)
    assert.equal(got.scoreCoord.summary.tracks, 12)
    assert.equal(got.scoreCoord.summary.rawEntries, 2171)
    assert.equal(got.scoreCoord.summary.coveredEntries, 2171)
    assert.equal(got.scoreCoord.summary.invalidEntries, 0)
    const voiceNames = got.scoreCoord.coverage.project.voices.map((voice) => voice.name)
    assert.equal(new Set(voiceNames).size, 12)
    assert.equal(got.scoreCoord.coverage.project.voices.filter((voice) => voice.drums).length, 3)
    assert.equal(got.scoreCoord.limits.length, 11)
    assert.ok(got.scoreCoord.limits.some((line) => line.includes('自有声库直唱原始谱')))
    assert.match(textOf(got), /谱面协调核查/)

    const rangeResult = await earsToolDefinition.execute({
      tasks: ['score_coord'], project: 'prj_ub4rqahc', range: { startSec: 117.9, endSec: 120.3 },
    }, { agent: { workspaceRoot: realWorkspace } })
    assertHost(rangeResult)
    const ranged = rangeResult.scoreCoord
    assert.deepEqual(rangeResult.tasks, ['score_coord'])
    assert.equal(ranged.source.projectId, 'prj_ub4rqahc')
    assert.deepEqual(ranged.coverage.range, { startSec: 117.9, endSec: 120.3, explicitEnd: true })
    assert.equal(ranged.summary.tracks, 12)
    assert.equal(ranged.summary.durationSec, 2.4)
    assert.equal(ranged.summary.inRangeEvents, 21)
    assert.equal(ranged.summary.melodicEventsInRange, 21)
    assert.equal(ranged.summary.drumEventsInRange, 0)
    assert.equal(ranged.summary.invalidEntries, 0)
    assert.equal(ranged.summary.issueCount, 2)
    assert.equal(ranged.issues.length, 2)
    const pitchedByVoice = (issue) => Object.fromEntries(issue.notes.filter((note) => !note.percussion).map((note) => [note.track, note.pitch]))
    assert.equal(ranged.issues[0].kind, 'cross-track-semitone-overlap')
    assert.equal(ranged.issues[0].startSec, 118)
    assert.equal(ranged.issues[0].endSec, 120.2)
    assert.deepEqual(pitchedByVoice(ranged.issues[0]), { '弦乐 · 晚霞铺底': 'G4', '电钢 · 和弦': 'F#4' })
    assert.equal(ranged.issues[1].kind, 'cross-track-semitone-overlap')
    assert.equal(ranged.issues[1].startSec, 118.054)
    assert.equal(ranged.issues[1].endSec, 119.854)
    assert.deepEqual(pitchedByVoice(ranged.issues[1]), { '弦乐 · 晚霞铺底': 'G4', '清音吉他 · 分解与切分': 'F#4' })
    const rangedText = textOf(rangeResult)
    const rangedLines = rangedText.split('\n')
    assert.match(rangedText, /核对区间：117\.9–120\.3 秒（已指定 range），共 12 个声部。/)
    const firstRangedLine = rangedLines.find((line) => line.includes('118.000–120.200秒'))
    const secondRangedLine = rangedLines.find((line) => line.includes('118.054–119.854秒'))
    assert.ok(firstRangedLine?.endsWith('；各声部音名：弦乐 · 晚霞铺底 G4；电钢 · 和弦 F#4'))
    assert.ok(secondRangedLine?.endsWith('；各声部音名：弦乐 · 晚霞铺底 G4；清音吉他 · 分解与切分 F#4'))
    assert.doesNotMatch(firstRangedLine ?? '', /电钢 · 和弦 G4|弦乐 · 晚霞铺底 F#4/)
    assert.doesNotMatch(secondRangedLine ?? '', /清音吉他 · 分解与切分 G4|弦乐 · 晚霞铺底 F#4/)
    assert.doesNotMatch(rangedText, /undefined|NaN|Infinity/)

    const afterTree = await footprint(realDir)
    const after = {
      project: await fileSnapshot(projectFile),
      index: await fileSnapshot(indexFile),
      sources: Object.fromEntries(await Promise.all(sources.map(async (name) => [name, await fileSnapshot(join(realDir, 'sources', name))]))),
    }
    assert.deepEqual(afterTree, beforeTree)
    assert.deepEqual(after, before)
    assert.equal(jobCalls, 0)
    console.log(`     ${got.scoreCoord.summary.tracks} voices, ${got.scoreCoord.summary.rawEntries} source entries -> ${got.scoreCoord.summary.events} events; ${got.scoreCoord.summary.issueCount} score clues (${JSON.stringify(got.scoreCoord.summary.byKind)}); ${elapsed} ms; source files unchanged`)
    console.log(`     117.9–120.3 s: ${ranged.summary.inRangeEvents} in-range events, ${ranged.issues.length} clues -> ${firstRangedLine?.split('各声部音名：')[1]}; ${secondRangedLine?.split('各声部音名：')[1]}`)
  })

  await step('real project prj_nz32c4b7 summary makes all three sustained vocal clashes visible without changing structured results', async () => {
    const realWorkspace = 'D:/Animation and Sound'
    const realDir = join(realWorkspace, '.anyaudio', 'projects', 'prj_nz32c4b7')
    if (!existsSync(join(realDir, 'project.json'))) {
      console.log('     (gated: real project folder is not present on this machine)')
      return
    }
    const beforeTree = await footprint(realDir)
    const got = await earsToolDefinition.execute({ tasks: ['score_coord'], project: 'prj_nz32c4b7' }, { agent: { workspaceRoot: realWorkspace } })
    const expected = analyzeScoreCoord((await buildProjectScore({ workspaceRoot: realWorkspace, projectId: 'prj_nz32c4b7' })).score)
    const afterTree = await footprint(realDir)
    assertHost(got)
    assert.deepEqual(afterTree, beforeTree)
    assert.equal(got.ok, true)
    assert.deepEqual(got.tasks, ['score_coord'])
    const sc = got.scoreCoord
    assert.equal(sc.source.projectId, 'prj_nz32c4b7')
    assert.equal(sc.summary.tracks, 10)
    assert.equal(sc.summary.rawEntries, 1975)
    assert.equal(sc.summary.issueCount, 50)
    assert.equal(sc.summary.truncated, false)
    assert.equal(sc.issues.length, 50)
    assert.deepEqual(sc.summary, expected.summary)
    assert.deepEqual(sc.issues, expected.issues)

    const text = textOf(got)
    const issueLines = text.split('\n').filter((line) => /^- \d+\.\d+–\d+\.\d+秒 .+｜/.test(line))
    assert.equal(issueLines.length, 12)
    const targetLines = [
      '- 29.438–29.980秒 跨轨半音重叠｜铺底 · 霓虹云海、单唱谱 mat_e45o9970：音程 minor-second，重叠 0.543 秒；各声部音名：铺底 · 霓虹云海 G#4；单唱谱 mat_e45o9970 G4',
      '- 56.438–56.980秒 跨轨半音重叠｜铺底 · 霓虹云海、单唱谱 mat_e45o9970：音程 minor-second，重叠 0.542 秒；各声部音名：铺底 · 霓虹云海 G#4；单唱谱 mat_e45o9970 G4',
      '- 95.438–95.980秒 跨轨半音重叠｜铺底 · 霓虹云海、单唱谱 mat_e45o9970：音程 minor-second，重叠 0.543 秒；各声部音名：铺底 · 霓虹云海 G#4；单唱谱 mat_e45o9970 G4',
    ]
    assert.deepEqual(issueLines.slice(0, 3), targetLines)
    assert.ok(issueLines.slice(3, 9).every((line) => line.includes('短促张力反复')))
    assert.equal(issueLines.filter((line) => line.includes('跨轨半音重叠')).length, 3)
    assert.equal(issueLines.filter((line) => line.includes('短促张力反复')).length, 6)
    assert.match(text, /谱面线索共 50 条（跨轨半音重叠 3、短促张力反复 6、长音跨过和声变化 13、孤立起音偏离 28）；是可复核线索，不等于创作错误或实际听感。/)
    assert.match(text, /文本仅列前 12 条；其余 38 条见结构化结果 scoreCoord\.issues；可按声部用 scoreTracks、按时间用 range:\{startSec,endSec\} 缩小范围后复核。/)
    assert.doesNotMatch(text, /undefined|NaN|Infinity/)
    assert.equal(jobCalls, 0)
    console.log(`     prj_nz32c4b7 summary lines 1–3: ${targetLines.map((line) => line.split('｜')[0].slice(2)).join(' | ')}`)
  })
} finally {
  setEarsJobRunner(null)
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(scratch, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
