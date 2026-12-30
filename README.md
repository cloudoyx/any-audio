<div align="center">

<img src="docs/assets/hero.png" alt="AnyAudio" width="100%">

[![License: MIT](https://img.shields.io/badge/license-MIT-2ea44f.svg)](https://github.com/cloudoyx/any-audio/blob/main/LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.19-339933.svg)](https://nodejs.org)
[![DSH plugin](https://img.shields.io/badge/DeepSeek%20Harness-plugin-4b6bfb.svg)](#install)
[![WorkBuddy plugin](https://img.shields.io/badge/WorkBuddy-plugin-22c55e.svg)](#install)
[![Codex plugin](https://img.shields.io/badge/Codex-plugin-8b5cf6.svg)](#install)
[![Status](https://img.shields.io/badge/status-early%20release-orange.svg)](#known-limitations)

[Hear the difference](#hear-the-difference) · [The DAW](#the-daw) · [Install](#install) · [Sound sources](#sound-sources) · [Speech TTS](#speech-tts) · [Singing](#singing) · [Ears](#ears) · [中文说明](https://github.com/cloudoyx/any-audio/blob/main/README.zh-CN.md)

</div>

---

AnyAudio is an open-source audio production toolkit for agents. **The agent writes and arranges. You make the creative decisions and direct the agent.** Export audio, MIDI or a DAW project for further editing.

## Hear the difference

### Original songs and covers

| Blue and White Porcelain (青花瓷) | Wishing Us a Long Life (但愿人长久) |
| --- | --- |
| **Singing synthesis · SVS** — Qixuan | **Voice conversion · SVC** — 大肥鱼·清甜 |
| A vocal synthesized from lyrics and notes, heard in the final mix. | The backing track stays in place. The new voice follows the original singer’s phrasing, turns and breaths. |

<table><tr><td width="50%">Blue and White Porcelain · SVS</td><td width="50%">Wishing Us a Long Life · SVC</td></tr><tr><td>https://github.com/user-attachments/assets/2f3e2daf-07ce-41c5-802b-4348176f709f</td><td>https://github.com/user-attachments/assets/229634b3-67d4-441b-ad68-227ef29eb8c6</td></tr></table>

### Performance and arrangement · Fly Me to the Moon

The same 57.5-second bossa nova, with the same melody and structure. Version A was produced without AnyAudio by writing NumPy synthesis directly; version B was rendered by AnyAudio from local sample banks and VST3 instruments. Only the sound sources change.

<table><tr><td width="50%">A · Without AnyAudio</td><td width="50%">B · With AnyAudio</td></tr><tr><td>https://github.com/user-attachments/assets/9f496f67-0bd7-496e-96d9-4c2ccb4a28eb</td><td>https://github.com/user-attachments/assets/5298e3c9-1c9e-4acb-a734-089b0f1076d9</td></tr></table>

Version B uses sampled banks and VST3 instruments: it sounds more like real players, with more high-frequency detail and more dynamic headroom.

<details>
<summary>Waveforms, spectra and measurements</summary>

<table><tr><td width="50%" valign="top"><img src="samples/music-a.svg" width="100%"><sub>Music A — waveform and spectrum</sub></td><td width="50%" valign="top"><img src="samples/music-b.svg" width="100%"><sub>Music B — waveform and spectrum</sub></td></tr></table>

| | Version A — without AnyAudio | Version B — with AnyAudio |
| --- | --- | --- |
| Peak / average level | -1.5 dBFS / -19.9 dB | -1.8 dBFS / -23.4 dB |
| Crest factor | 18.4 dB | 21.6 dB |
| Spectral centroid | 1,356 Hz | 1,633 Hz |
| Energy above 4 kHz | 6.8% | 10.7% |

</details>

### Audio drama · dialogue and sound effects

The same 24-second scene, five lines of dialogue, plus rain, footsteps and a door, produced twice. Lines and timing are identical.

<table><tr><td width="50%">A · Without AnyAudio</td><td width="50%">B · With AnyAudio</td></tr><tr><td>https://github.com/user-attachments/assets/c4ae1a17-d7bc-4db1-b96a-be244fd75358</td><td>https://github.com/user-attachments/assets/4fca1c9e-b373-4ab7-b18b-afe3e81ad102</td></tr></table>

Version B's voices match the emotion and pacing of the scene more closely, and its effects are more realistic and more detailed.

<details>
<summary>Waveforms, spectra and measurements</summary>

<table><tr><td width="50%" valign="top"><img src="samples/drama-a.svg" width="100%"><sub>Drama A — waveform and spectrum</sub></td><td width="50%" valign="top"><img src="samples/drama-b.svg" width="100%"><sub>Drama B — waveform and spectrum</sub></td></tr></table>

| | Version A — without AnyAudio | Version B — with AnyAudio |
| --- | --- | --- |
| Peak / average level | -1.5 dBFS / -27.5 dB | -1.5 dBFS / -26.1 dB |
| Crest factor | 26.0 dB | 24.6 dB |
| Spectral centroid | 5,629 Hz | 4,401 Hz |
| Energy above 4 kHz | 55.3% | 44.0% |

</details>

## The DAW

You and the agent share a timeline. Select a clip and choose **Add to conversation** to request an edit, or adjust one clip yourself and ask the agent to match the others.

<img src="docs/assets/daw.png" alt="A 17-track AnyAudio project" width="100%">

<sub>Dialogue, piano, strings and sound effects on separate tracks, with a synchronized video preview.</sub>

<details>
<summary>Timeline, media bin and video preview</summary>

Drag recordings and effects into place against the picture. Zoom in for dialogue, show the beat grid for music, or reduce track height to compare entrances across the arrangement.

</details>

<details>
<summary>Clip effects, volume and pan envelopes</summary>

Add echo to a single line. Draw volume and pan curves to move footsteps across the room, or process several tracks together on a bus.

</details>

<details>
<summary>Sections, notes and vocals</summary>

With a score and beat grid, ask the agent to shorten a bridge or repeat a chorus. Edit notes and lyrics in the score editor, or audition a different voice for a single phrase in the conversion editor.

</details>

<details>
<summary>Compare and restore versions</summary>

Save a named version before trying a new idea. Restoring a version first saves the current state. Keep the entire project folder when backing up scores and audio.

</details>

<details>
<summary>Export audio, MIDI and REAPER projects</summary>

Export the mix as audio or each instrument track as MIDI. REAPER projects (.rpp) carry track layout, clip positions, gain, pan and fades. Load instruments and effects separately in REAPER.

</details>

## Install

Choose your host. Install sound libraries and models as needed.

<details>
<summary>DSH setup</summary>

Node.js 22.19+ (22.x) or 24+ (bundled with DSH); speech, transcoding and video muxing use ffmpeg.

```bash
dsh plugin --profile desktop add dsh-any-audio
```

If DSH boots a different profile, replace `desktop` with that profile name. Restart DSH once after installing so it picks up the plugin.

On a fresh install, opening a new conversation shows a seven-step guide: welcome, install a sound source, install a sound pack, pick the narration engine, install the singing engine, install the ears, and a finish screen pointing to the clip bay. Every step can be skipped, and **Settings → AnyAudio → Advanced → Replay the guide** brings it back.

The package bundles no audio resources; they are downloaded and installed on first use. Default suggestions:

- Sound source: GeneralUser GS (general-purpose instruments, about 32 MB)
- Sound pack: BaseSFX (237 real recordings, about 161 MB)
- TTS engine: Edge (MiMo-TTS is also available)
- Singing: Qixuan for synthesis or 大肥鱼·清甜 / 大肥鱼·软萌 for conversion. Install either or both.
- Ears: dictation and transcription models for the interface language (large downloads — safe to skip now and install later in Settings)

</details>

<details>
<summary>WorkBuddy setup</summary>

1. Open WorkBuddy: Experts · Skills · Connectors → Skills → Bundles
2. Click **+**, enter `cloudoyx/any-audio-workbuddy`, submit
3. Find anyaudio and click **+** next to it to install

Update: click the **...** next to the entry holding anyaudio → Refresh

</details>

<details>
<summary>Codex setup</summary>

1. Open ChatGPT desktop → **Customize → Plugins**
2. Top right **Add → Add plugin marketplace**
3. Source: `cloudoyx/any-audio-codex`, leave the rest blank, click **Add marketplace**
4. Find AnyAudio and click install
5. Restart ChatGPT

Codex ships its own Node runtime, so nothing extra has to be installed for it.

Update: repeat steps 2–3, then install again and restart.

</details>

## Quick start

> Write a two-minute children’s song about brushing your teeth. Have Qixuan sing it and add harmony in the chorus.

> Switch the lead to 大肥鱼·软萌. Keep the backing track and harmonies.

Describe the work as usual while generating a video; the agent calls the plugin to render audio on its own:

> Make a 30-second ink-wash animation: a seed in a rock crevice grows into a sapling. Add a little Chinese-style music and wind, no narration.

You can adjust musical detail and mixing behaviour as you go:

> Guzheng lead, strings bed, cello on the low end; pull the music down whenever a voice comes in.

For a song, state the brief and call it directly:

> Write me a Japanese RPG battle theme, loopable, 30 to 60 seconds. Drums, electric guitar and strings.

Or have the lyrics sung:

> Write a new vocal melody for the chorus and have Qixuan sing it.

You can even build an audiobook from scratch:

> Turn Chapter 1 of Romance of the Three Kingdoms into an audiobook — deep, rich narration, distinguishable character voices, with simple background music and effects.

Then open the **DAW** tab at the top; the audio is already laid out by track:

> Move the third line half a second later, then take 2 dB off the whole narration track.

**For agents** — Read the host’s AnyAudio skill and check available resources. Listing voicebanks and conversion voices requires no project. Inspect existing tracks and clips before changing the requested section.

## Sound sources

The plugin supports two kinds of sound source: **SoundFont** (`.sf2`, `.sf3`, `.dls`) and **VST3 instrument plugins**. SoundFont banks are small and simple to install; VST3 instruments sound more realistic and are more adjustable. Both kinds can be used together.

<details>
<summary>Recommended instruments and custom sources</summary>

| Source | Size | License | How to get it | Notes |
| --- | --- | --- | --- | --- |
| GeneralUser GS | 32 MB | GeneralUser GS License v2.0 | One click | **SoundFont — suggested, default foundation and fallback**; the only bank guaranteed to include a drum kit |
| MuseScore General | 40 MB | MIT | Manual | **SoundFont — extra general-purpose orchestral bank**; 309 presets, fuller strings and ensembles |
| Electric Guitar Clean | 446 MB (unpacked) | CC0 1.0 | Manual | SoundFont — single-instrument electric guitar bank |
| Dexed | 8.9 MB | GPL-3.0 | Manual | VST3 — FM synthesizer, 32 presets |
| Grand Piano (Audiolatry) | 6 MB | CC BY 3.0 | Manual | VST3 — single-instrument piano |

The repository bundles no sound source. On first use, install the default GeneralUser GS as your foundation, then add other sources as you need them (custom sources such as Ample Sound are supported too).

</details>

## Sound effects

BaseSFX includes 237 field recordings. You can also install your own sound packs.

<details>
<summary>Install BaseSFX and find sounds</summary>

Effects come from the installed sound library; when a sound is not there the agent looks for CC0 online, and falls back to sampling a soundfont or synthesising it.

| Pack | Clips | Size | How to get it |
| --- | --- | --- | --- |
| BaseSFX | 237 | 161 MB | Manual download, local install |

Download the archive from the "Sound effects" tab in Settings or from the first-run guide, unpack it, and paste the full path of the extracted `BaseSFX` folder into "Install".

</details>

## Speech TTS

Use different voices for narration and dialogue. Edge TTS is the default. MiMo is optional. DeepSeek TTS uses your DSH account and is available in DSH.

<details>
<summary>Compare voices and account requirements</summary>

| Engine | Key | Notes |
| --- | --- | --- |
| **Edge TTS** (default) | Not required | Free, through Microsoft's public endpoint; needs ffmpeg to convert MP3 to WAV; may be rate-limited, in which case the plugin retries and reports a clear error. Supports rate, pitch and volume. |
| **MiMo-V2.5-TTS** (optional) | Normal Open Platform API key | More voices and styles; the key is stored in DSH credentials and only read on the host side. Check provider pricing when registering your API key. Delivery is steered with `style`. |
| **DeepSeek TTS** (optional) | Nothing extra | Uses the DeepSeek account DSH is signed in with. Two voices only (`stella` female, `tide` male), and **no rate, pitch or volume control**; billed per character, so the account needs credit. |

MiMo and DeepSeek are both opt-in: saving a key or signing in does not switch the default engine, you choose it explicitly. MiMo's default voice `mimo_default` is resolved by the service cluster and may differ between regions; this version supports normal Open Platform keys only. DeepSeek's key is the one DSH itself signs in with — the plugin never writes or clears it, because removing it would break model access, not just narration.

</details>

## Singing

- **SVS** sings notes and lyrics from a score. Write a lead part, revise lyrics or add harmonies with Qixuan.
- **SVC** changes the voice of an existing performance. Convert one phrase or give a synthesized lead a different voice.

<details>
<summary>SVS · Qixuan setup and optional GPU acceleration</summary>

SVS synthesises a vocal on this machine from notes and lyrics and drops it onto its own vocal track in the clip bay — audition it, adjust its level, regenerate any line. The agent calls it automatically on singing requests; no need to name the tool.

Lyrics can be Chinese or English. An English word is looked up whole in the voicebank's own English dictionary and sung as one syllable; a voicebank without that dictionary reports an explicit error rather than going silent.

### Installing the singing environment

1. **Install the runtime (Step 1).** Select the SVS route under Settings → AnyAudio → Singing and install the runtime and vocoder.
2. **Download a voicebank archive (Step 2).** Get the official voicebank zip from GitHub, Baidu Drive or Quark Drive — all three serve the same archive.
3. **Install the voicebank (Step 3).** Back in Settings, paste the full path of the local zip and install it.

Nothing is bundled in the installation package; the first use needs a download and install.

### GPU acceleration (optional)

- Choosing the GPU asks for confirmation first, then downloads an extra ~216 MB of `onnxruntime-gpu` (CUDA/cuDNN included). The plugin measures several mirrors and picks the fastest.
- Synthesis stays on CPU while the download runs; closing Settings does not interrupt it.
- Once installed, both Auto and GPU use the graphics card, while CPU stays on the CPU. If the GPU setup is incompatible, reinstalling the singing environment restores the CPU setup.

Measured speed: a three-minute song takes about 247 s on CPU and about 28.5 s on GPU — roughly 8.7× faster.

</details>

<details>
<summary>SVC · Install and audition a voice</summary>

Install the conversion environment in Singing settings. CPU is supported. Add 大肥鱼·清甜 or 大肥鱼·软萌, or import a trusted RVC model and matching index. Start from an isolated vocal, preview the change on the track and apply it when ready. High notes, overlapping voices and backing bleed can affect the result. See [third-party notices](THIRD_PARTY_NOTICES.md).

</details>

## Ears

Check recordings, detect beats, keys and chords, isolate vocals, transcribe timed lyrics and compare a performance with its score locally.

## Mixing

Align music, speech and effects to the millisecond. Adjust gain, pan and fades, mark narration for automatic ducking and normalize the master peak.

## Known limitations

- **Project size caps** — a project is at most 15 minutes long and 20 tracks wide; going past either is an error.
- **No video editing** — add video as a visual reference. Trimming, joining and transitions apply to audio only.
- **SoundFont and some VST3 sources** — no SFZ; sources that need a dedicated container such as Kontakt are out of scope.
- **No per-note envelope control** — attack and release come from the preset; use short notes with gaps for staccato and velocity plus expression for dynamics.
- **Chinese instruments are GM approximations** — `guzheng` maps to Koto, `dizi` to Flute, `erhu` to Fiddle; dedicated banks will do better.
- **Singing quality depends on the voicebank and tuning** — the plugin only provides the install channel, interface and usage.
- **Qixuan is the only SVS bank verified** to work at a basic level; other banks are accepted through the open interface but loading and quality are not guaranteed, and need your own tuning.
- **English SVS lyrics do not support melisma** — when one English word spans several notes, the first note goes silent and the pitch drifts; Chinese handles the same shape fine. Use one syllable per note for English for now.

## Support the project

AnyAudio is an independent open-source project. If it helps you create something you love, [star the project](https://github.com/cloudoyx/any-audio) or buy me a coffee to support further development.

Any amount is appreciated.

<div align="center">
  <img src="docs/assets/wechat-donate.png" alt="WeChat Pay QR code" width="200">
  <p>WeChat Pay</p>
</div>

## License

Code is MIT, see [LICENSE](https://github.com/cloudoyx/any-audio/blob/main/LICENSE).

Instruments, voicebanks, conversion models and third-party components keep their own licenses, see [THIRD_PARTY_NOTICES.md](https://github.com/cloudoyx/any-audio/blob/main/THIRD_PARTY_NOTICES.md). This repository distributes no sample banks.
