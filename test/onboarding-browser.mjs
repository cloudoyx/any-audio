// Exercise the real DSH guide with a browser-local fake host. No external traffic.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const executablePath = [process.env.ROLL_CHROME, chromium.executablePath(),
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium','/usr/bin/google-chrome',
].find(p=>p && existsSync(p))
if (!executablePath) {
  console.log('SKIP onboarding: set ROLL_CHROME to a Chrome executable')
  process.exit(process.env.CI ? 1 : 0)
}
const js = (await build({stdin:{resolveDir:process.cwd(),contents:`
  import {createRoot} from 'react-dom/client'
  import {createElement} from 'react'
  import {Guide} from './src/client/onboarding.js'
  import {setLanguage} from './src/client/i18n.js'
  setLanguage(location.hash==='#en'?'en':'zh')
  createRoot(document.getElementById('root')).render(createElement(Guide))
`},write:false,bundle:true})).outputFiles[0].text
const browser = await chromium.launch({executablePath})
try {
  const page = await browser.newPage({viewport:{width:720,height:780}})
  page.setDefaultTimeout(3500)
  const errors=[], posts=[], jobs=new Map()
  page.on('pageerror',e=>errors.push(e.message))
  let version=4, runtime=false, svcReady=false, envOnly=false, conflict=true, failSave=false, visit=0
  const bank='Qixuan', config=()=>({ui:{onboardedVersion:version},singing:{voicebank:bank},tts:{provider:'edge'}})
  await page.route('**/*', async r=>{
    const req=r.request(), u=new URL(req.url()), path=u.pathname.split('any-audio/')[1]
    if (u.pathname==='/') return r.fulfill({contentType:'text/html',body:'<body style="background:#29292d;color:white;font:13px Arial"><div id="root"></div></body>'})
    if (!path) return r.abort()
    if (path==='assets/hero.webp') return r.fulfill({body:readFileSync('src/client/assets/hero.webp'),contentType:'image/webp'})
    const body=req.postDataJSON()
    if (body) posts.push([path,body])
    const send=data=>r.fulfill({json:{ok:true,...data}})
    if (path==='state') return send({config:config(),fonts:{available:[],rows:[]},tts:{providers:[{id:'edge',label:'Edge TTS'}]}})
    if (path==='config' && failSave) {failSave=false;return r.fulfill({status:503,json:{error:'offline'}})}
    if (path==='config') {version=body.patch.ui.onboardedVersion;return send({config:config()})}
    if (path==='singing/status') return send({runtime:{installed:runtime},voicebank:{name:bank,installed:runtime},vocoder:{installed:runtime},ready:runtime})
    if (path==='singing/voices') return send({voices:runtime?[{name:bank}]:[]})
    if (path==='svc/status') return send({installed:svcReady||envOnly,voices:svcReady?[{id:'abc',available:true}]:[],
      recommended:[{id:'sweet',name:'清甜',model:'abc',size:'148 MB'},{id:'soft',name:'软萌',model:'def',size:'87 MB'}]})
    if (path==='ears/status') return send({schema:3,base:{installed:false,mb:123},
      components:['separate','score','music','transcribe','transcribe-zh'].map(id=>({id,installed:false,mb:10}))})
    if (path==='jobs/active') {
      const job=jobs.get(u.searchParams.get('kind'))
      return send({job:job?.status==='running'?job:null})
    }
    if (path==='jobs') return send({job:jobs.get(u.searchParams.get('id'))})
    if (path==='ears/cancel'||path==='svc/cancel') {
      jobs.get(body.jobId).status='cancelled'
      return send({job:jobs.get(body.jobId)})
    }
    const kind={'sources/install':'install','singing/install':'singing-install','svc/manage':'svc-install','ears/install':'ears-install'}[path]
    if (kind) {
      const job={id:kind,kind,cancellable:kind==='svc-install',status:'running',total:10,received:1}
      jobs.set(kind,job)
      if(kind==='svc-install' && conflict){conflict=false;return r.fulfill({status:409,json:{error:'busy'}})}
      return send({job})
    }
    return send({})
  })
  const open=async(lang='')=>{
    await page.goto('http://guide.invalid/?v='+version+'&visit='+(++visit)+lang)
    await page.addScriptTag({content:js})
  }
  const button=name=>page.getByRole('button',{name,exact:typeof name==='string'})
  const click=name=>button(name).click()
  const dialog=page.getByRole('dialog')
  const next=()=>click('下一步')
  const show=s=>page.getByText(s,{exact:true}).waitFor()
  const replay=()=>page.evaluate(()=>window.dispatchEvent(new CustomEvent('anyaudio:onboarding-reset')))
  const finish=async name=>{
    await Promise.all([page.waitForResponse(r=>r.url().endsWith('/config')),click(name)])
    await dialog.waitFor({state:'hidden'})
    assert.equal(version,5)
  }
  await open()
  await show('1 / 7')
  const frame=await dialog.boundingBox(), pos=await button('下一步').boundingBox()
  assert.equal(frame.height,460)
  async function check(n) {
    await show(n+' / 7')
    assert.deepEqual(await dialog.boundingBox(),frame)
    assert.deepEqual(await button(n===7?'开始使用':'下一步').boundingBox(),pos)
    assert(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth))
  }
  await next();await check(2);await click('官方下载安装')
  await next();await check(3);await next();await check(4);await next();await check(5)
  await click('安装唱歌环境')
  await click(/翻唱路线/)
  await page.getByTitle('换声环境').selectOption('cuda')
  await page.getByTitle('搭配声线').selectOption('soft')
  await click('安装环境和声线')
  await check(5)
  await next();await check(6)
  await page.getByRole('checkbox').first().waitFor()
  assert.equal(await page.getByRole('checkbox').count(),5)
  assert(await button('安装所选').isDisabled())
  await page.getByRole('checkbox').first().check()
  await show('预计下载 133 MB')
  await click('安装所选')
  await click('取消安装')
  await show('已取消，已下载的文件会保留。')
  await click('安装所选')
  await next();await check(7)
  await page.getByText(/后台安装中：音源.*SVS.*SVC.*耳朵/).waitFor()
  assert.deepEqual(posts.find(([p])=>p==='svc/manage')[1],{action:'setup',accelerator:'cuda',voice:'soft'})
  assert.deepEqual(posts.find(([p])=>p==='ears/install')[1].items,['base','separate'])
  await finish('开始使用')
  await open()
  await page.waitForTimeout(200)
  assert.equal(await dialog.count(),0)
  await replay()
  for(let i=1;i<=4;i++)await next()
  await click(/翻唱路线/)
  await show('后台安装中，可直接进入下一步。 10%')
  const task=jobs.get('svc-install')
  await finish('跳过引导')
  task.status='error';task.error='offline'
  await replay()
  for(let i=1;i<=4;i++)await next()
  await click(/翻唱路线/)
  await show('offline')
  await Promise.all([page.waitForResponse(r=>r.url().endsWith('/svc/manage')),click('重试')])
  svcReady=true
  jobs.get('svc-install').status='done'
  await page.getByText(/在剪辑台的主唱轨道头/).waitFor()
  await finish('跳过引导')
  jobs.clear()
  runtime=true
  version=0
  svcReady=false
  await open()
  for(let i=1;i<=4;i++)await next()
  await click(/翻唱路线/)
  await page.getByTitle('搭配声线').selectOption({label:'暂不安装声线'})
  await Promise.all([page.waitForResponse(r=>r.url().endsWith('/svc/manage')),click('安装换声环境')])
  assert.equal(posts.filter(([p])=>p==='svc/manage').at(-1)[1].voice,'')
  await Promise.all([page.waitForResponse(r=>r.url().endsWith('/svc/cancel')),click('取消安装')])
  assert.equal(jobs.get('svc-install').status,'cancelled')
  await Promise.all([page.waitForResponse(r=>r.url().endsWith('/svc/manage')),click('安装换声环境')])
  envOnly=true
  jobs.get('svc-install').status='done'
  await page.getByTitle('搭配声线').waitFor()
  assert.equal(await page.getByTitle('搭配声线').inputValue(),'')
  assert.equal(await button('安装声线').count(),0)
  failSave=true
  await Promise.all([page.waitForResponse(r=>r.url().endsWith('/config')&&r.ok()),click('跳过引导')])
  assert.equal(version,5)
  version=0
  await page.setViewportSize({width:360,height:400})
  await open()
  await show('1 / 7')
  const fixed=await button('下一步').boundingBox()
  for(let i=1;i<7;i++){
    await page.mouse.click(fixed.x+10,fixed.y+10)
    await show((i+1)+' / 7')
    assert.deepEqual(await button(i===6?'开始使用':'下一步').boundingBox(),fixed)
    if(i===4)assert.equal(await button('百度网盘').count(),0)
  }
  await finish('开始使用')
  version=4
  await open('#en')
  await show('Welcome')
  for(let i=1;i<=4;i++)await click('Next')
  await show('Cover · SVC')
  await click('Next');await show('6 / 7')
  await click('Next');await show('7 / 7')
  await Promise.all([page.waitForResponse(r=>r.url().endsWith('/config')), page.keyboard.press('Escape')])
  assert.equal(version,5)
  assert.deepEqual(errors,[])
  console.log('PASS: guide upgrade, parallel jobs, cancellation, replay, retry, sizing, English, skip and Escape')
} finally { await browser.close() }
