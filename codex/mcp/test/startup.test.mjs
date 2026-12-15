// MCP 服务的启动自检：把 server.mjs 真正拉起来，发一次握手，确认能拿到工具清单，
// 再调用一次宿主入口，确认工具的 run() 不会因为少了 import 而崩。
//
// 这条守卫的是"代码改坏了但测试还是绿的"这类事故：之前的套件全部只 import 工具定义、
// 从没启动过服务，于是 tools.mjs 缺一个 import 这种会让工具一调就抛 ReferenceError 的
// 错误，六套测试一个都没发现，直到用户在宿主里点开设置才炸出来。
//
// 关于子进程：桥接服务是 detached 启动的（要独立于对话存活），所以这里的每个子进程
// 都必须由本文件自己收尾——拿不到就杀，杀不掉就带着进程号失败，绝不能让测试挂住。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { rm, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.resolve(HERE, '..', 'server.mjs');

/** 硬上限：超过这个时间没应答就杀掉子进程并判失败，不让任何情况把测试挂住。 */
const TIMEOUT_MS = 20000;

/**
 * 拉起服务，发一行请求，收到第一个应答后立刻返回。
 * 子进程在 finally 里无条件杀掉，并且等它真的退出（或超时再杀一次）。
 */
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
      // 先杀，再等它退出，最多等 3 秒；仍在跑就强杀一次，然后交回结果。
      const reap = () => {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        run();
      };
      if (child.exitCode !== null) {
        run();
        return;
      }
      const waitExit = setTimeout(reap, 3000);
      child.once('exit', () => {
        clearTimeout(waitExit);
        run();
      });
      try { child.kill(); } catch { /* ignore */ }
    };

    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => finish(() => reject(error)));

    const deadline = setTimeout(() => {
      finish(() => reject(new Error(`no reply within ${TIMEOUT_MS}ms; stderr: ${stderr.slice(0, 600)}`)));
    }, TIMEOUT_MS);

    // 应答一到就收工，不等进程自己退出（它本来就不会退）。
    const poll = setInterval(() => {
      const line = stdout.split('\n').find((row) => row.trim().startsWith('{'));
      if (!line) return;
      finish(() => {
        try {
          resolve({ message: JSON.parse(line), stderr });
        } catch (error) {
          reject(new Error(`unparseable reply: ${line.slice(0, 300)}`));
        }
      });
    }, 30);

    child.stdin.write(`${JSON.stringify(request)}\n`);
  });
}

// 用系统临时目录当存储根，绝不碰用户真实的配置与工程，也不在仓库里留痕。
let SCRATCH;

test.before(async () => {
  SCRATCH = await mkdtemp(path.join(tmpdir(), 'anyaudio-startup-'));
});

test.after(async () => {
  await rm(SCRATCH, { recursive: true, force: true });
});

test('服务能启动并应答 initialize', async () => {
  const { message } = await exchange(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { ANYAUDIO_HOME: SCRATCH },
  );
  assert.equal(message.id, 1);
  assert.equal(message.result.serverInfo.name, 'anyaudio');
});

test('tools/list 返回九个工具，配音叫 anyaudio_tts，耳朵叫 anyaudio_ears', async () => {
  // 同时钉住"改名"：进程起不来、或名字回退，都会在这里红。
  const { message, stderr } = await exchange(
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { ANYAUDIO_HOME: SCRATCH },
  );
  const tools = message.result?.tools;
  assert.ok(Array.isArray(tools), `tools/list returned nothing; stderr: ${stderr.slice(0, 600)}`);
  const names = tools.map((tool) => tool.name);
  assert.ok(names.includes('anyaudio_tts'), `anyaudio_tts missing; got ${names.join(', ')}`);
  assert.ok(!names.includes('anyaudio_generate_voice'), 'the old voice tool must be gone');
  assert.ok(names.includes('anyaudio_settings'), 'the settings entry must still be there');
  assert.ok(names.includes('anyaudio_open_editor'), 'the editor entry must still be there');
  assert.ok(names.includes('anyaudio_ears'), `anyaudio_ears missing; got ${names.join(', ')}`);
  assert.equal(names.length, 9, `expected nine tools; got ${names.join(', ')}`);
  // The host wrapper has to keep adding workspaceRoot, or every ears call
  // arrives without a workspace and the tool falls back to the process cwd.
  const ears = tools.find((tool) => tool.name === 'anyaudio_ears');
  assert.ok(ears.inputSchema.required.includes('workspaceRoot'), 'ears must require workspaceRoot');
  assert.ok(ears.inputSchema.properties.tasks, 'ears must keep its own parameters');
});

test('宿主入口能真的被调到：设置工具不抛 ReferenceError', async () => {
  // 这条才是有用的那条。initialize 和 tools/list 都不进工具的 run()，
  // "缺一个 import" 在那两处完全看不出来——它只在真正调用时才炸，
  // 而宿主里正好是用户点"打开设置"才走到这里。
  //
  // 不给 workspaceRoot，让它在参数校验处就返回（不触发拉起后台服务，
  // 那个服务是 detached 的，会在测试之外继续跑）。我们要的是"走到工具体内、
  // 没有 ReferenceError"，返回值长什么样不重要。
  const { message, stderr } = await exchange(
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'anyaudio_settings', arguments: {} },
    },
    { ANYAUDIO_HOME: SCRATCH },
  );
  assert.equal(message.id, 3, `no JSON-RPC reply; stderr: ${stderr.slice(0, 600)}`);
  const body = message.result?.content?.[0]?.text ?? '';
  assert.ok(!/ReferenceError|is not defined/.test(body), `the tool body crashed: ${body.slice(0, 400)}`);
  assert.ok(!/ReferenceError|is not defined/.test(stderr), `the process crashed: ${stderr.slice(0, 400)}`);
  // 缺参数必须是"工具报错"，不是"进程崩掉"。
  assert.equal(message.result?.isError, true, 'calling without workspaceRoot must fail as a tool error');
  assert.ok(/workspaceRoot/.test(body), `the failure must name the missing argument; got ${body.slice(0, 200)}`);
});
