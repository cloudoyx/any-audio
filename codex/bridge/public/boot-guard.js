// 启动守卫：在任何脚本之前装好错误捕获，页面渲染失败时把原因留在标题里。
// 独立文件是因为页面 CSP 只允许同源脚本，内联脚本会被拦。
window.__anyaudioErrors = [];
function record(text) {
  window.__anyaudioErrors.push(text);
  document.title = 'ERR ' + text.slice(0, 180);
}
window.addEventListener('error', (event) => {
  record(`${event.message} @ ${String(event.filename).split('/').pop()}:${event.lineno}`);
});
window.addEventListener('unhandledrejection', (event) => {
  record('rejection: ' + String(event.reason && (event.reason.stack || event.reason.message || event.reason)));
});
