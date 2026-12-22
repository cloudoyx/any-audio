// Final-delivery guidance for music analysis, score performance and part coordination.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
let failed = 0
let passed = 0
async function check(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`) }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error?.stack ?? error}`) }
}

const ears = await import('../src/tools/ears.js')
const music = await import('../src/tools/music.js')
const { createProject } = await import('../src/project/store.js')
const { projectToolDefinition } = await import('../src/tools/project.js')
const { compileScore } = await import('../src/audio/score.js')

await check('the skill and both host packages carry the same post-render ear checks', async () => {
  const guide = await readFile(join(root, 'src', 'skills', 'anyaudio.md'), 'utf8')
  const index = await readFile(join(root, 'src', 'index.js'), 'utf8')
  const toolTexts = [ears.earsToolDefinition, music.musicToolDefinition].map((d) =>
    [d.description, ...Object.values(d.parameters.properties).map((p) => p.description ?? '')].join('\n'))
  for (const text of [guide, index, toolTexts[0], toolTexts[1]]) {
    assert.match(text, /tempo and harmony|速度与和声/)
    assert.match(text, /perform/)
    assert.match(text, /coord/)
    assert.match(text, /checkup[^.]{0,130}(does not replace|never replaces|不能替代|不替代)/i)
    assert.match(text, /if a model is missing|模型缺失|某个模型缺失|missing one is named/i)
  }
  assert.match(toolTexts[1], /earCalls with ready-to-use perform\/coord arguments/)
  assert.match(music.musicToolDefinition.output.schema.properties.earCalls.description, /An empty coord array means no part-to-part coordination check/)
  assert.match(music.musicToolDefinition.description, /when no coord call is returned, say there are no separate stems to compare/)
  assert.match(toolTexts[0], /fixed-window/)
  assert.match(guide, /原创与重编曲的导出前流程/)
  assert.match(guide, /它不能替代这些检查，也不能作为原创或重编曲导出前的唯一检查/)
  assert.match(guide, /固定时间窗/)
  assert.match(guide, /修正后重跑受影响的项目/)
  assert.match(guide, /原创曲、配乐、游戏循环 \|.*再按实际音频核查/)
  for (const host of ['codex', 'workbuddy']) {
    const template = await readFile(join(root, host, 'plugin', 'skills', 'anyaudio', 'SKILL.md'), 'utf8')
    assert.match(template, /音乐分析 `music`、谱面演奏核查 `perform`、声部协调 `coord`/)
    assert.match(template, /普通原创或重编曲在交付最终成品前/)
    assert.match(template, /只有存在两条以上真实分轨时才用 `coord`/)
    assert.match(template, /`checkup` 只量电平，不能替代这些检查/)
    const packer = await readFile(join(root, host, 'scripts', 'build-package.mjs'), 'utf8')
    assert.match(packer, /hostGuide\.trimEnd\(\) \+ '\\n\\n' \+ productionGuide/)
    assert.match(packer, /skill sync failed: packed guide differs from src\/skills\/anyaudio\.md/)
    assert.match(packer, /host skill setup is missing the pre-delivery ear checks/)
  }
})

await check('ears copy tells the model when music is degraded instead of inventing a meter', async () => {
  const p = ears.earsToolDefinition.parameters.properties
  const out = ears.earsToolDefinition.output.schema.properties
  assert.match(ears.earsToolDefinition.description, /when absent, music still returns the key and fixed-window chord\/bass candidates/)
  assert.match(ears.earsToolDefinition.description, /harmonyDegraded true, no BPM\/beats\/meter\/bars/)
  assert.match(p.tasks.description, /music only degrades to fixed-window harmony/)
  assert.match(p.score.description, /earScore from anyaudio_music/)
  assert.match(out.music.description, /analysisUnit is "fixed-window".*bpm, beats, bars and meter fields are null/)
  assert.match(out.musicQuery.description, /In degraded fixed-window music, harmonyDegraded is true and bar\/meter are null/)
  assert.match(p.range.description, /read from the music\.json this task already wrote/)
  assert.match(ears.earsToolDefinition.description, /without analysing again/)
})

await check('a real non-stem render says when no coord call exists instead of faking separate parts', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'anyaudio-delivery-'))
  const oldConfig = process.env.ANYAUDIO_CONFIG
  const oldState = process.env.ANYAUDIO_STATE
  process.env.ANYAUDIO_CONFIG = join(workspace, 'config.json')
  process.env.ANYAUDIO_STATE = join(workspace, 'state.json')
  try {
    const project = await createProject(workspace, { name: 'delivery probe' })
    const rendered = await music.musicToolDefinition.execute({
      projectId: project.id,
      score: {
        title: 'single mix probe',
        tracks: [
          { name: 'lead', source: 'generaluser', instrument: 'piano', notes: [[0, 0.3, 'C4', 90], [0.5, 0.3, 'G4', 90]] },
          { name: 'pad', source: 'generaluser', instrument: 'strings', notes: [[0, 1, 'C3', 64]] },
        ],
      },
      durationSec: 1.2,
      tailSec: 0,
      stems: false,
    }, { agent: { workspaceRoot: workspace } })
    assert.equal(rendered.earFiles.length, 1)
    assert.equal(rendered.earFiles[0].kind, 'mix')
    assert.equal(rendered.stemFiles.length, 1, 'the mix placement is recorded, but it is not a set of stems')
    assert.equal(rendered.earCalls.coord.length, 0)
    assert.equal(rendered.earCalls.perform.length, 1)
    assert.equal(rendered.earCalls.perform[0].args.scoreTracks, undefined)
    assert.deepEqual(rendered.earCalls.perform[0].args.tasks, ['perform'])
    const text = music.musicToolDefinition.output.render({}, rendered).map((block) => block.text).join('\n')
    assert.match(text, /no call was prepared/)
    assert.match(text, /single mix cannot be checked as separate parts/)
    assert.match(text, /not yet the final deliverable/i)
    assert.doesNotMatch(text, /coord call ready/)
    assert.doesNotMatch(text, /then render the project for the finished file/i)
  } finally {
    if (oldConfig === undefined) delete process.env.ANYAUDIO_CONFIG; else process.env.ANYAUDIO_CONFIG = oldConfig
    if (oldState === undefined) delete process.env.ANYAUDIO_STATE; else process.env.ANYAUDIO_STATE = oldState
    await rm(workspace, { recursive: true, force: true })
  }
})

