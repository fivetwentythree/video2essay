# Video to essay

Read YouTube captions in an essay layout, with synchronized highlighting and word seeking. No AI, API keys, or application server are required.

**Live site:** https://fivetwentythree.github.io/video2essay/

The interface is inspired by [Aiden Bai's Video to Essay](https://www.aidenybai.com/video2essay), and uses his [fast-justify](https://github.com/aidenybai/fast-justify) library for typesetting. This is an independent implementation.

## Local development

Use Node.js 22 and npm:

```sh
npm ci
npm run dev
```

```sh
npm test
npm run build
```

The production build is written to `dist/`.

## Hosting

GitHub Actions tests, builds, and deploys the site to GitHub Pages whenever `main` is updated. A deployment can also be started manually from the Actions tab. The repository's Pages publishing source must be set to **GitHub Actions**.

Vite uses relative asset paths so the site works under the repository's `/video2essay/` path. Video links use `?v=VIDEO_ID`, which supports refreshing and sharing on static hosting.

## Captions & optional in-browser transcription

Captions are fetched in the browser from public third-party providers and cached locally in IndexedDB. Provider availability and rate limits can affect automatic fetching. Local `.vtt` and `.srt` uploads are supported when captions cannot be fetched, and can also be used in the standalone reader. Text cleanup and paragraph breaking use deterministic rules.

Optionally, you can run local speech-to-text entirely inside the browser via [`@huggingface/transformers`](https://huggingface.co/docs/transformers.js) (`onnx-community/moonshine-tiny-ONNX`, configured via `ASR_MODEL_ID` in `src/constants.ts`) using WebGPU with automatic WASM fallback — either to progressively enhance existing YouTube captions or to transcribe captionless videos. Automatic transcription needs a downloadable audio stream. Public mirrors can deny access even when YouTube playback works. Finished automatic transcripts are cached in IndexedDB.

If audio downloads fail, choose **Transcribe a YouTube tab** in desktop Chrome or Edge. Open the video in a separate tab, pause at the beginning, then use **Share tab audio** and select that tab with audio enabled. Play at normal speed and stop sharing at the end. The browser requires screen sharing permission, but the app reads only the audio track and processes it locally. The first speech segment appears after about 20 seconds plus model loading time. Use **Finish** for shorter clips or **Cancel** to restore the previous captions.

Tab transcripts last for the current visit. Playback pauses, ads, seeking, and leading silence can shift the estimated timings. Moonshine Tiny is intended for English speech.
