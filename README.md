<div align="center">

<img src="docs/assets/hero.png" alt="AnyAudio 项目抬头图" width="100%">

[![License: MIT](https://img.shields.io/badge/license-MIT-2ea44f.svg)](https://github.com/cloudoyx/any-audio/blob/main/LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.19-339933.svg)](https://nodejs.org)
[![DSH plugin](https://img.shields.io/badge/DeepSeek%20Harness-plugin-4b6bfb.svg)](#install)
[![WorkBuddy plugin](https://img.shields.io/badge/WorkBuddy-plugin-22c55e.svg)](#install)
[![Codex plugin](https://img.shields.io/badge/Codex-plugin-8b5cf6.svg)](#install)
[![Status](https://img.shields.io/badge/status-early%20release-orange.svg)](#known-limitations)

[Hear the difference](#hear-the-difference) · [The DAW](#the-daw) · [Install](#install) · [Sound sources](#sound-sources) · [Speech TTS](#speech-tts) · [Singing](#singing) · [中文说明](https://github.com/cloudoyx/any-audio/blob/main/README.zh-CN.md)

</div>

---

AnyAudio is an audio production toolkit for AI agents. It turns a sound idea into an actual audio project: write notes and render real instruments, write lines and generate speech, drop in sound effects, arrange the structure, mix the multitrack result, then open it in the DAW to audition and fine-tune it track by track. Video soundtracks are just one use — scenes, sound design, standalone music, audiobooks, podcasts and game audio all come out of the same pipeline.

The agent keeps the creative decisions. AnyAudio supplies the tools and execution needed to turn a sound idea into a finished audio file.

<div align="center">
  <img src="docs/assets/daw.png" alt="A real project inside the DAW" width="100%">
  <sub>A real 17-track project in the DAW: dialogue, piano, strings and sound effects on their own tracks, with video preview, clip levels and reverb controls on the right</sub>
</div>

## What it solves

Models can already write code that makes sound, but it rarely sounds like an instrument, a recording, or a finished mix. AnyAudio fills that gap:

- **Real instrument timbres** — rendered from local sample banks instead of hand-written oscillators.
- **Notes land directly on the timeline** — millisecond accuracy; music, narration and effects share one clock.
- **Automatic mix balance** — tracks are placed in order with per-track gain, pan and fades; declaring a track as `narration` makes the plugin duck the other buses under the voice, and the master is peak-normalised so the whole mix does not clip. Every change can be auditioned section by section, and changed again.
- **Effects and voices** — sound effects come from an installed sound library first (a pack of real recordings, searched by name), then from online CC0 when the library has nothing, and only then from the SoundFont banks or the procedural generators; speech goes through Edge TTS, MiMo-V2.5-TTS (currently free) or DeepSeek TTS (using the account DSH is signed in with).
- **Singing** — give the agent notes and lyrics and it synthesises a vocal locally, landing on its own track in the DAW; ask for a song or a sung line and the agent calls the singing tool on its own.
- **Ears (listening analysis)** — separate vocals from accompaniment locally, transcribe timed lyrics and turn them into a singable score, analyse tempo, key and chords, and check whether a performance or the parts together match the score.

## Hear the difference

Both pairs contain identical material: one version made without the plugin, one with it. Listen first, read the numbers after.

> GitHub plays embedded videos muted by default — click the speaker icon in the player to hear the audio.

### "Fly Me to the Moon", bossa nova: arranged and adapted by the agent

The same 57.5-second bossa nova, with the same melody and structure. Version A was produced without AnyAudio by writing NumPy synthesis directly; version B was rendered by AnyAudio from local sample banks and VST3 instruments. Only the sound sources change.

| | Version A — without AnyAudio | Version B — with AnyAudio |
| --- | --- | --- |
| Peak / average level | -1.5 dBFS / -19.9 dB | -1.8 dBFS / -23.4 dB |
| Crest factor | 18.4 dB | 21.6 dB |
| Spectral centroid | 1,356 Hz | 1,633 Hz |
| Energy above 4 kHz | 6.8% | 10.7% |

<table><tr><td width="50%" valign="top"><img src="https://raw.githubusercontent.com/cloudoyx/any-audio/main/samples/music-version-a-waveform.png" width="100%"><sub>Music version A — waveform and spectrogram</sub></td><td width="50%" valign="top"><img src="https://raw.githubusercontent.com/cloudoyx/any-audio/main/samples/music-version-b-waveform.png" width="100%"><sub>Music version B — waveform and spectrogram</sub></td></tr><tr><td>https://github.com/user-attachments/assets/9f496f67-0bd7-496e-96d9-4c2ccb4a28eb</td><td>https://github.com/user-attachments/assets/cdfe916d-f6ac-44c6-a910-f0f03028b8eb</td></tr></table>

Version B uses sampled banks and VST3 instruments: it sounds more like real players, with more high-frequency detail and more dynamic headroom.

### A rainy night in five lines: speech and sound effects

The same 24-second scene, five lines of dialogue, plus rain, footsteps and a door, produced twice. Lines and timing are identical.

| | Version A — without AnyAudio | Version B — with AnyAudio |
| --- | --- | --- |
| Peak / average level | -1.5 dBFS / -27.5 dB | -1.5 dBFS / -26.1 dB |
| Crest factor | 26.0 dB | 24.6 dB |
| Spectral centroid | 5,629 Hz | 4,401 Hz |
| Energy above 4 kHz | 55.3% | 44.0% |

<table><tr><td width="50%" valign="top"><img src="https://raw.githubusercontent.com/cloudoyx/any-audio/main/samples/tts-sfx-version-a-waveform.png" width="100%"><sub>Speech and effects version A — waveform and spectrogram</sub></td><td width="50%" valign="top"><img src="https://raw.githubusercontent.com/cloudoyx/any-audio/main/samples/tts-sfx-version-b-waveform.png" width="100%"><sub>Speech and effects version B — waveform and spectrogram</sub></td></tr><tr><td>https://github.com/user-attachments/assets/c4ae1a17-d7bc-4db1-b96a-be244fd75358</td><td>https://github.com/user-attachments/assets/4fca1c9e-b373-4ab7-b18b-afe3e81ad102</td></tr></table>

Version B's voices match the emotion and pacing of the scene more closely, and its effects are more realistic and more detailed.

## The DAW

A visual workbench. Once the agent's music, voices and effects land here you can see a waveform for every track, drag clips around, change clip gain, add fades, and listen to any part of it.

A traditional DAW is built for a person, with AI as an assistant. This one is the other way round: **the agent generates and makes bulk changes, while you direct the agent and can also audition and fine-tune by hand.** A line that lands half a second late, an effect that buries the voice — fixing it by hand is far quicker than regenerating.

Person and agent share one timeline. Select a range, press "Add to conversation", and that range becomes a reference; write what you want changed after it and the agent knows exactly where you mean. The reverse works too: adjust one clip yourself until it sounds right, then have the agent apply that to the rest.

Every instrument track can also be exported as a MIDI file, one per track, ready to open in Cubase, Reaper or another workstation to be re-voiced or refined there. The whole arrangement can also be written out as a REAPER project (`.rpp`): tracks, clip positions, volume, pan and fades come along; instruments and effects do not, so you load your own once you are in REAPER.

### Continue an existing project

Ask the agent for a score summary, to shorten a bridge or to repeat a chorus without drums. Bar edits use the saved grid and available scores. Unscored audio stays in place unless explicitly included. Video stays fixed. Optional section labels and creative notes travel with the project.

Ask the agent to revise single pitches, velocities or sung lyrics, or swap one clip's material while keeping its placement and mix. Note revisions require a linked score and its renderer. Whole-track replacement saves a snapshot first.

Save pending changes and open **Versions** in the editor to name a snapshot, compare it with the current project or another snapshot, or restore it. Restore first saves your current work. Versions retain the actual audio and scores and share identical files. Back up the entire project folder.

## Install

AnyAudio runs on three hosts, DSH, WorkBuddy and Codex. Install the one you use.

### DSH

Node.js 22.19+ (22.x) or 24+ (bundled with DSH); ffmpeg is only needed for speech and for muxing video.

```bash
dsh plugin --profile desktop add dsh-any-audio
```

If DSH boots a different profile, replace `desktop` with that profile name. Restart DSH once after installing so it picks up the plugin.

On a fresh install, opening a new conversation shows a seven-step guide: welcome, install a sound source, install a sound pack, pick the narration engine, install the singing engine, install the ears, and a finish screen pointing to the clip bay. Every step can be skipped, and **Settings → AnyAudio → Advanced → Replay the guide** brings it back.

The package bundles no audio resources; they are downloaded and installed on first use. Default suggestions:

- Sound source: GeneralUser GS (general-purpose instruments, about 32 MB)
- Sound pack: BaseSFX (237 real recordings, about 161 MB)
- TTS engine: Edge (MiMo-TTS is also available, currently free)
- Singing voicebank: Qixuan (sweet female voice, about 401 MB)
- Ears: dictation and transcription models for the interface language (large downloads — safe to skip now and install later in Settings)

### WorkBuddy

1. Open WorkBuddy: Experts · Skills · Connectors → Skills → Bundles
2. Click **+**, enter `cloudoyx/any-audio-workbuddy`, submit
3. Find anyaudio and click **+** next to it to install

Update: click the **...** next to the entry holding anyaudio → Refresh

### Codex

1. Open ChatGPT desktop → **Customize → Plugins**
2. Top right **Add → Add plugin marketplace**
3. Source: `cloudoyx/any-audio-codex`, leave the rest blank, click **Add marketplace**
4. Find AnyAudio and click install
5. Restart ChatGPT

Codex ships its own Node runtime, so nothing extra has to be installed for it.

Update: repeat steps 2–3, then install again and restart.

## Quick start

Describe the work as usual while generating a video; the agent calls the plugin to render audio on its own:

> Make a 30-second ink-wash animation: a seed in a rock crevice grows into a sapling. Add a little Chinese-style music and wind, no narration.

You can adjust musical detail and mixing behaviour as you go:

> Guzheng lead, strings bed, cello on the low end; pull the music down whenever a voice comes in.

For a song, state the brief and call it directly:

> Write me a Japanese RPG battle theme, loopable, 30 to 60 seconds. Drums, electric guitar and strings.

Or have the lyrics sung:

> Sing the chorus of "Blue and White Porcelain" with Qixuan — the "the sky is clear, the rain is fine" lines.

You can even build an audiobook from scratch:

> Turn Chapter 1 of Romance of the Three Kingdoms into an audiobook — deep, rich narration, distinguishable character voices, with simple background music and effects.

Then open the **DAW** tab at the top; the audio is already laid out by track:

> Move the third line half a second later, then take 2 dB off the whole narration track.

## Sound sources

The plugin supports two kinds of sound source: **SoundFont** (`.sf2`, `.sf3`, `.dls`) and **VST3 instrument plugins**. SoundFont banks are small and simple to install; VST3 instruments sound more realistic and are more adjustable. Both kinds can be used together.

| Source | Size | License | How to get it | Notes |
| --- | --- | --- | --- | --- |
| GeneralUser GS | 32 MB | GeneralUser GS License v2.0 | One click | **SoundFont — suggested, default foundation and fallback**; the only bank guaranteed to include a drum kit |
| MuseScore General | 40 MB | MIT | Manual | **SoundFont — extra general-purpose orchestral bank**; 309 presets, fuller strings and ensembles |
| Electric Guitar Clean | 446 MB (unpacked) | CC0 1.0 | Manual | SoundFont — single-instrument electric guitar bank |
| Dexed | 8.9 MB | GPL-3.0 | Manual | VST3 — FM synthesizer, 32 presets |
| Grand Piano (Audiolatry) | 6 MB | CC BY 3.0 | Manual | VST3 — single-instrument piano |

The repository bundles no sound source. On first use, install the default GeneralUser GS as your foundation, then add other sources as you need them (custom sources such as Ample Sound are supported too).

## Sound effects

Effects come from the installed sound library; when a sound is not there the agent looks for CC0 online, and falls back to sampling a soundfont or synthesising it.

| Pack | Clips | Size | How to get it |
| --- | --- | --- | --- |
| BaseSFX | 237 | 161 MB | Manual download, local install |

Download the archive from the "Sound effects" tab in Settings or from the first-run guide, unpack it, and paste the full path of the extracted `BaseSFX` folder into "Install".

## Speech TTS

Three engines, one interface:

| Engine | Key | Notes |
| --- | --- | --- |
| **Edge TTS** (default) | Not required | Free, through Microsoft's public endpoint; needs ffmpeg to convert MP3 to WAV; may be rate-limited, in which case the plugin retries and reports a clear error. Supports rate, pitch and volume. |
| **MiMo-V2.5-TTS** (optional) | Normal Open Platform API key | More voices and styles; the key is stored in DSH credentials and only read on the host side. Currently free; register your own API key. Delivery is steered with `style`. |
| **DeepSeek TTS** (optional) | Nothing extra | Uses the DeepSeek account DSH is signed in with. Two voices only (`stella` female, `tide` male), and **no rate, pitch or volume control**; billed per character, so the account needs credit. |

MiMo and DeepSeek are both opt-in: saving a key or signing in does not switch the default engine, you choose it explicitly. MiMo's default voice `mimo_default` is resolved by the service cluster and may differ between regions; this version supports normal Open Platform keys only. DeepSeek's key is the one DSH itself signs in with — the plugin never writes or clears it, because removing it would break model access, not just narration.

## Singing

The singing tool synthesises a real vocal on this machine from notes and lyrics and drops it onto its own vocal track in the clip bay — audition it, adjust its level, regenerate any line. The agent calls it automatically on singing requests; no need to name the tool.

Lyrics can be Chinese or English. An English word is looked up whole in the voicebank's own English dictionary and sung as one syllable; a voicebank without that dictionary reports an explicit error rather than going silent.

### Installing the singing environment

1. **Install the runtime (Step 1).** Open "Settings → AnyAudio → Singing → Install singing environment" to install the runtime and vocoder.
2. **Download a voicebank archive (Step 2).** Get the official voicebank zip from GitHub, Baidu Drive or Quark Drive — all three serve the same archive.
3. **Install the voicebank (Step 3).** Back in Settings, paste the full path of the local zip and install it.

Nothing is bundled in the installation package; the first use needs a download and install.

### GPU acceleration (optional)

- Choosing the GPU asks for confirmation first, then downloads an extra ~216 MB of `onnxruntime-gpu` (CUDA/cuDNN included). The plugin measures several mirrors and picks the fastest.
- Synthesis stays on CPU while the download runs; closing Settings does not interrupt it.
- Once installed, both Auto and GPU use the graphics card, while CPU stays on the CPU. If the GPU setup is incompatible, reinstalling the singing environment restores the CPU setup.

Measured speed: a three-minute song takes about 247 s on CPU and about 28.5 s on GPU — roughly 8.7× faster.

## Known limitations

- **Project size caps** — a project is at most 15 minutes long and 20 tracks wide; going past either is an error.
- **Audio only, for now** — a video can sit in the project as a reference picture, but this version does not trim, join or transition it.
- **SoundFont and some VST3 sources** — no SFZ; sources that need a dedicated container such as Kontakt are out of scope.
- **No per-note envelope control** — attack and release come from the preset; use short notes with gaps for staccato and velocity plus expression for dynamics.
- **Chinese instruments are GM approximations** — `guzheng` maps to Koto, `dizi` to Flute, `erhu` to Fiddle; dedicated banks will do better.
- **Singing quality depends on the voicebank and tuning** — the plugin only provides the install channel, interface and usage.
- **Only the Qixuan voicebank is guaranteed** to work at a basic level; other banks are accepted through the open interface but loading and quality are not guaranteed, and need your own tuning.
- **English lyrics do not support melisma** — when one English word spans several notes, the first note goes silent and the pitch drifts; Chinese handles the same shape fine. Use one syllable per note for English for now.

## Support the project

AnyAudio is an independent open-source project. If it helps your work or your creation, you are welcome to buy me a coffee to support further development.

Any amount is appreciated.

<div align="center">
  <img src="https://raw.githubusercontent.com/cloudoyx/any-audio/main/docs/assets/wechat-donate.png" alt="WeChat Pay QR code" width="200">
  <p>WeChat Pay</p>
</div>

## License

Code is MIT, see [LICENSE](https://github.com/cloudoyx/any-audio/blob/main/LICENSE).

Sound sources and third-party components keep their own licenses, see [THIRD_PARTY_NOTICES.md](https://github.com/cloudoyx/any-audio/blob/main/THIRD_PARTY_NOTICES.md). This repository distributes no sample banks.
