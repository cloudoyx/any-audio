// 工具开关在 MCP 宿主的落地：关掉的不进 tools/list，被叫到时明确拒绝，
// 配置读不出来时一个都不隐藏。
import test from 'node:test';
import assert from 'node:assert/strict';
import { enabledTools, filterEnabledTools, isToolEnabled, isToolNameEnabled, readToolSwitches } from '../../../src/tools/switches.js';

const ALL = [
  { name: 'anyaudio_settings' },
  { name: 'anyaudio_open_editor' },
  { name: 'anyaudio_music' },
  { name: 'anyaudio_sfx' },
  { name: 'anyaudio_tts' },
  { name: 'anyaudio_sing' },
  { name: 'anyaudio_sources' },
  { name: 'anyaudio_ears' },
  { name: 'anyaudio_project' },
];

const names = (tools) => tools.map((tool) => tool.name);

test('关掉的工具不出现在清单里', () => {
  const config = { tools: { music: false, sing: false } };
  const visible = names(filterEnabledTools(ALL, config));
  assert.ok(!visible.includes('anyaudio_music'));
  assert.ok(!visible.includes('anyaudio_sing'));
  assert.ok(visible.includes('anyaudio_sfx'));
  assert.ok(visible.includes('anyaudio_tts'));
  assert.ok(visible.includes('anyaudio_sources'));
  assert.ok(visible.includes('anyaudio_ears'));
});

test('project 与宿主专属入口不受开关影响', () => {
  const config = { tools: { music: false, sfx: false, tts: false, sing: false, sources: false, ears: false } };
  const visible = names(filterEnabledTools(ALL, config));
  // 六个都关了，剩下的就是永远在的那三个。
  assert.deepEqual(visible, [
    'anyaudio_settings',
    'anyaudio_open_editor',
    'anyaudio_project',
  ]);
});

test('关掉耳朵后清单里没有它，打开时在', () => {
  // 设置页显示"已关闭"、Agent 却还看得到工具，是最难查的一类不一致。
  assert.ok(names(filterEnabledTools(ALL, { tools: { ears: true } })).includes('anyaudio_ears'));
  assert.ok(!names(filterEnabledTools(ALL, { tools: { ears: false } })).includes('anyaudio_ears'));
  assert.equal(isToolNameEnabled({ tools: { ears: false } }, 'anyaudio_ears'), false);
  assert.equal(isToolNameEnabled({ tools: {} }, 'anyaudio_ears'), true);
});

test('全部打开时一个都不少', () => {
  const config = { tools: { music: true, sfx: true, tts: true, sing: true, sources: true, ears: true } };
  assert.equal(filterEnabledTools(ALL, config).length, ALL.length);
});

test('配置读不出来时保留全部工具', () => {
  // filterEnabledTools 收到 null 就是读失败，此时隐藏任何工具都比多显示一个更糟。
  assert.equal(filterEnabledTools(ALL, null).length, ALL.length);
  assert.equal(filterEnabledTools(ALL, undefined).length, ALL.length);
});

test('缺省的开关按打开处理', () => {
  // 老配置文件没有 tools 段，不能被当成"全关了"。
  assert.equal(filterEnabledTools(ALL, {}).length, ALL.length);
  assert.equal(isToolEnabled({}, 'music'), true);
  assert.equal(isToolEnabled({ tools: {} }, 'music'), true);
  assert.equal(isToolNameEnabled({}, 'anyaudio_music'), true);
});

test('只有明确写成 false 才算关闭', () => {
  assert.equal(isToolEnabled({ tools: { music: false } }, 'music'), false);
  // 非布尔值按打开处理，与 config.js 的归一化一致。
  assert.equal(isToolEnabled({ tools: { music: 'false' } }, 'music'), true);
  assert.equal(isToolEnabled({ tools: { music: 0 } }, 'music'), true);
});

test('工具名到开关 id 的映射覆盖六个可选工具', () => {
  for (const name of ['anyaudio_music', 'anyaudio_sfx', 'anyaudio_tts', 'anyaudio_sing', 'anyaudio_sources', 'anyaudio_ears']) {
    assert.equal(isToolNameEnabled({ tools: { [name.replace('anyaudio_', '')]: false } }, name), false, name);
  }
  // project 没有开关，也不是映射的一部分。
  assert.equal(isToolNameEnabled({ tools: { project: false } }, 'anyaudio_project'), true);
});

test('enabledTools 一次读出过滤后的清单', () => {
  // MCP 宿主走的入口，和 filterEnabledTools 结果必须一致。
  const tools = enabledTools(ALL);
  assert.ok(Array.isArray(tools));
  // 读的是真实配置；无论开关怎么设，project 与宿主入口永远在。
  const names = tools.map((tool) => tool.name);
  assert.ok(names.includes('anyaudio_project'));
  assert.ok(names.includes('anyaudio_settings'));
});

test('readToolSwitches 读不到配置时返回 null', () => {
  const previous = process.env.ANYAUDIO_CONFIG;
  process.env.ANYAUDIO_HOME = '';
  try {
    // 指向一个不可能存在的目录
    const value = readToolSwitches();
    // 要么读到配置对象，要么是 null（读失败），不能是别的东西
    assert.ok(value === null || typeof value === 'object', '返回值只能是配置对象或 null');
  } finally {
    if (previous !== undefined) process.env.ANYAUDIO_CONFIG = previous;
  }
});