await check('project export and narration prompts keep the final-delivery checks and checkup limit', async () => {
  const projectSource = await readFile(join(root, 'src', 'tools', 'project.js'), 'utf8')
  const ttsSource = await readFile(join(root, 'src', 'tools', 'tts.js'), 'utf8')
  assert.doesNotMatch(projectSource, /no further step is needed/)
  assert.match(projectSource, /an export is not the end of the check/)
  assert.match(projectSource, /checkup alone does not replace these checks/)
  assert.match(ttsSource, /Before delivering finished original music or a rearrangement/)
  assert.match(ttsSource, /resolve doubts and re-check after changes/)
  assert.match(ttsSource, /checkup measures levels only and does not replace these checks/)
  assert.ok(existsSync(join(root, 'src', 'audio', 'ears-music.js')))
  assert.ok(projectToolDefinition.description.length > 0)
})

await check('timed arrangement guidance names real shorthand and preserves intent without fabricating score directives', async () => {
  const guide = await readFile(join(root, 'src', 'skills', 'anyaudio.md'), 'utf8')
  const music = await readFile(join(root, 'src', 'tools', 'music.js'), 'utf8')
  const project = await readFile(join(root, 'src', 'tools', 'project.js'), 'utf8')
  for (const host of ['codex', 'workbuddy']) {
    const skill = await readFile(join(root, host, 'plugin', 'skills', 'anyaudio', 'SKILL.md'), 'utf8')
    assert.match(skill, /限时编配可用简洁的分解或和弦/)
    assert.match(skill, /别把表情曲线当省事件的手段/)
    assert.match(skill, /保留约定的时长、速度、结尾与检查/)
    assert.doesNotMatch(skill, /\bperfom\b/)
    assert.match(skill, /`perform`/)
  }
  assert.match(guide, /长音只写一次/)
  assert.match(guide, /50 毫秒展开/)
  assert.match(guide, /不把每个音填成重复事件/)
  assert.match(guide, /只能.*|不能.*复制/)
  assert.match(guide, /不支持和弦名、自动分解（琶音）或重复指令/)
  assert.match(guide, /不静音凑长、不截短作品，也不省略交付前的音乐分析、演奏核查与声部协调/)
  assert.match(guide, /先核实再判断/)
  assert.match(music, /There are no chord-name, automatic arpeggio or repeat directives/)
  assert.match(music, /one control change per 50 ms/)
  assert.match(music, /not hundreds of repeated notes/)
  assert.match(music, /Follow the requested duration, tempo and start\/ending/)
  assert.match(project, /clip edits can move, trim, or adjust gain\/pan\/fades|move, trim, gain, pan or fades without re-rendering/)
  assert.match(project, /do not replace checks or sounding audio with silence, placeholders or a shortened piece/)
})

