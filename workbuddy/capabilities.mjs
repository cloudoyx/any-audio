// WorkBuddy 这个宿主对外提供哪些能力。
// 引擎本身支持的不止这些；这里只声明"这个宿主有凭据/能用的那些"。
// DSH 版不声明，因此不受影响。
export const HOST_CAPABILITIES = {
  ttsProviders: ['edge', 'mimo'],
  // 设置页是这个服务下的 /settings，剪辑台顶栏可以给一个直达入口。
  settingsEntry: 'page',
};
