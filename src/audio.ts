import {
    ASR_AUDIO_FETCH_TIMEOUT_MS,
    ASR_MAX_CHUNK_S,
    ASR_MIN_CHUNK_S,
    ASR_SAMPLE_RATE,
    ASR_SILENCE_WINDOW_MS,
    ASR_TARGET_CHUNK_S,
    TRANSCRIPT_BACKUP_TIMEOUT_MS,
    TRANSCRIPT_MIRROR_MAX_ATTEMPTS,
} from "./constants";
import { getInvidiousOrigins, getPipedOrigins } from "./transcript";

export interface AudioChunk {
    startS: number;
    endS: number;
    audio: Float32Array;
}

export interface AudioStreamCandidate {
    url: string;
    bitrate: number;
    mimeType: string;
}

const PREFERRED_AUDIO_MIME_HINTS = [
    "audio/mp4",
    "audio/m4a",
    "audio/webm",
    "audio/ogg",
    "audio/mpeg",
    "audio/wav",
    "audio/aac",
] as const;

function createTimeoutSignal(parent: AbortSignal, timeoutMs: number) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    const onParentAbort = () => controller.abort();
    if (parent.aborted) {
        controller.abort();
    } else {
        parent.addEventListener("abort", onParentAbort, { once: true });
    }
    controller.signal.addEventListener(
        "abort",
        () => {
            window.clearTimeout(timer);
            parent.removeEventListener("abort", onParentAbort);
        },
        { once: true },
    );
    return {
        signal: controller.signal,
        dispose: () => controller.abort(),
    };
}

function isHttpUrl(raw: string): boolean {
    if (!raw) {
        return false;
    }
    if (!URL.canParse(raw)) {
        return false;
    }
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:";
}

function isPreferredAudioMime(mimeType: string): boolean {
    const mime = mimeType.toLowerCase();
    return PREFERRED_AUDIO_MIME_HINTS.some((hint) => mime.includes(hint));
}

export function selectBestAudioStream(
    candidates: readonly AudioStreamCandidate[],
): AudioStreamCandidate | null {
    const eligible: AudioStreamCandidate[] = [];
    for (const candidate of candidates) {
        if (typeof candidate.url !== "string") {
            continue;
        }
        const url = candidate.url.trim();
        if (!isHttpUrl(url)) {
            continue;
        }
        if (!Number.isFinite(candidate.bitrate) || candidate.bitrate <= 0) {
            continue;
        }
        const mimeType =
            typeof candidate.mimeType === "string" ? candidate.mimeType : "";
        if (mimeType.toLowerCase().startsWith("video/")) {
            continue;
        }
        eligible.push({ url, bitrate: candidate.bitrate, mimeType });
    }
    const preferred = eligible.filter((candidate) =>
        isPreferredAudioMime(candidate.mimeType),
    );
    const pool = preferred.length > 0 ? preferred : eligible;
    let best: AudioStreamCandidate | null = null;
    for (const candidate of pool) {
        if (best === null || candidate.bitrate < best.bitrate) {
            best = candidate;
        }
    }
    return best;
}

export function selectPipedAudioStream(
    payload: unknown,
): AudioStreamCandidate | null {
    if (typeof payload !== "object" || payload === null) {
        return null;
    }
    const streams = Reflect.get(payload, "audioStreams");
    if (!Array.isArray(streams)) {
        return null;
    }
    const candidates: AudioStreamCandidate[] = [];
    for (const item of streams) {
        if (typeof item !== "object" || item === null) {
            continue;
        }
        const url = Reflect.get(item, "url");
        const bitrate = Reflect.get(item, "bitrate");
        const rawMimeType = Reflect.get(item, "mimeType");
        if (typeof url !== "string" || typeof bitrate !== "number") {
            continue;
        }
        candidates.push({
            url,
            bitrate,
            mimeType: typeof rawMimeType === "string" ? rawMimeType : "",
        });
    }
    return selectBestAudioStream(candidates);
}