await check('re-arrangement guidance aligns reference and new audio, guards confidence and gives the melody room', async () => {
  const guide = await readFile(join(root, 'src', 'skills', 'anyaudio.md'), 'utf8')
  const start = guide.indexOf('### 重编曲：让参考和新版在同一音乐位置对照')
  assert.ok(start >= 0, 'the shared guide needs a dedicated reference-versus-new section')
  const section = guide.slice(start, guide.indexOf('### 选音源和安排声部', start))

  assert.match(section, /以参考的乐句、歌词落字或旋律位置为锚点/)
  assert.match(section, /别把相同的文件秒数直接当作同一句，也不要求两版总时长相同/)
  assert.match(section, /两版分别运行 `anyaudio_ears` 的 `music`/)
  assert.match(section, /参考优先读原伴奏素材或分离伴奏，新版读本次实际渲染的伴奏、分轨或已核清来源的成品/)
  assert.match(section, /每一版用 `range` 追问时沿用各自的 `outDir`/)
  assert.match(section, /不要用 `coord` 对比参考和新版，它只查同时发声的声部/)

  assert.match(section, /低音、和弦及换和弦时刻/)
  assert.match(section, /和弦名相同不代表低音相同，低音相同也不代表完整和弦相同/)
  assert.match(section, /同一和弦内部发生的移动、经过与落点/)
  assert.match(section, /别只扫每小节第一个和弦或全曲调性/)
  assert.match(section, /说明哪些是选择、哪些是漏掉的低音走向/)

  assert.match(section, /各自局部的实际拍点、小节首拍和乐句重音/)
  assert.match(section, /全曲速度或 BPM 相近、头尾能对上，不能推出中段合拍/)
  assert.match(section, /参考拍号不确定或速度有歧义时，把它当候选，不当拍网真值/)
  assert.match(section, /`coord` 低置信窗口不是错位证据/)
  assert.match(section, /有意变速时按新拍子核对，不为对上参考而把演奏拉回原速/)

  assert.match(section, /对应段落的能量走向，而不只比总响度/)
  assert.match(section, /段落线索只按频段能量与电平变化提示，不指认具体乐器，摘要只列前几段，全曲请读返回的完整明细/)
  assert.match(section, /`checkup` 可补充电平核对，但按等长窗口测量，不识别乐句，也不是音乐结构分析/)
  assert.match(section, /两处本应有对比的段落.*几乎一样，先当作编配疑点/s)
  assert.match(section, /改变进出场、声部密度、音区、力度或节奏层次，别只把整段调响/)

  assert.match(section, /低把握拍、候选接近或拍号、速度有歧义处/)
  assert.match(section, /不把带延伸音、转位或复杂命名的候选整组照搬成密集和弦/)
  assert.match(section, /不把固定时间窗的候选当成逐拍和声/)
  assert.match(section, /缺少节拍模型或拍号未确认时，只报告实际测到的内容/)

  assert.match(section, /长时间同音区、同起音、连续补满/)
  assert.match(section, /旋律长音或句首不断重触发/)
  assert.match(section, /`coord` 用真实分轨检查同时发声的错位与持续冲突，把主旋律放在第一位/)
  assert.match(section, /`perform` 核实际演奏/)
  assert.match(section, /零告警也不等于旋律清楚/)
  assert.match(section, /减少同时发声的音数和重复起音、用延音或更疏的律动承托/)
  assert.match(section, /把铺底移出旋律所在的音区/)
  assert.match(section, /不以盖过旋律或大幅改旋律来掩盖编配密集/)
  assert.match(section, /保留用户要保留的旋律、歌词和结构/)

  assert.match(section, /任何异常.*先回查实际分轨、对应区间与谱面/s)
  assert.match(section, /区分有意改编、执行错误、分析误认与证据不足/)
  assert.match(section, /重新取实际渲染的音频，重跑受影响的 `music`、`perform`、`coord`/)
  assert.match(section, /对照旧问题清单、参考对应段和改动前结果确认是否改善/)
  assert.match(section, /不把只改了谱或只改了报告算作声音已修好/)
  assert.match(section, /仍无法确认的保留为待确认/)
  assert.match(section, /不把自查责任交给用户/)

  assert.ok(guide.includes('重编曲还须在修改前后完成第 4 章的参考与新版对照'))
  assert.match(guide, /重编曲按第 4 章对照参考与新版的低音变化、换和弦、局部强拍和段落能量/)

  const hostTails = []
  for (const host of ['codex', 'workbuddy']) {
    const template = await readFile(join(root, host, 'plugin', 'skills', 'anyaudio', 'SKILL.md'), 'utf8')
    const tailStart = template.indexOf('重编曲还要把参考伴奏和新版实际音频')
    assert.ok(tailStart >= 0, `${host} template must carry the re-arrangement workflow`)
    const tail = template.slice(tailStart).split(/\r?\n/, 1)[0]
    hostTails.push(tail)
    assert.match(tail, /按对应乐句或小节分别跑 `music`/)
    assert.match(tail, /对照低音移动、换和弦、局部强拍与段落能量/)
    assert.match(tail, /不用 `coord` 互比/)
    assert.match(tail, /低置信不照搬复杂和弦，也不因全曲速度相近就断言合拍/)
    assert.match(tail, /给旋律空间，伴奏过密先减层、留空、延音或让出旋律音区/)
    assert.match(tail, /异常回查证据、按需修正并重跑受影响检查/)
  }
  assert.equal(hostTails[0], hostTails[1], 'both host summaries must say the same thing')
  for (const text of [guide, ...hostTails]) {
    assert.doesNotMatch(text, /青花瓷|prj_yuvbgebz|46\.6|64\.4/, 'recipe must be generic, not tied to one song, project or timestamp')
  }

  const tasks = ears.earsToolDefinition.parameters.properties.tasks.items.enum
  for (const task of ['music', 'perform', 'coord']) assert.ok(tasks.includes(task), `documented entry ${task} is missing`)
  const earsText = [ears.earsToolDefinition.description, ...Object.values(ears.earsToolDefinition.parameters.properties).map((p) => p.description ?? '')].join('\n')
  assert.match(earsText, /correct a misattributed analysis or report before re-checking/)
  assert.match(ears.earsToolDefinition.output.schema.properties.music.description, /chord candidates.*which signal was read/)
  assert.match(ears.earsToolDefinition.output.schema.properties.coord.description, /median lag and drift.*held harmonic clashes/s)
})

await check('the documented shorthand actually expands, and undocumented shorthand is ignored', async () => {
  const chord = [[0, 1.8, ['E3', 'B3', 'E4', 'G#4'], 72]]
  const direct = compileScore({ tracks: [{ name: 'guitar', instrument: 'steel-guitar', notes: chord }] })
  assert.deepEqual(direct.tracks[0].notes.map((n) => [n.start, n.duration, n.velocity]), Array(4).fill([0, 1.8, 72]))
  const strummed = compileScore({ tracks: [{ name: 'guitar', instrument: 'steel-guitar', notes: [[0, 1.8, ['E3', 'B3', 'E4', 'G#4'], 72, 'strum-down']] }] })
  assert.equal(strummed.tracks[0].notes.length, 4)
  assert.ok(Math.abs(strummed.tracks[0].notes[1].start - 0.018) < 1e-9)
  const held = compileScore({ tracks: [{ name: 'guitar', instrument: 'steel-guitar', notes: [[0, 31, ['E3', 'B3', 'E4', 'G#4'], 72]] }] })
  assert.equal(held.tracks[0].events.filter((e) => e.type === 'on').length, 4, 'a held chord creates four attacks, not one per beat')
  assert.equal(held.durationSec, 31)
  const unsupported = compileScore({ tracks: [{ name: 'guitar', instrument: 'steel-guitar', notes: chord, chords: ['Em'], repeat: 80, arpeggio: 'up' }] })
  assert.deepEqual(unsupported.tracks[0].notes, direct.tracks[0].notes, 'unsupported shorthand must not pretend to add events')
  assert.equal(unsupported.durationSec, 1.8)
  assert.equal(direct.warnings.length, 0)
})

