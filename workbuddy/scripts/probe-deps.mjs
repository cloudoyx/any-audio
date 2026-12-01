import { HttpsProxyAgent } from 'https-proxy-agent';
import { EdgeTTS } from 'node-edge-tts';
import * as synth from 'spessasynth_core';
const agent = new HttpsProxyAgent('http://127.0.0.1:7890');
const tts = new EdgeTTS({ voice: 'zh-CN-XiaoxiaoNeural' });
console.log(JSON.stringify({ agent: Boolean(agent), tts: typeof tts, synthKeys: Object.keys(synth).length }));
