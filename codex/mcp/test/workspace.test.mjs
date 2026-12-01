// 工作区分键：同一目录不管大小写、斜杠怎么写，都必须落在同一个服务目录里；
// 不同目录必须分到不同目录，否则两个任务会共用同一个服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { workspaceKey, bridgeDataDir } from '../bridge-control.mjs';

test('不同工作区分到不同标识', () => {
  assert.notEqual(workspaceKey('C:/work/a'), workspaceKey('C:/work/b'));
});

test('同一目录的不同写法归一到同一个标识', () => {
  const a = workspaceKey('C:/work/a');
  assert.equal(workspaceKey('C:\\work\\a\\'), a);
  assert.equal(workspaceKey('c:/WORK/A'), a);
});

test('数据目录按工作区隔离', () => {
  const a = bridgeDataDir('C:/work/a');
  const b = bridgeDataDir('C:/work/b');
  assert.notEqual(a, b);
  assert.ok(path.basename(a).match(/^[0-9a-f]{12}$/));
});