await check('expression marks expand CC11 on the compiler, so long held notes are not automatically free of events', async () => {
  const brief = compileScore({ tracks: [{ name: 'guitar', instrument: 'steel-guitar', notes: [{ t: 0, d: 2.5, p: ['E3', 'B3', 'E4', 'G#4'], v: 72, expr: 60 }] }] })
  const long = compileScore({ tracks: [{ name: 'guitar', instrument: 'steel-guitar', notes: [{ t: 0, d: 30.5, p: ['E3', 'B3', 'E4', 'G#4'], v: 72, expr: 60 }] }] })
  const controllerEvents = (compiled) => compiled.tracks[0].events.filter((e) => e.controller === 11).length
  assert.ok(controllerEvents(long) > controllerEvents(brief), 'a longer marking curve becomes more controller events')
  assert.ok(controllerEvents(long) > 100, 'the distinction matters for time-boxed arrangements; it does not imply a performance budget')
})

await check('the skill spelling guard covers the actual package text, not a legacy typo', async () => {
  const files = [
    join(root, 'src', 'skills', 'anyaudio.md'),
    ...['codex', 'workbuddy'].map((host) => join(root, host, 'plugin', 'skills', 'anyaudio', 'SKILL.md')),
  ]
  for (const file of files) {
    const text = await readFile(file, 'utf8')
    assert.doesNotMatch(text, /\bperfom\b/i, `${file} must keep the correct performance spelling`)
    assert.match(text, /perform/)
  }
  assert.ok((await readdir(join(root, 'src', 'tools'))).includes('music.js'))
})

await check('range guidance is bar-aligned and timed creation puts editable arrangement before checks', async () => {
  const guide = await readFile(join(root, 'src', 'skills', 'anyaudio.md'), 'utf8')
  for (const rule of [
    /每个覆盖小节给出同一行的时间对应关系/,
    /和弦：变化时刻与名称.*实测低音：时刻与音名/s,
    /承接（始于 …）/,
    /弱起直接标“弱起”/,
    /〔低把握〕或〔部分低把握〕/,
    /和弦候选间距与低音读数分别判断/,
    /未测出的低音写“未测出”/,
    /不能按和弦根音、前一个低音或默认音补/,
    /最多展开前 12 个覆盖小节、每张清单最多 8 个变化时刻/,
    /未展开的小节和完整读数仍在返回结构与明细里/,
    /不把时间窗写进小节表，也不补出逐拍和弦、低音、拍速或拍号/,
    /参考人声只用来对齐进唱、句界或目标落点.*不必全文听写或取谱/s,
    /限时创作优先目标区间与必须交付的乐句/,
    /不先扫全曲、无关开头或尾段/,
    /先完成目标范围的可编辑编配.*再对它们做 `music`、`perform`、`coord` 核查和回改/s,
    /参考人声仅用于对齐进唱、句界或落点时不必全文听写取谱/,
    /不用分析代替编配，也不把没核查的初稿说成成品/,
    /保留已完成的可编辑编配，并如实说明已核查和待核查范围，不能伪造检查结论/,
  ]) assert.match(guide, rule)

  const hostRules = []
  for (const host of ['codex', 'workbuddy']) {
    const template = await readFile(join(root, host, 'plugin', 'skills', 'anyaudio', 'SKILL.md'), 'utf8')
    const rule = template.split(/\r?\n/).find((line) => line.startsWith('9. 音乐分析先问目标区间'))
    assert.ok(rule, `${host} guide is missing the range and time-box rule`)
    for (const pattern of [
      /每个覆盖小节一行，按时刻对照和弦变化与实测低音/,
      /弱起、〔低把握〕／〔部分低把握〕照实转述/,
      /“未测出”和降级时没有小节都不能补造/,
      /限时创作优先目标乐句/,
      /先把该范围完成成可编辑、实际会发声的工程编配并生成音频/,
      /再做 `music`、`perform`、`coord` 核查和回改/,
      /不为分析扫无关开头或尾段/,
      /参考人声仅用于对齐进唱、句界或落点时不全文听写取谱/,
      /时间到仍有未核查处，保留可编辑编配并说明核查边界，不把初稿说成成品/,
    ]) assert.match(rule, pattern, `${host} rule misses ${pattern}`)
    assert.doesNotMatch(rule, /青花瓷|闹钟小哥|同桌的你|prj_/, `${host} rule must stay generic`)
    const address = template.split(/\r?\n/).find((line) => line.includes('改完把地址给用户'))
    assert.match(address, /^10\. /, `${host} address step keeps its place after the range rule`)
    hostRules.push(rule.replace(/^9\. /, ''))
  }
  assert.equal(hostRules[0], hostRules[1], 'both host guide rules must stay identical')
})

