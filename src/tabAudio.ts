import { ASR_SAMPLE_RATE, ASR_MAX_CHUNK_S } from "./constants";
import { splitAudioOnSilence, type AudioChunk } from "./audio";

export function canShareTab() {
    return typeof navigator.mediaDevices?.getDisplayMedia === "function" &&
        typeof AudioWorkletNode !== "undefined";
}

export async function captureTab(
    signal: AbortSignal,
    finish: AbortSignal,
    onStatus: (detail: string) => void,
    onAudio: (chunk: AudioChunk) => void,
): Promise<void> {
    const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: "browser", frameRate: 1 },
        audio: true,
    });
    const tracks = stream.getTracks();
    const stop = () => tracks.forEach(track => track.stop());
    let context: AudioContext | undefined;
    try {
        if (signal.aborted) return;
        const audio = stream.getAudioTracks()[0];
        const surface = stream.getVideoTracks()[0]?.getSettings().displaySurface;
        if (!audio || (surface && surface !== "browser")) {
            throw new Error("Choose a browser tab and turn on “Share tab audio”.");
        }
        signal.addEventListener("abort", stop, { once: true });
        context = new AudioContext({ sampleRate: ASR_SAMPLE_RATE });
        await context.resume();
        await context.audioWorklet.addModule(new URL("./pcm.worklet.js", import.meta.url));
        if (signal.aborted) return;
        const source = context.createMediaStreamSource(new MediaStream([audio]));
        const node = new AudioWorkletNode(context, "mono-capture", {
            channelCount: 1, channelCountMode: "explicit",
        });
        // The processor emits no audible output. Connecting it keeps the graph running.
        source.connect(node).connect(context.destination);
        let pending = new Float32Array(0);
        let offset = 0;
        let started = false;
        const flush = (last: boolean) => {
            if (!pending.length) return;
            const pieces = splitAudioOnSilence(pending);
            for (const piece of last ? pieces : pieces.slice(0, 1)) {
                const startS = offset / ASR_SAMPLE_RATE;
                offset += piece.audio.length;
                pending = pending.subarray(piece.audio.length);
                if (piece.audio.some(value => Math.abs(value) > 0.001)) {
                    onAudio({ audio: piece.audio, startS, endS: offset / ASR_SAMPLE_RATE });
                }
            }
        };
        const listeners = new AbortController();
        let timer: number | undefined;
        try {
            await new Promise<void>((resolve, reject) => {
                let ending = false;
                const end = () => {
                    if (ending) return;
                    ending = true;
                    stop();
                    node.port.postMessage("flush");
                    // The audio thread can suspend when the shared tab closes.
                    timer = window.setTimeout(resolve, 500);
                };
                const abort = () => resolve();
                signal.addEventListener("abort", abort, { once: true, signal: listeners.signal });
                finish.addEventListener("abort", end, { once: true, signal: listeners.signal });
                tracks.forEach(track => track.addEventListener("ended", end, { once: true, signal: listeners.signal }));
                node.onprocessorerror = () => reject(new Error("Tab audio stopped unexpectedly."));
                node.port.onmessage = ({ data }: MessageEvent<Float32Array | null>) => {
                    if (!data) {
                        window.clearTimeout(timer);
                        resolve();
                        return;
                    }
                    if (signal.aborted) return;
                    // A shared tab has no playback clock. Ignore time spent switching
                    // tabs before Play, then preserve silence between spoken passages.
                    if (!started) {
                        const first = data.findIndex(sample => Math.abs(sample) > 0.001);
                        if (first < 0) return;
                        started = true;
                        onStatus("Receiving tab audio. Text appears after about 20 seconds or when you finish.");
                        data = data.subarray(Math.max(0, first - 800));
                    }
                    const next = new Float32Array(pending.length + data.length);
                    next.set(pending);
                    next.set(data, pending.length);
                    pending = next;
                    if (pending.length > ASR_MAX_CHUNK_S * ASR_SAMPLE_RATE) flush(false);
                };
                if (finish.aborted || tracks.some(t => t.readyState === "ended")) end();
                else onStatus("Play the video from the start at normal speed. Waiting for audio…");
            });
        } finally {
            listeners.abort();
            window.clearTimeout(timer);
            node.onprocessorerror = null;
            node.port.onmessage = null;
            node.port.close();
            source.disconnect();
            node.disconnect();
        }
        if (!signal.aborted && !started) {
            throw new Error("No tab audio received. Unmute the video and share the tab with audio on.");
        }
        if (!signal.aborted) flush(true);
    } finally {
        signal.removeEventListener("abort", stop);
        stop();
        await context?.close().catch(() => undefined);
    }
}
