// Offline settings interactions. Intercept every request, including job polls.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { DEFAULTS } from '../src/config.js'

const config = structuredClone(DEFAULTS)
config.ui.language = 'zh'
config.tts.edge.rate = '-12%'
const bank = config.singing.voicebank
const voices = []
const svc = { installed:false, voices:[], device:'auto', accelerator:'cpu', recommended:[
  { id:'sweet', model:'sweet-model', name:'清甜', size:'148 MB' },
  { id:'soft', model:'soft-model', name:'软萌', size:'87 MB' },
] }
const builds = await build({ stdin:{ contents:`
  import { createElement } from 'react'
  import { createRoot } from 'react-dom/client'
  import { Page } from './src/client/settings.js'
  createRoot(document.body.appendChild(document.createElement('main'))).render(createElement(Page))
`, resolveDir:process.cwd() }, bundle:true, write:false })
const executablePath = [
  process.env.ROLL_CHROME, process.env.EARS_TEST_CHROME, chromium.executablePath(),
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(p => p && existsSync(p))
if (!executablePath) {
  console.log('SKIP settings interactions: set ROLL_CHROME to a Chrome executable')
  process.exit(process.env.CI ? 1 : 0)
}
const browser = await chromium.launch({ executablePath })
try {
  const page = await browser.newPage({ viewport:{width:390,height:800} })
  page.setDefaultTimeout(4500)
  const errors = [], posts = [], active = new Map()
  let runtime = false
  let failVoices = false
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', async r => {
    const req = r.request(), url = new URL(req.url())
    if (url.pathname === '/') return r.fulfill({ contentType:'text/html', body:'<html lang="zh"><body style="font:14px Arial"></body></html>' })
    if (!url.pathname.startsWith('/api/dsh-any-audio/')) return r.abort()
    const path = url.pathname.split('any-audio/')[1]
    const body = req.postDataJSON()
    if (req.method() === 'POST') posts.push([path,body])
    const respond = json => r.fulfill({ json:{ok:true,...json} })
    if (path === 'state') return respond({config,fonts:{rows:[],available:[],directories:['D:/fonts']},tts:{
      providers:[{id:'edge',label:'Edge',voices:[config.tts.edge.voice,'zh-CN-XiaoxiaoNeural']},{id:'mimo',label:'MiMo',voices:['mimo_default']}],
    }})
    if (path === 'config') Object.assign(config,body.patch)
    if (path === 'singing/status') {
      const installed = voices.some(v=>v.name===bank)
      return respond({runtime:{installed:runtime},voicebank:{name:bank,installed},vocoder:{installed},ready:runtime && installed})
    }
    if (path === 'singing/voices') return respond(failVoices ? {ok:false,error:'voice list unavailable'} : {voices})
    if (path === 'svc/status') return respond(svc)
    if (path === 'jobs/active') return respond({job:active.get(url.searchParams.get('kind'))})
    if (path === 'singing/install' || path === 'svc/manage') {
      const id = path === 'svc/manage' ? 'svc-install' : 'singing-install'
      active.set(id,{id,cancellable:id==='svc-install',status:'running',message:'模拟安装中'})
      return respond({job:active.get(id)})
    }
    if (path === 'svc/cancel') {
      active.get(body.jobId).status='cancelled'
      return respond({job:active.get(body.jobId)})
    }
    if (path === 'jobs') {
      const id = url.searchParams.get('id')
      if (active.get(id)?.status==='cancelled') {
        active.delete(id)
        return respond({job:{id,status:'cancelled'}})
      }
      if (id === 'singing-install') runtime = true
      if (id === 'svc-install') svc.installed = true
      active.delete(id)
      return respond({job:{id,status:'done'}})
    }
    if (path === 'singing/install-zip') voices.push({name:bank,vocoderInstalled:true},{name:'Bank B',vocoderInstalled:false},{name:'Bank C',vocoderInstalled:true})
    if (path === 'sfx/packs') return respond({packs:[]})
    return respond({})
  })
  const click = name => page.getByText(name,{exact:true}).first().click()
  const visible = name => page.getByText(name,{exact:true}).first().waitFor()
  const button = name => page.getByRole('button',{name,exact:true})
  const svs = page.getByRole('button',{name:/原创路线/})
  const svcTab = page.getByRole('button',{name:/翻唱路线/})
  async function fits() {
    assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth), 'narrow panel overflow')
  }
  await page.goto('http://settings.invalid/')
  await page.addScriptTag({content:builds.outputFiles[0].text})
  await visible('音源目录')
  await visible('SoundFont')
  await visible('虚拟乐器插件')
  for (const label of ['音源','音效','配音','唱歌','耳朵','高级']) assert.equal(await button(label).count(),1)
  assert.equal(await button('混音').count(),0)
  await click('音源目录')
  await visible('D:/fonts')
  await fits()
  await click('唱歌')
  await visible('第一步：安装唱歌环境')
  await button('安装').click()
  await visible('安装中')
  await click('配音')
  await click('唱歌')
  await visible('运行环境已安装')
  const zip = page.getByPlaceholder('粘贴声库 zip 的完整路径')
  await zip.fill('D:/Downloads/绮萱.zip')
  await svcTab.click()
  await visible('使用清甜原包')
  await button('安装 CPU 版').click()
  await button('取消安装').click()
  await visible('已取消，已下载的文件会保留。')
  assert(posts.some(([p,x])=>p==='svc/cancel' && x.jobId==='svc-install'))
  await button('安装 CPU 版').click()
  await svs.click()
  assert.equal(await zip.inputValue(),'D:/Downloads/绮萱.zip')
  await button('安装 zip').click()
  await visible('已就绪')
  assert.equal(await page.getByText('第二步：下载声库包').count(),0)
  assert.equal(await page.getByText('下载绮萱').count(),0)
  assert(posts.some(([p,x])=>p==='singing/install-zip'&&x.zipPath==='D:/Downloads/绮萱.zip'))
  assert(posts.some(([p,x])=>p==='svc/manage'&&x.accelerator==='cpu'&&x.action==='install'))
  await fits()
  const bankPicker = page.locator('select:visible').nth(1)
  await bankPicker.selectOption('Bank B')
  await visible('缺少声码器')
  assert.equal(await page.getByText('第一步：安装唱歌环境').count(),0)
  assert.equal(config.singing.voicebank,'Bank B')
  await bankPicker.selectOption('Bank C')
  await visible('已就绪')
  assert.equal(config.singing.voicebank,'Bank C')
  delete voices[2].vocoderInstalled
  await click('音效')
  await click('唱歌')
  await visible('待检查')
  assert.equal(await page.getByText('缺少声码器',{exact:true}).count(),0)
  voices[2].vocoderInstalled = true
  failVoices = true
  await click('音效')
  await click('唱歌')
  await visible('检测失败')
  failVoices = false
  await button('重试').click()
  await visible('已就绪')
  await svcTab.click()
  await visible('待装声线')
  svc.voices = [{id:'sweet-model',name:'清甜',available:false}]
  await click('音效')
  await click('唱歌')
  await svcTab.click()
  await visible('文件缺失')
  await visible('文件缺失，请先移除记录再安装。')
  assert.equal(await button('移除').count(),1)
  svc.voices = svc.recommended.map(v=>({id:v.model,name:v.name,available:true}))
  await click('音效')
  await visible('安装自定义音效包')
  await fits()
  await click('唱歌')
  await svcTab.click()
  await click('添加推荐声线')
  assert.equal(await page.getByText('使用清甜原包').count(),0)
  await click('导入自定义声线')
  assert.equal(await button('导入副本').count(),0)
  await page.getByRole('checkbox').check()
  assert.equal(await button('导入副本').count(),1)
  await fits()
  await click('配音')
  assert.equal(await page.getByText('语速',{exact:true}).count(),0)
  await page.locator('select:visible').last().selectOption('zh-CN-XiaoxiaoNeural')
  await button('保存为默认配置').click()
  await visible('当前默认：Edge · zh-CN-XiaoxiaoNeural')
  assert.equal(config.tts.edge.rate,'-12%')
  await page.locator('select:visible').nth(1).selectOption('mimo')
  await page.locator('input[type=password]').fill('test-only')
  await Promise.all([page.waitForResponse(r=>r.url().endsWith('/credentials/set')),button('保存').click()])
  assert(posts.some(([p,x])=>p==='credentials/set'&&x.provider==='mimo'))
  assert(!JSON.stringify(config).includes('test-only'))
  await click('高级')
  await click('音乐与输出')
  await page.getByRole('spinbutton').first().fill('-6')
  await button('保存为默认值').click()
  await visible('已保存。显式参数仍然优先于这些默认值')
  assert.equal(config.music.peakDb,-6)
  await click('原始配置')
  assert.equal(JSON.parse(await page.locator('textarea').inputValue()).music.peakDb,-6)
  await fits()
  config.ui.language = 'en'
  await page.reload()
  await page.addScriptTag({content:builds.outputFiles[0].text})
  await click('Singing')
  await visible('Original · SVS')
  await visible('Cover · SVC')
  const englishBank = page.locator('option').filter({hasText:'Qixuan · '})
  await englishBank.first().waitFor({state:'attached'})
  assert.equal(await englishBank.count(),1)
  await fits()
  assert.deepEqual(errors,[])
  console.log('PASS: offline settings interactions, restart, voicebanks, credentials and defaults')
} finally { await browser.close() }