await check('score coordination guidance separates fact from judgement and covers all three layers in every host', async () => {
  const guide = await readFile(join(root, 'src', 'skills', 'anyaudio.md'), 'utf8')
  const start = guide.indexOf('### 核对谱面关系、实际演奏与声部分轨')
  assert.ok(start >= 0, 'the shared guide needs a section for score, performance and audio coordination')
  const end = guide.indexOf('原创与重编曲的导出前流程', start)
  const section = guide.slice(start, end)

  assert.match(section, /`score_coord`/)
  assert.match(section, /`score_coord` 只作为单独任务调用，传 `tasks:\["score_coord"\]`，不与其他任务合并/)
  assert.match(section, /它只读谱面，不需要音频、耳朵运行环境或模型/)
  assert.match(section, /也不改变原有 `score` 取谱、`perform` 演奏核查、`coord` 音频协调及其他任务/)
  assert.match(section, /`score`（已有谱面文件路径）/)
  assert.match(section, /`scoreData`（已有原谱对象）/)
  assert.match(section, /`project`（已保存工程 id）/)
  assert.match(section, /\*\*只选一种\*\*/)
  assert.match(section, /不要传 `input` 或 `sources` 充当谱面/)
  assert.match(section, /用 `scoreTracks` 按实际曲名只取相关声部/)
  assert.match(section, /用 `range:\{startSec,endSec\}` 只取一段时间/)
  assert.match(section, /省略即按可用的整份谱面，聚焦后未选声部或区间不代表通过/)
  assert.match(section, /结果在 `scoreCoord`/)
  assert.match(section, /工具只列事实，是否属于编配意图、要不要改由你判断/)
  assert.match(section, /不是好坏的判决，也不代表已经听过声音/)

  assert.match(section, /原创或编曲的多轨有谱时，必须直接复用已保存工程/)
  assert.match(section, /先传 `project`，由 `score_coord` 读取工程已有的配乐谱快照/)
  assert.match(section, /不重复录入整份大谱/)
  assert.match(section, /工程不可用或没有对应快照时.*`scoreData`.*`score`/)
  assert.match(section, /未保存草稿、纯音频轨、未使用或无配乐谱快照的素材不能当作已检查的谱/)

  assert.match(section, /八度关系要分两层看/)
  assert.match(section, /整段持续按同一八度关系叠奏、加倍或整体移八度，先记为成体系的固定规律/)
  assert.match(section, /只有离开这条规律的个别音、短暂片段或局部关系改向，才单独列为局部偏差/)
  assert.match(section, /固定规律本身不等于正确或错误/)
  assert.match(section, /音名或音级一致只能说明名目，不能证明实际八度一致/)
  assert.match(section, /不能用固定八度的假设替代证据/)

  assert.match(section, /`perform` 用来核对演奏一致性/)
  assert.match(section, /只有单轨谱对单轨音频才逐音核音高，混音只核起音和走向/)
  assert.match(section, /整条声部按乐器或音源约定持续移八度，与个别位置临时移八度分开/)
  assert.match(section, /音级命中不等于八度已验证，一处偏差也不能直接推断整轨都错/)
  assert.match(section, /标“无法判断”的照实保留/)

  assert.match(section, /`coord` 用真实音频分轨核对声部之间是否错开以及是否有持续和声冲突/)
  assert.match(section, /至少要有两条实际同时发声的分轨/)
  assert.match(section, /各自的事实不能互相冒充/)
  assert.match(section, /不要求每件作品机械跑完所有项目/)
  assert.match(section, /不强制做不适用项目，也不拿别的检查或静音分轨充数/)

  assert.match(section, /改了谱面后重跑受影响的 `score_coord`/)
  assert.match(section, /只改谱未重新渲染，不拿旧音频充当新结果，更不能声称实奏或声音已改善/)
  assert.match(section, /重新渲染后，用新渲染对应的核查谱面重跑受影响的 `perform`、`music` 与 `coord`/)
  assert.match(section, /对照旧问题清单确认原问题是否解决、有无新例外/)
  assert.match(section, /确认例外处回到预期关系且没有把整段规律改坏/)
  assert.match(section, /证实的问题才说已修正，仍无法确认的保留待确认/)
  assert.match(section, /写清已查的声部、区间、改动与复查限制/)
  assert.doesNotMatch(section, /日落海岸线|霓虹湾畔|落日公路|青花瓷|Ample Bass|Gmaj9|prj_[a-z0-9]+/, 'guidance must stay generic')

  const hostParts = []
  for (const host of ['codex', 'workbuddy']) {
    const template = await readFile(join(root, host, 'plugin', 'skills', 'anyaudio', 'SKILL.md'), 'utf8')
    const toolLine = template.split(/\r?\n/).find((line) => line.startsWith('- 听：'))
    assert.match(toolLine, /谱面协调核查 `score_coord`/)
    const rule = template.split(/\r?\n/).find((line) => line.startsWith('8. 普通原创或重编曲'))
    assert.ok(rule, `${host} guide is missing the pre-delivery rule`)
    const scorePart = rule.slice(rule.indexOf('原创多轨有谱时'))
    for (const pattern of [
      /先用 `anyaudio_ears` 的 `score_coord` 看谱内跨轨关系，不重复录入大谱/,
      /`score_coord` 只作单项任务，传 `tasks:\["score_coord"\]`，只读谱，无需音频、耳朵运行环境或模型/,
      /也不改变原有 `score` 取谱、`perform`、`coord`/,
      /从 `score`（谱面路径）、`scoreData`（已有原谱对象）、`project`（已保存工程 id）只选一种/,
      /可用 `scoreTracks` 和秒区间 `range` 聚焦/,
      /`scoreCoord` 只列事实和范围，由你结合编配意图判断/,
      /整条声部固定的八度叠奏或整体移八度，与个别音的局部偏差分开判断/,
      /谱面协调、`perform` 演奏一致性与真实分轨的 `coord` 各查一层，事实不能互相冒充/,
      /`score_coord` 的首次执行与改谱复查按第 7 步必须做，其余音频检查才按需选择，不要求每件作品机械全跑/,
      /改谱后重跑受影响的 `score_coord`，重新渲染后才重跑 `perform`、`coord` 并对照旧问题/,
      /未验证的八度、无法判断或未覆盖的声部与区间照实保留/,
    ]) assert.match(scorePart, pattern, `${host} summary misses ${pattern}`)
    assert.doesNotMatch(scorePart, /日落海岸线|霓虹湾畔|落日公路|青花瓷|Ample Bass|Gmaj9|prj_[a-z0-9]+/, `${host} summary must stay generic`)
    hostParts.push(scorePart)
    const effective = template.trimEnd() + '\n\n' + guide
    assert.ok(effective.includes(section), `${host} packaged instructions must carry the shared score coordination rules`)
  }
  assert.equal(hostParts[0], hostParts[1], 'Codex and WorkBuddy must carry identical score coordination summaries')
  assert.ok(guide.includes(section), 'DSH reads the shared guide directly and carries the same score coordination rules')
})

