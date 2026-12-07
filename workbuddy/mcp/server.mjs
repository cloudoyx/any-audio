// AnyAudio 的 MCP 服务：stdio 上的 JSON-RPC，工具清单来自 tools.mjs。
// 第一条 import 决定引擎把用户资产写到哪里，必须排在最前。
import '../home.mjs';
import { createInterface } from 'node:readline';
import { TOOLS } from './tools.mjs';
import { engineTools } from './engine-tools.mjs';
import { filterEnabledTools, readToolSwitchesSync } from '../../src/tools/switches.js';

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const TOOL_LIST = [...TOOLS, ...engineTools()];

/**
 * The tools this request may see.
 *
 * The MCP hosts have no per-step activation mechanism, so the switches are read
 * here instead: a tool the person switched off is left out of `tools/list`,
 * which is what keeps it out of the model's context. A failed config read keeps
 * every tool — the server must never go dark because a file could not be read.
 *
 * Synchronous on purpose: `tools/list` is answered inside one JSON-RPC turn, and
 * answering it from a Promise left the client with an empty tool list.
 */
function visibleTools() {
  const { config } = readToolSwitchesSync();
  return filterEnabledTools(TOOL_LIST, config);
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function text(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] };
}

async function callTool(name, args) {
  const tool = TOOL_LIST.find((candidate) => candidate.name === name);
  if (!tool) return { content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true };
  // A switched-off tool is still callable by name, so say why instead of
  // running it: the person turned it off, and the model has to be told once
  // rather than retry against a tool it cannot see.
  const { config } = readToolSwitchesSync();
  if (config && !filterEnabledTools([tool], config).length) {
    return {
      content: [{
        type: 'text',
        text: `「${name}」已在 AnyAudio 设置页里被关闭。不要重试；这个任务确实需要它的话，请用户去设置页打开。`,
      }],
      isError: true,
    };
  }
  try {
    const result = await tool.run(args ?? {});
    // 硬缺失：工具明确说"缺什么 + 去哪配"，按失败上报，但内容里带着入口。
    if (result && result.ok === false) {
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: true };
    }
    return text(result);
  } catch (error) {
    return { content: [{ type: 'text', text: `${error.name}: ${error.message}` }], isError: true };
  }
}

function handle(raw) {
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  const { id, method, params } = message;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'anyaudio', version: '0.1.0' },
      },
    });
    return;
  }
  if (method === 'notifications/initialized' || method === 'initialized') return;

  if (method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        tools: visibleTools().map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      },
    });
    return;
  }

  if (method === 'tools/call') {
    callTool(params?.name, params?.arguments).then((result) => {
      send({ jsonrpc: '2.0', id, result });
    });
    return;
  }

  if (id !== undefined && id !== null) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (trimmed) handle(trimmed);
});
