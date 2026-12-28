import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { findBrowser, hasFfmpeg, loadPlaywright, root } from './browser-deps.mjs'

// Real decoder smoke test: ffmpeg (or PREVIEW_MP4), playwright-core and a Chromium/Edge/Chrome.
const { chromium } = loadPlaywright()
const executablePath = findBrowser(chromium)
if (!executablePath) {
  console.error('preview-media-074: 未找到可用浏览器，请设置 ROLL_CHROME，或先运行 npx playwright-core install chromium')
  process.exit(1)
}
const file = process.env.PREVIEW_MP4
if (!file && !hasFfmpeg()) {
  console.error('preview-media-074: 需要 ffmpeg，或用 PREVIEW_MP4 指向视频文件')
  process.exit(1)
}
const data = file ? readFileSync(file) : execFileSync('ffmpeg', ['-loglevel','error',...['red','lime','blue'].flatMap(c=>['-f','lavfi','-i','color='+c+':size=320x180:rate=24:duration=4']),'-filter_complex','[0:v][1:v][2:v]concat=n=3:v=1:a=0','-c:v','libvpx','-g','96','-f','webm','pipe:1'])
const bundle = await build({
  stdin:{resolveDir:process.env.PREVIEW_ROOT || root,contents:`
    import React from 'react'
    import {createRoot} from 'react-dom/client'
    import {Preview} from './src/client/clipbay/preview.js'
    const view=createRoot(document.getElementById('app'))
    let timer
    window.move=(offset,playing,projectId='a')=>{
      clearInterval(timer)
      const start=performance.now()
      const render=()=>view.render(React.createElement(Preview,{root:'test',projectId,project:{video:{path:'a.webm'}},transport:{playing,positionSec:offset+(playing?(performance.now()-start)/1000:0)}}))
      render()
      if(playing)timer=setInterval(render,20)
    }
    move(5,false)
  `}, bundle:true,write:false,define:{'process.env.NODE_ENV':'"production"'}
})
const server=createServer((req,res)=>{
  if(!req.url.includes('/clipbay/video')) return res.end('<div id="app"></div>')
  const mime=file?'video/mp4':'video/webm'
  // Default to a sequential host response. The MP4 decoder suite separately
  // covers a normal range-capable server.
  if(process.env.NO_RANGE !== '0') {
    res.writeHead(200,{'Content-Type':mime,'Cache-Control':'no-store'})
    res.write(data.subarray(0,1024))
    return setTimeout(()=>res.end(data.subarray(1024)),160)
  }
  const [,a,b]=/bytes=(\d+)-(\d*)/.exec(req.headers.range||'')||[]
  const lo=Number(a||0),hi=Number(b||data.length-1)
  setTimeout(()=>{
    res.writeHead(a?206:200,{'Content-Type':mime,'Accept-Ranges':'bytes','Content-Length':hi-lo+1,...(a?{'Content-Range':'bytes '+lo+'-'+hi+'/'+data.length}:{})})
    res.end(data.subarray(lo,hi+1))
  },160)
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
let browser
try {
  browser=await chromium.launch({executablePath,headless:true})
  const page=await browser.newPage()
  page.on('pageerror',err=>console.error(err.message))
  await page.goto('http://127.0.0.1:'+server.address().port)
  await page.addScriptTag({content:bundle.outputFiles[0].text})
  const move=(sec,play=true)=>page.evaluate(([s,p])=>window.move(s,p),[sec,play])
  async function check(sec,playing=true){
    await page.waitForFunction(s=>{
      const v=document.querySelector('video')
      return v && !v.seeking && v.readyState>=2 && v.currentTime>=s-.09 && v.currentTime<s+1.8
    },sec,{timeout:4000})
    const sample=()=>page.evaluate(()=>{
      const v=document.querySelector('video'), c=document.createElement('canvas').getContext('2d')
      c.drawImage(v,0,0,1,1)
      return [v.currentTime,...c.getImageData(0,0,1,1).data]
    })
    const first=await sample()
    await page.waitForTimeout(330)
    const last=await sample()
    console.log(sec,playing,first,last)
    if(file) assert.ok(last.slice(1,4).some(v=>v>12) || sec===0)
    else assert.ok(last[1+Math.floor(sec/4)]>190)
    assert.ok(playing?last[0]-first[0]>.12:Math.abs(last[0]-sec)<.1)
  }
  await check(5,false)
  if (process.env.NO_RANGE !== '0' && data.length <= 96 * 1024 * 1024) {
    assert.ok(await page.evaluate(()=>document.querySelector('video').currentSrc.startsWith('blob:')))
  }
  await move(5); await check(5)
  for(const s of [9,1,0]) {await move(s);await check(s)}
  for(const s of [9,2,6,1,9]) {await move(s);await page.waitForTimeout(35)}
  await check(9)
  await move(6,false);await check(6,false)
  await move(6);await check(6)
  await page.evaluate(()=>window.move(9,true,'b'))
  await check(9)
  await move(11,false);await check(11,false)
  if(file) for(const s of [14.1,7.9,65,100,25]) {await move(s);await check(s)}
} finally {await browser?.close();server.closeAllConnections();server.close()}