await check('multi-track guidance reuses saved project scores, groups roles and states coord scope', async () => {
  const guide = await readFile(join(root, 'src', 'skills', 'anyaudio.md'), 'utf8')
  const lines = guide.split(/\r?\n/)
  const paragraph = (prefix) => {
    const line = lines.find((text) => text.startsWith(prefix))
    assert.ok(line, `shared guide needs a paragraph starting with ${prefix}`)
    return line
  }
  const score = paragraph('谱面内部的协调检查用 `score_coord`')
  for (const pattern of [
    /多轨有谱时，必须直接复用已保存工程/,
    /先传 `project`，由 `score_coord` 读取工程已有的配乐谱快照/,
    /应用轨道与片段的静音、独奏、片段起点和入出点裁剪/,
    /不另建、不另存、不重抄、不重复录入整份大谱/,
    /工程不可用或没有对应快照时，才对已有原谱对象直接用 `scoreData`、已有谱面文件用 `score`/,
    /不模拟增益、淡入淡出、效果、混响或音源发声/,
    /先看整份可用工程的全貌/,
    /多轨不要逐对穷举或做全排列/,
    /伴奏内部（低音、节奏\/和弦层、铺底之间的承托与拥挤），主奏与和声，人声与伴奏或和声，以及没有人声的纯器乐间奏/,
    /再用 `scoreTracks` 选该组真正相关的声部、用 `range` 圈定该组同时发声的段落/,
    /角色或段落变了就重新分组，不把休止或未参与的声部硬配成对，也不把一组的结果扩展到其他组/,
  ]) assert.match(score, pattern)

  const audioCoord = paragraph('协调性用 `coord`')
  for (const pattern of [
    /第一条（或用 `lead` 指定的索引）是本次比对的参照声部/,
    /多于两条时只比较参照声部与其余各轨，其余各轨彼此的冲突不在本次结论里/,
    /多轨不要逐对穷举或做全排列/,
    /分别查伴奏内部、主奏与和声、纯器乐间奏和人声/,
    /伴奏内部把该组要参照的低音或节奏\/和弦主件放在前面（或设 `lead`）/,
    /纯器乐间奏去掉休止的人声，改让实际主奏作参照/,
    /每组只带该段真实发声的相关分轨/,
    /不把一组、一个 `lead` 的结果说成所有声部两两通过/,
    /`repeatedShortSeries`／`repeatedShortOccurrences` 的反复短摩擦/,
    /不同声部的可见和弦音多次短暂重叠，经过音与同时共有的和弦音不计/,
    /`firstShortConflicts`.*`range`.*每次起止、次数与总跨度/s,
    /后者只是首末跨度，不是整段持续冲突/,
    /共同音级、同和弦内音、色彩或证据不足不等于新增异音/,
    /非旋律声部只核节奏，不参与和声/,
    /低置信窗口和 `unknownStretches` 不是错位或已对齐的证据/,
    /持续\/反复短冲突就直接归咎于泛音/,
  ]) assert.match(audioCoord, pattern)

  for (const text of [score, audioCoord]) {
    assert.doesNotMatch(text, /青花瓷|日落海岸线|霓虹湾畔|落日公路|Ample Bass|Gmaj9|prj_[a-z0-9]+/, 'grouping guidance must stay generic')
  }
})

await check('check guidance covers omissions, repeated short friction, uncertain key and limited corrections', async () => {
  const guide = await readFile(join(root, 'src', 'skills', 'anyaudio.md'), 'utf8')
  const lines = guide.split(/\r?\n/)
  const paragraph = (prefix) => {
    const line = lines.find((text) => text.startsWith(prefix))
    assert.ok(line, `shared guide needs a paragraph starting with ${prefix}`)
    return line
  }
  const music = paragraph('音乐分析用 `music`')
  for (const pattern of [
    /`key` 首选只是候选排序/,
    /候选接近、证据不足或局部与全曲不一致时属于低把握调性/,
    /照实保留候选，不把首选当定论/,
    /也不据它把非本调音或不协和直接判错/,
    /回查局部和弦、实测低音、主音与乐句落点等独立证据/,
  ]) assert.match(music, pattern)

  const coverage = paragraph('结果在 `scoreCoord`')
  for (const pattern of [
    /先读 `coverage` 核对/,
    /请求与命中的声部/,
    /原始音符项\/可用项\/展开事件\/无效项/,
    /`gaps`/,
    /`result\.omittedIssues`/,
    /`summary\.truncated`/,
    /其余在完整 `scoreCoord\.issues`/,
    /coverage\.project.*重建计数.*映射谱面.*`ignored`.*裁剪截短或落在片段外的音符/s,
    /不能把未告警当作已通过，也不能把局部通过扩大为全曲、实际演奏或听感通过/,
    /`repeated-short-tension` 是同一对声部、同一对音级在短窗口内反复摩擦的线索/,
    /看次数、每次起止和声部职责/,
    /有意的律动、倚音、色彩/,
    /区间跨度不是整段持续张力/,
    /`music` 的低把握首选只作候选，不能倒过来当成扣音、改谱或判错的依据/,
  ]) assert.match(coverage, pattern)

  const revision = paragraph('回查按证据改')
  for (const pattern of [
    /只按已证实的疑点在相关声部或位置修改/,
    /不把单处偏差、一次短摩擦或一项不确定读数扩大为整轨、全曲或转调结论/,
    /也不为消除告警机械改音、静音或重写/,
    /未复查前不说已改善，复查通过也仅限实际检查的声部与区间/,
  ]) assert.match(revision, pattern)

  for (const text of [music, coverage, revision]) {
    assert.doesNotMatch(text, /青花瓷|日落海岸线|霓虹湾畔|落日公路|Ample Bass|Gmaj9|prj_[a-z0-9]+/, 'evidence guidance must stay generic')
  }
})