export function selectInvidiousAudioStream(
    payload: unknown,
    origin: string,
    videoId: string,
): AudioStreamCandidate | null {
    if (typeof payload !== "object" || payload === null) {
        return null;
    }
    const formats = Reflect.get(payload, "adaptiveFormats");
    if (!Array.isArray(formats)) {
        return null;
    }
    const candidates: AudioStreamCandidate[] = [];
    for (const item of formats) {
        if (typeof item !== "object" || item === null) {
            continue;
        }
        const type = Reflect.get(item, "type");
        if (typeof type !== "string" || !type.startsWith("audio/")) {
            continue;
        }
        const rawBitrate = Reflect.get(item, "bitrate");
        const bitrate =
            typeof rawBitrate === "number"
                ? rawBitrate
                : typeof rawBitrate === "string"
                  ? Number.parseFloat(rawBitrate)
                  : Number.NaN;
        if (!Number.isFinite(bitrate)) {
            continue;
        }
        const itag = Reflect.get(item, "itag");
        let url: string | null = null;
        if (typeof itag === "string" || typeof itag === "number") {
            const base = origin.replace(/\/$/, "");
            const query = `id=${encodeURIComponent(videoId)}`;
            const itagParam = `itag=${encodeURIComponent(String(itag))}`;
            url = `${base}/latest_version?${query}&${itagParam}&local=true`;
        } else {
            const rawUrl = Reflect.get(item, "url");
            if (
                typeof rawUrl === "string" &&
                URL.canParse(origin) &&
                URL.canParse(rawUrl, origin)
            ) {
                const resolved = new URL(rawUrl, origin);
                if (
                    resolved.protocol === "http:" ||
                    resolved.protocol === "https:"
                ) {
                    url = resolved.toString();
                }
            }
        }
        if (!url) {
            continue;
        }
        candidates.push({ url, bitrate, mimeType: type });
    }
    return selectBestAudioStream(candidates);
}

export function splitAudioOnSilence(
    pcm: Float32Array,
    sampleRate = ASR_SAMPLE_RATE,
): AudioChunk[] {
    if (pcm.length === 0) {
        return [];
    }
    const totalS = pcm.length / sampleRate;
    if (totalS <= ASR_MAX_CHUNK_S) {
        return [{ startS: 0, endS: totalS, audio: pcm.slice() }];
    }
    const windowSamples = Math.max(
        1,
        Math.round((sampleRate * ASR_SILENCE_WINDOW_MS) / 1000),
    );
    const windowCount = Math.ceil(pcm.length / windowSamples);
    const energies = new Float64Array(windowCount);
    for (let windowIdx = 0; windowIdx < windowCount; windowIdx++) {
        const windowStart = windowIdx * windowSamples;
        const windowEnd = Math.min(windowStart + windowSamples, pcm.length);
        let sumSquares = 0;
        for (let i = windowStart; i < windowEnd; i++) {
            const sample = pcm[i] ?? 0;
            sumSquares += sample * sample;
        }
        const length = windowEnd - windowStart;
        energies[windowIdx] = length > 0 ? Math.sqrt(sumSquares / length) : 0;
    }
    const minSamples = Math.round(ASR_MIN_CHUNK_S * sampleRate);
    const maxSamples = Math.round(ASR_MAX_CHUNK_S * sampleRate);
    const minTailSamples = Math.round(2 * sampleRate);
    const chunks: AudioChunk[] = [];
    let startSample = 0;
    while (startSample < pcm.length) {
        const remainingSamples = pcm.length - startSample;
        if (remainingSamples <= maxSamples) {
            chunks.push({
                startS: startSample / sampleRate,
                endS: pcm.length / sampleRate,
                audio: pcm.slice(startSample, pcm.length),
            });
            break;
        }
        const searchMin = startSample + minSamples;
        let searchMax = Math.min(startSample + maxSamples, pcm.length - 1);
        if (remainingSamples <= maxSamples + minTailSamples) {
            searchMax = Math.min(searchMax, pcm.length - minTailSamples);
            if (searchMax < searchMin) {
                searchMax = searchMin;
            }
        }
        const minWindowIdx = Math.max(
            0,
            Math.floor(searchMin / windowSamples),
        );
        const maxWindowIdx = Math.min(
            windowCount - 1,
            Math.floor(searchMax / windowSamples),
        );
        let cutSample = -1;
        let bestScore = Infinity;
        for (let idx = minWindowIdx; idx <= maxWindowIdx; idx++) {
            const center = idx * windowSamples + Math.floor(windowSamples / 2);
            const cut = Math.min(Math.max(center, searchMin), searchMax);
            if (cut <= startSample) {
                continue;
            }
            const chunkDurationS = (cut - startSample) / sampleRate;
            const distanceFraction =
                Math.abs(chunkDurationS - ASR_TARGET_CHUNK_S) /
                (ASR_MAX_CHUNK_S - ASR_MIN_CHUNK_S);
            const rms = energies[idx] ?? 0;
            const score =
                rms * (1 + 0.35 * distanceFraction) + 1e-6 * distanceFraction;
            if (score < bestScore) {
                bestScore = score;
                cutSample = cut;
            }
        }
        if (cutSample <= startSample) {
            cutSample = searchMax;
        }
        chunks.push({
            startS: startSample / sampleRate,
            endS: cutSample / sampleRate,
            audio: pcm.slice(startSample, cutSample),
        });
        startSample = cutSample;
    }
    return chunks;
}

