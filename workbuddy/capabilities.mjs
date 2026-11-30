// WorkBuddy 这个宿主对外提供哪些能力。
// 引擎本身支持的不止这些；这里只声明"这个宿主有凭据/能用的那些"。
// DSH 版不声明，因此不受影响。
export const HOST_CAPABILITIES = {
  ttsProviders: ['edge', 'mimo'],
};