await check('host summaries carry the compact grouping and pre-delivery review without song recipes', async () => {
  const guide = await readFile(join(root, 'src', 'skills', 'anyaudio.md'), 'utf8')
  const finalStart = guide.indexOf('交付前再简短审视整体：')
  assert.ok(finalStart >= 0, 'the shared guide needs a brief final arrangement review')
  const finalReview = guide.slice(finalStart).split(/\r?\n/, 1)[0]
  for (const pattern of [
    /主次是否清楚/,
    /有无足够留白与换气/,
    /段落变化是否符合目标/,
    /原创是否形成可辨识的特点、重编或改编是否保留应保留的原曲特点/,
    /哪些伴奏层、重复起音或装饰可以作减法而不伤目标/,
    /这些是编配与听感判断，零告警不能替代/,
    /回到对应位置调整并复查受影响项，不把简要审视当作重写整曲的理由/,
  ]) assert.match(finalReview, pattern)

  const summaries = []
  for (const host of ['codex', 'workbuddy']) {
    const template = await readFile(join(root, host, 'plugin', 'skills', 'anyaudio', 'SKILL.md'), 'utf8')
    const rule = template.split(/\r?\n/).find((line) => line.startsWith('8. 普通原创或重编曲'))
    assert.ok(rule, `${host} guide is missing the pre-delivery rule`)
    const summary = rule.slice(rule.indexOf('原创多轨有谱时'))
    for (const pattern of [
      /多轨有谱必须用已保存工程的 `project` 跑 `score_coord`，不重抄另建/,
      /按伴奏内部、主奏与和声、纯器乐间奏、人声分组聚焦，避免逐对穷举或全排列/,
      /查 `coverage` 的已覆盖、遗漏与截断（含未映射项）/,
      /反复短摩擦不是整段长冲突/,
      /低把握调性只作候选，谱面线索不等于实奏/,
      /`coord` 多于两条时只核参照声部与其余各轨，伴奏内部等其他组合另按需设 `lead`/,
      /只按证据修正受影响处并复查，不把局部问题扩大为整轨、全曲或转调结论，未复查不说已改善/,
      /交付前简短审视主次、留白、段落变化、原曲特点与减法/,
    ]) assert.match(summary, pattern, `${host} summary misses ${pattern}`)
    assert.doesNotMatch(summary, /青花瓷|日落海岸线|霓虹湾畔|落日公路|Ample Bass|Gmaj9|prj_[a-z0-9]+/, `${host} summary must stay generic`)
    summaries.push(summary)
  }
  assert.equal(summaries[0], summaries[1], 'Codex and WorkBuddy must carry identical grouping and delivery summaries')
})

await check('creation guidance requires a real standalone project score_coord after first scoring and before audio checks', async () => {
  const guide = await readFile(join(root, 'src', 'skills', 'anyaudio.md'), 'utf8')
  const chapterStart = guide.indexOf('## 4　音乐创作与编曲')
  assert.ok(chapterStart >= 0, 'the shared guide needs the music creation chapter')
  const planningStart = guide.indexOf('### 先画出听觉上的段落', chapterStart)
  assert.ok(planningStart > chapterStart, 'the mandatory scoring gate must come before creative planning')
  const early = guide.slice(chapterStart, planningStart)
  for (const pattern of [
    /多轨有谱先过谱面关/,
    /编配有两条以上可核对谱面声部时，首次完成编配后、任何音频检查之前/,
    /必须实际单独调用一次 `anyaudio_ears\(\{"tasks":\["score_coord"\],"project":"prj_xxx"\}\)`/,
    /工程 id 换成实际值/,
    /不能用还没跑的 `music`、`perform`、`coord` 或体检代替/,
    /也不能只计划或口头声明/,
    /先保存工程；只改音量未动音符不重复/,
    /改音符、时值、音高或声部后保存并复查受影响的 `score_coord`/,
    /不足两条、没有可用谱面快照或工具不可用时，交代未执行的原因和已查范围/,
  ]) assert.match(early, pattern)

  const flow = guide.split(/\r?\n/).find((line) => line.startsWith('原创与重编曲的导出前流程：'))
  assert.ok(flow, 'the shared guide needs the pre-export flow')
  for (const pattern of [
    /编配完成后先保存工程；有两条以上可核对谱面声部时，必须在任何音频检查之前实际单独调用一次 `anyaudio_ears\(\{"tasks":\["score_coord"\],"project":"prj_xxx"\}\)`/,
    /按谱面事实核实和处理疑点，不能以 `music`、`perform`、`coord`、体检或听感满意代替/,
    /改音符后保存并复查受影响的 `score_coord`，仅调音量未改音符时不重复/,
    /重新渲染后再跑受影响的 `perform`、`music` 与 `coord`/,
    /无两条可核对谱面声部、无可用谱面快照或工具不可用时，交代未执行原因、实际已查范围及仍适用的检查/,
  ]) assert.match(flow, pattern)
  const multiTrack = guide.split(/\r?\n/).find((line) => line.startsWith('乐器谱交给 `anyaudio_music`'))
  assert.ok(multiTrack, 'the shared guide needs the multi-track generation step')
  for (const pattern of [
    /原创、配乐或重编曲的多轨生成后，先保存工程并核对可用的配乐谱面声部/,
    /有两条以上时，即使听感上已满意，也必须在首次完成编配后的任何音频检查之前，实际单独调用 `anyaudio_ears\(\{"tasks":\["score_coord"\],"project":"prj_xxx"\}\)`/,
    /不能跳过或并入其他检查/,
    /按谱面线索改音符后复查，只改音量未动音符不重复/,
    /不足两条或读不到谱面时交代范围/,
    /再按下面导出前流程核查实际音频/,
  ]) assert.match(multiTrack, pattern)
  assert.ok(multiTrack.indexOf('anyaudio_ears({"tasks":["score_coord"]') < multiTrack.indexOf('核查实际音频'))

  const timed = guide.split(/\r?\n/).find((line) => line.startsWith('**限时编配：'))
  assert.ok(timed, 'the shared guide needs the time-boxed arrangement rule')
  assert.match(timed, /有两条以上可核对谱面声部时，先保存工程并实际单独跑一次 `anyaudio_ears\(\{"tasks":\["score_coord"\],"project":"prj_xxx"\}\)`/)
  assert.match(timed, /再对它们做 `music`、`perform`、`coord` 核查和回改，改音符后复查 `score_coord`，只改音量未动音符不重复/)
  assert.ok(timed.indexOf('score_coord') < timed.indexOf('再对它们做 `music`'), 'timed checks must run project score_coord before the audio checks on the same arrangement')

  assert.match(guide, /其余音频检查按目标与风险选择，不要求每件作品机械跑完所有项目/)
  assert.match(guide, /`score_coord` 的首次执行与改谱复查是必须项，不能以“按需”或“听感已满意”跳过/)
  assert.doesNotMatch(guide, /。检查按目标与风险选择，不要求每件作品/)
  assert.doesNotMatch(guide, /多轨有谱时，优先复用已保存工程/)
  assert.doesNotMatch(guide, /原创多轨已有完整谱面或工程时/)

  for (const text of [early, flow, multiTrack, timed]) {
    const withoutPlaceholder = text.replaceAll('prj_xxx', '')
    assert.doesNotMatch(withoutPlaceholder, /青花瓷|日落海岸线|霓虹湾畔|落日公路|Ample Bass|Gmaj9|prj_[a-z0-9]+/, 'mandatory scoring guidance must stay generic')
  }
})