async function fetchAudioBuffer(
    url: string,
    timeoutMs: number,
    signal: AbortSignal,
): Promise<ArrayBuffer> {
    const timeout = createTimeoutSignal(signal, timeoutMs);
    try {
        const res = await fetch(url, { signal: timeout.signal });
        if (!res.ok || /text\/|application\/json/i.test(res.headers.get("content-type") ?? "")) {
            throw new Error("Audio download failed.");
        }
        const buffer = await res.arrayBuffer();
        if (buffer.byteLength === 0) {
            throw new Error("Audio download was empty.");
        }
        return buffer;
    } finally {
        timeout.dispose();
    }
}

async function fetchPipedAudioFromMirror(
    origin: string,
    videoId: string,
    signal: AbortSignal,
): Promise<ArrayBuffer | null> {
    const timeout = createTimeoutSignal(signal, TRANSCRIPT_BACKUP_TIMEOUT_MS);
    try {
        const res = await fetch(`${origin}/streams/${videoId}`, {
            signal: timeout.signal,
        });
        if (!res.ok) {
            return null;
        }
        const data: unknown = await res.json().catch(() => null);
        const candidate = selectPipedAudioStream(data);
        if (!candidate) {
            return null;
        }
        return await fetchAudioBuffer(
            candidate.url,
            ASR_AUDIO_FETCH_TIMEOUT_MS,
            signal,
        );
    } finally {
        timeout.dispose();
    }
}

async function fetchInvidiousAudioFromMirror(
    origin: string,
    videoId: string,
    signal: AbortSignal,
): Promise<ArrayBuffer | null> {
    const timeout = createTimeoutSignal(signal, TRANSCRIPT_BACKUP_TIMEOUT_MS);
    try {
        const res = await fetch(
            `${origin}/api/v1/videos/${videoId}?local=true`,
            { signal: timeout.signal },
        );
        if (!res.ok) {
            return null;
        }
        const data: unknown = await res.json().catch(() => null);
        const candidate = selectInvidiousAudioStream(data, origin, videoId);
        if (!candidate) {
            return null;
        }
        return await fetchAudioBuffer(
            candidate.url,
            ASR_AUDIO_FETCH_TIMEOUT_MS,
            signal,
        );
    } finally {
        timeout.dispose();
    }
}

async function fetchPipedAudio(
    videoId: string,
    signal: AbortSignal,
): Promise<ArrayBuffer | null> {
    const origins = await getPipedOrigins(signal).catch(() => []);
    for (const origin of origins.slice(0, TRANSCRIPT_MIRROR_MAX_ATTEMPTS)) {
        if (signal.aborted) {
            break;
        }
        const buffer = await fetchPipedAudioFromMirror(
            origin,
            videoId,
            signal,
        ).catch(() => null);
        if (buffer) {
            return buffer;
        }
    }
    return null;
}

async function fetchInvidiousAudio(
    videoId: string,
    signal: AbortSignal,
): Promise<ArrayBuffer | null> {
    const origins = await getInvidiousOrigins(signal).catch(() => []);
    for (const origin of origins.slice(0, TRANSCRIPT_MIRROR_MAX_ATTEMPTS)) {
        if (signal.aborted) {
            break;
        }
        const buffer = await fetchInvidiousAudioFromMirror(
            origin,
            videoId,
            signal,
        ).catch(() => null);
        if (buffer) {
            return buffer;
        }
    }
    return null;
}

async function decodeToMono(buffer: ArrayBuffer): Promise<Float32Array> {
    const context = new AudioContext();
    try {
        const decoded = await context.decodeAudioData(buffer);
        const frameCount = Math.max(
            1,
            Math.ceil(decoded.duration * ASR_SAMPLE_RATE),
        );
        const offline = new OfflineAudioContext(
            1,
            frameCount,
            ASR_SAMPLE_RATE,
        );
        const source = offline.createBufferSource();
        source.buffer = decoded;
        source.connect(offline.destination);
        source.start(0);
        const rendered = await offline.startRendering();
        return new Float32Array(rendered.getChannelData(0));
    } finally {
        await context.close().catch(() => undefined);
    }
}

export async function fetchAndChunkVideoAudio(
    videoId: string,
    signal: AbortSignal,
    onStatus?: (detail: string) => void,
): Promise<{ chunks: AudioChunk[]; durationS: number }> {
    if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
    }
    const timeout = createTimeoutSignal(signal, ASR_AUDIO_FETCH_TIMEOUT_MS);
    let buffer: ArrayBuffer;
    try {
        buffer = await Promise.any([fetchPipedAudio, fetchInvidiousAudio].map(async fetchAudio => {
            const result = await fetchAudio(videoId, timeout.signal);
            if (!result) throw new Error("No audio");
            return result;
        }));
    } catch {
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        throw new Error("Couldn’t download audio from YouTube.");
    } finally {
        timeout.dispose();
    }
    onStatus?.("Decoding audio…");
    const mono = await decodeToMono(buffer);
    return {
        chunks: splitAudioOnSilence(mono, ASR_SAMPLE_RATE),
        durationS: mono.length / ASR_SAMPLE_RATE,
    };
}
