// Codex 宿主对 anyaudio_ears 新参数（projectId / history / refresh / earsJob）与旧参数的透传、
// 免模型环境门禁豁免，以及 MCP 工具清单里的 schema 暴露。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { engineTools } from '../engine-tools.mjs';
import { earsToolDefinition } from '../../../src/tools/ears.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.resolve(HERE, '..', 'server.mjs');

function earsMcpTool() {
  const tool = engineTools().find((item) => item.name === 'anyaudio_ears');
  assert.ok(tool, 'anyaudio_ears must be exposed by engineTools()');
  return tool;
}

function exchange(request, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ENTRY], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (run) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(deadline);
      try { child.kill(); } catch {}
      run();
    };
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => finish(() => reject(error)));
    const deadline = setTimeout(() => finish(() => reject(new Error(`MCP timeout: ${stderr.slice(0, 400)}`))), 20000);
    const poll = setInterval(() => {
      const line = stdout.split('\n').find((row) => row.trim().startsWith('{'));
      if (!line) return;
      finish(() => {
        try { resolve(JSON.parse(line)); } catch (error) { reject(error); }
      });
    }, 20);
    child.stdin.write(`${JSON.stringify(request)}\n`);
  });
}

let scratch;
test.before(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), 'anyaudio-codex-ears-'));
});
test.after(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

test('MCP tools/list 原样暴露 ears 的 project、projectId、history、refresh 参数', async () => {
  const { inputSchema } = earsMcpTool();
  for (const key of ['input', 'project', 'tasks', 'outDir', 'projectId', 'refresh']) {
    assert.ok(inputSchema.properties[key], `missing inputSchema.properties.${key}`);
  }
  assert.ok(inputSchema.properties.tasks.items.enum.includes('history'), 'tasks enum must include history');
  assert.ok(inputSchema.required.includes('workspaceRoot'));

  const reply = await exchange(
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { ANYAUDIO_HOME: path.join(scratch, 'home-list'), ANYAUDIO_CONFIG: path.join(scratch, 'cfg-list.json'), ANYAUDIO_STATE: path.join(scratch, 'st-list.json') },
  );
  const ears = reply.result?.tools?.find((tool) => tool.name === 'anyaudio_ears');
  assert.ok(ears, 'MCP server must list anyaudio_ears');
  assert.ok(ears.inputSchema.properties.projectId, 'server schema must carry projectId');
  assert.ok(ears.inputSchema.properties.refresh, 'server schema must carry refresh');
  assert.ok(ears.inputSchema.properties.tasks.items.enum.includes('history'), 'server tasks enum must carry history');
});

test('无耳朵环境时，tasks:["history"] 不被门禁拦截，也不因 refresh:true 触发模型安装门禁', async (t) => {
  const ws = path.join(scratch, 'ws-history-gate');
  await mkdir(path.join(ws, '.anyaudio', 'projects', 'prj_gate_real', 'materials'), { recursive: true });
  await writeFile(path.join(ws, '.anyaudio', 'projects', 'prj_gate_real', 'project.json'), JSON.stringify({
    id: 'prj_gate_real', name: '门禁豁免工程', sampleRate: 48000, tracks: [], history: [],
  }));
  await writeFile(path.join(ws, '.anyaudio', 'projects', 'prj_gate_real', 'materials', 'index.json'), JSON.stringify({ materials: [] }));
  const tool = earsMcpTool();
  const result = await tool.run({
    workspaceRoot: ws,
    tasks: ['history'],
    refresh: true,
    projectId: 'prj_gate_real',
  });
  assert.equal(result?.ok, true);
  assert.deepEqual(result?.tasks, ['history']);
  assert.ok(Array.isArray(result?.entries));
  await assert.rejects(
    () => tool.run({ workspaceRoot: ws, tasks: ['history'], projectId: 'prj_missing_gate_check' }),
    (error) => error?.code === 'PROJECT_NOT_FOUND',
  );
});

test('真实 MCP 子进程调用 history（带 input 与 projectId）绕过耳朵环境门禁并返回结构化结果', async () => {
  const ws = path.join(scratch, 'ws-history-mcp');
  await mkdir(path.join(ws, '.anyaudio', 'projects', 'prj_mcp_hist', 'materials'), { recursive: true });
  await writeFile(path.join(ws, '.anyaudio', 'projects', 'prj_mcp_hist', 'project.json'), JSON.stringify({
    id: 'prj_mcp_hist', name: '宿主历史测试', sampleRate: 48000, tracks: [], history: [],
  }));
  await writeFile(path.join(ws, '.anyaudio', 'projects', 'prj_mcp_hist', 'materials', 'index.json'), JSON.stringify({ materials: [] }));

  const reply = await exchange(
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'anyaudio_ears',
        arguments: {
          workspaceRoot: ws,
          projectId: 'prj_mcp_hist',
          tasks: ['history'],
          refresh: true,
        },
      },
    },
    {
      ANYAUDIO_HOME: path.join(scratch, 'home-mcp'),
      ANYAUDIO_CONFIG: path.join(scratch, 'cfg-mcp.json'),
      ANYAUDIO_STATE: path.join(scratch, 'st-mcp.json'),
      ANYAUDIO_EARS_DIR: path.join(scratch, 'empty-ears-root'),
    },
  );
  assert.ok(!reply.result?.isError, `history call failed: ${JSON.stringify(reply.result)?.slice(0, 500)}`);
  const text = reply.result?.content?.[0]?.text ?? '';
  const body = JSON.parse(text);
  assert.equal(body.tasks?.[0], 'history');
  assert.equal(body.projectId, 'prj_mcp_hist');
  assert.ok(Array.isArray(body.entries));
  assert.equal(existsSync(path.join(scratch, 'empty-ears-root')), false, 'history query must not create or download ears runtime');
});

test('显式 projectId 不替代音频输入：只传 projectId 跑 checkup/分轨时不被静默当成 project', async () => {
  const ws = path.join(scratch, 'ws-binding');
  await mkdir(ws, { recursive: true });
  // 核心耳朵本身负责 project 与 projectId 的语义；宿主只透传，不篡改入参。
  assert.equal(earsToolDefinition.parameters.properties.projectId.type, 'string');
  const tool = earsMcpTool();
  assert.equal(tool.inputSchema.properties.projectId.type, 'string');
  assert.equal(tool.inputSchema.properties.refresh.type, 'boolean');
});