await check('both host opening orders make the standalone project score_coord a mandatory pre-audio gate', async () => {
  const rulesByHost = []
  for (const host of ['codex', 'workbuddy']) {
    const template = await readFile(join(root, host, 'plugin', 'skills', 'anyaudio', 'SKILL.md'), 'utf8')
    const lines = template.split(/\r?\n/)
    const gate = lines.find((line) => line.startsWith('7. **多轨有谱先核谱。**'))
    const audio = lines.find((line) => line.startsWith('8. 普通原创或重编曲'))
    const analysis = lines.find((line) => line.startsWith('9. 音乐分析先问目标区间'))
    const address = lines.find((line) => line.includes('改完把地址给用户'))
    assert.ok(gate && audio && analysis && address, `${host} guide must keep its numbered creation order`)
    assert.ok(template.indexOf(gate) < template.indexOf(audio), `${host}: scoring gate must precede post-render audio checks`)
    assert.ok(template.indexOf(audio) < template.indexOf(analysis), `${host}: audio checks precede the range rule`)
    assert.match(address, /^10\. /, `${host}: address step moves after the new gate`)

    for (const pattern of [
      /原创、配乐或重编曲有两条以上可核对谱面声部时，首次完成编配后、任何音频检查之前/,
      /必须实际单独调用一次 `anyaudio_ears\(\{"tasks":\["score_coord"\],"project":"prj_xxx"\}\)`/,
      /`prj_xxx` 换成实际已保存工程 id/,
      /不能只读说明、只写计划、口头声明或并入其他任务/,
      /也不因听感满意、限时或稍后要跑音频检查而跳过/,
      /先保存工程；只改音量未动音符不重复/,
      /改音符、时值、音高或声部后保存并复查受影响的 `score_coord`/,
      /不足两条、读不到可用工程谱面快照或工具不可用时，明确交代未执行原因、实际检查的声部和区间，不假称已查/,
    ]) assert.match(gate, pattern, `${host} mandatory gate misses ${pattern}`)

    assert.match(audio, /原创多轨有谱时，必须按第 7 步先用 `anyaudio_ears` 的 `score_coord` 看谱内跨轨关系/)
    assert.match(audio, /`score_coord` 的首次执行与改谱复查按第 7 步必须做，其余音频检查才按需选择，不要求每件作品机械全跑/)
    assert.match(audio, /多轨有谱必须用已保存工程的 `project` 跑 `score_coord`，不重抄另建/)
    assert.match(analysis, /有两条以上可核对谱面声部时，按第 7 步先保存工程并实际单独完成 `score_coord`，再做 `music`、`perform`、`coord` 核查和回改/)

    assert.doesNotMatch(template, /原创多轨已有完整谱面或工程时/)
    assert.doesNotMatch(template, /各查一层，按需选择，不要求每件作品机械全跑/)
    assert.doesNotMatch(template, /多轨有谱优先用已保存工程/)
    assert.doesNotMatch(template, /谱面协调、`perform`[^\n]*各查一层，按需选择/)
    const allowedIds = gate.match(/prj_[a-z0-9]+/g) ?? []
    assert.ok(allowedIds.length > 0 && allowedIds.every((id) => id === 'prj_xxx'), `${host}: only the generic placeholder may appear`)
    assert.doesNotMatch(gate.replaceAll('prj_xxx', ''), /青花瓷|日落海岸线|霓虹湾畔|落日公路|Ample Bass|Gmaj9|prj_[a-z0-9]+/, `${host} gate must stay generic`)
    rulesByHost.push([gate, audio, analysis])
  }
  assert.deepEqual(rulesByHost[0], rulesByHost[1], 'both hosts must carry the same mandatory gate and adjusted steps')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
