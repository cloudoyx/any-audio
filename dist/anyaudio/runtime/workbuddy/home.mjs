// WorkBuddy 版的存储根：%LOCALAPPDATA%\AnyAudio\workbuddy。
// 必须在任何引擎模块被 import 之前执行，所以两边都把它放在第一条 import。
import os from 'node:os';
import path from 'node:path';

if (!process.env.ANYAUDIO_HOME) {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  process.env.ANYAUDIO_HOME = path.join(base, 'AnyAudio', 'workbuddy');
}
