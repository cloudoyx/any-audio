// 页面侧：令牌调用接口、媒体走查询串令牌、心跳检测断线、跨端口重连。
const token = document.querySelector('meta[name="anyaudio-token"]').content;
const portSpec = document.querySelector('meta[name="anyaudio-ports"]').content || '47600:10';
const [portBase, portSpan] = portSpec.split(':').map((value) => Number(value));

const linkState = document.getElementById('link-state');
const offline = document.getElementById('offline');
const offlineDetail = document.getElementById('offline-detail');
const projectTitle = document.getElementById('project-title');
const projectMeta = document.getElementById('project-meta');
const clipsEl = document.getElementById('clips');

let missed = 0;
let down = false;

function setOnline() {
  down = false;
  missed = 0;
  linkState.textContent = '已连接';
  linkState.className = 'pill ok';
  offline.hidden = true;
}

function setOffline(reason) {
  if (!down) {
    down = true;
    linkState.textContent = '已断开';
    linkState.className = 'pill bad';
    offline.hidden = false;
  }
  if (reason) offlineDetail.textContent = reason;
}

function render(project, mediaBase) {
  projectTitle.textContent = project.title;
  projectMeta.textContent = `工程 ${project.id} · 版本 ${project.version} · 更新于 ${project.updatedAt}`;
  clipsEl.replaceChildren();
  for (const clip of project.clips) {
    const li = document.createElement('li');
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = `${clip.label}　${clip.durationSec}s`;
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.preload = 'auto';
    audio.src = `${mediaBase}${clip.mediaId}?t=${encodeURIComponent(token)}`;
    li.append(label, audio);
    clipsEl.append(li);
  }
}

async function loadProject() {
  const response = await fetch('/api/project', {
    headers: { 'x-anyaudio-token': token },
    cache: 'no-store',
  });
  if (!response.ok) throw new Error(`读取工程失败：HTTP ${response.status}`);
  const body = await response.json();
  render(body.project, body.mediaBase);
}

async function heartbeat() {
  try {
    const response = await fetch('/health', { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    missed = 0;
    if (down) setOnline();
  } catch {
    missed += 1;
    if (missed >= 2) setOffline('心跳失败，本地服务可能已退出。');
  }
}

async function reconnect() {
  offlineDetail.textContent = '正在查找本地服务…';
  for (let port = portBase; port < portBase + portSpan; port += 1) {
    const url = `http://127.0.0.1:${port}`;
    try {
      await fetch(`${url}/health`, { mode: 'no-cors', cache: 'no-store' });
      window.location.href = `${url}/`;
      return;
    } catch {
      // 端口没人监听，继续试下一个
    }
  }
  offlineDetail.textContent = '没找到在跑的服务，请让 Agent 重新启动 Bridge。';
}

document.getElementById('reconnect').addEventListener('click', reconnect);
document.getElementById('reload').addEventListener('click', () => {
  loadProject().catch((err) => setOffline(err.message));
});

setInterval(heartbeat, 2000);
loadProject().catch((err) => setOffline(err.message));
