import { pipeline } from "@huggingface/transformers";
import type {
    AutomaticSpeechRecognitionPipeline,
    ProgressInfo,
} from "@huggingface/transformers";
import {
    ASR_DTYPE_WASM,
    ASR_DTYPE_WEBGPU,
    ASR_MODEL_ID,
} from "./constants";

interface AudioChunkPayload {
    startS: number;
    endS: number;
    audio: Float32Array;
}

interface StartMessage {
    type: "start";
    runId: number;
    chunks: AudioChunkPayload[];
    preferWebGpu: boolean;
}

interface CancelMessage {
    type: "cancel";
    runId: number;
}

type IncomingMessage = StartMessage | CancelMessage;

type ProgressStage = "downloading" | "loading" | "transcribing";

interface ProgressMessage {
    type: "progress";
    runId: number;
    stage: ProgressStage;
    progress: number;
    detail: string;
    completedChunks: number;
    totalChunks: number;
}

interface ChunkMessage {
    type: "chunk";
    runId: number;
    cue: { startS: number; endS: number; text: string } | null;
    throughS: number;
    completedChunks: number;
    totalChunks: number;
}

interface DoneMessage {
    type: "done";
    runId: number;
}

interface CancelledMessage {
    type: "cancelled";
    runId: number;
}

interface ErrorMessage {
    type: "error";
    runId: number;
    message: string;
}

type OutgoingMessage =
    | ProgressMessage
    | ChunkMessage
    | DoneMessage
    | CancelledMessage
    | ErrorMessage;

interface WorkerScope {
    onmessage: ((event: MessageEvent<IncomingMessage>) => void) | null;
    postMessage: (message: OutgoingMessage) => void;
}

type AsrOutput = { text: string } | { text: string }[];
type Backend = "webgpu" | "wasm";
type Dtype = typeof ASR_DTYPE_WEBGPU | typeof ASR_DTYPE_WASM;

const scope = self as unknown as WorkerScope;

let activeRunId: number | null = null;
const cancelledRunIds = new Set<number>();
let usingGpu = false;
let cachedTranscriber: Promise<AutomaticSpeechRecognitionPipeline> | null = null;

function post(message: OutgoingMessage): void {
    scope.postMessage(message);
}

function postProgress(
    runId: number,
    stage: ProgressStage,
    progress: number,
    detail: string,
    completedChunks: number,
    totalChunks: number,
): void {
    post({
        type: "progress",
        runId,
        stage,
        progress: Math.max(0, Math.min(100, progress)),
        detail,
        completedChunks,
        totalChunks,
    });
}

function postError(runId: number, message: string): void {
    post({ type: "error", runId, message });
}

function isCancelled(runId: number): boolean {
    return cancelledRunIds.has(runId);
}

function canUseWebGpu(preferWebGpu: boolean): boolean {
    return (
        preferWebGpu &&
        typeof navigator !== "undefined" &&
        "gpu" in navigator
    );
}

function describeError(error: unknown): string {
    if (error instanceof Error && error.message) {
        return error.message;
    }
    if (typeof error === "string" && error) {
        return error;
    }
    return "Transcription failed.";
}

function extractText(output: AsrOutput): string {
    const first = Array.isArray(output) ? output[0] : output;
    if (!first || typeof first.text !== "string") {
        return "";
    }
    return first.text.replace(/\s+/g, " ").trim();
}

function recordDownloadProgress(
    files: Map<string, { loaded: number; total: number }>,
    info: ProgressInfo,
): boolean {
    if (info.status === "progress") {
        files.set(info.file, { loaded: info.loaded, total: info.total });
        return true;
    }
    if (info.status !== "done") {
        return false;
    }
    const existing = files.get(info.file);
    if (!existing) {
        return false;
    }
    files.set(info.file, { loaded: existing.total, total: existing.total });
    return true;
}

function aggregateDownloadPercent(
    files: Map<string, { loaded: number; total: number }>,
): number {
    let loaded = 0;
    let total = 0;
    for (const file of files.values()) {
        if (file.total > 0) {
            loaded += file.loaded;
            total += file.total;
        }
    }
    if (total <= 0) {
        return 0;
    }
    return Math.min(100, (loaded / total) * 100);
}

function getTranscriber(
    runId: number,
    preferWebGpu: boolean,
    totalChunks: number,
): Promise<AutomaticSpeechRecognitionPipeline> {
    if (cachedTranscriber) {
        postProgress(runId, "loading", 100, "Model ready.", 0, totalChunks);
        return cachedTranscriber;
    }
    const files = new Map<string, { loaded: number; total: number }>();
    let reportedMiB = -1;
    const attempt = (
        device: Backend,
        dtype: Dtype,
    ): Promise<AutomaticSpeechRecognitionPipeline> =>
        pipeline("automatic-speech-recognition", ASR_MODEL_ID, {
            device,
            dtype,
            progress_callback: (info) => {
                if (!recordDownloadProgress(files, info)) {
                    return;
                }
                // Transformers discovers files incrementally, so an early 100% is misleading.
                const downloaded = Array.from(files.values()).reduce((sum, f) => sum + f.loaded, 0);
                const mib = Math.floor(downloaded / 1048576);
                if (mib <= reportedMiB) return;
                reportedMiB = mib;
                postProgress(
                    runId,
                    "downloading",
                    aggregateDownloadPercent(files),
                    mib ? `Downloading model… ${mib} MiB received` : "Downloading model…",
                    0,
                    totalChunks,
                );
            },
        });
    const loading = async (): Promise<AutomaticSpeechRecognitionPipeline> => {
        if (canUseWebGpu(preferWebGpu)) {
            try {
                const transcriber = await attempt("webgpu", ASR_DTYPE_WEBGPU);
                usingGpu = true;
                postProgress(runId, "loading", 100, "Model loaded.", 0, totalChunks);
                return transcriber;
            } catch {
                files.clear();
                reportedMiB = -1;
                postProgress(
                    runId,
                    "loading",
                    0,
                    "Loading model (CPU fallback)…",
                    0,
                    totalChunks,
                );
            }
        }
        const transcriber = await attempt("wasm", ASR_DTYPE_WASM);
        postProgress(runId, "loading", 100, "Model loaded.", 0, totalChunks);
        return transcriber;
    };
    const promise = loading();
    cachedTranscriber = promise;
    promise.catch(() => {
        if (cachedTranscriber === promise) {
            cachedTranscriber = null;
        }
    });
    return promise;
}

async function runTranscription(message: StartMessage): Promise<void> {
    const { runId, chunks, preferWebGpu } = message;
    const totalChunks = chunks.length;
    try {
        const initialDetail = canUseWebGpu(preferWebGpu)
            ? "Loading model…"
            : "Loading model (CPU)…";
        postProgress(runId, "loading", 0, initialDetail, 0, totalChunks);
        let transcriber = await getTranscriber(
            runId,
            preferWebGpu,
            totalChunks,
        );
        if (isCancelled(runId)) {
            return;
        }
        for (let index = 0; index < chunks.length; index++) {
            if (isCancelled(runId)) {
                return;
            }
            const chunk = chunks[index];
            if (!chunk) {
                continue;
            }
            postProgress(
                runId,
                "transcribing",
                (index / totalChunks) * 100,
                `Transcribing… ${index + 1}/${totalChunks}`,
                index,
                totalChunks,
            );
            // Some GPU drivers initialize successfully but fail on the first inference.
            const audio = chunk.audio.length < 16000 ? new Float32Array(16000) : chunk.audio;
            if (audio !== chunk.audio) audio.set(chunk.audio);
            let output: AsrOutput;
            try {
                output = await transcriber(audio);
            } catch (error) {
                if (!usingGpu || isCancelled(runId)) throw error;
                usingGpu = false;
                cachedTranscriber = null;
                await transcriber.dispose().catch(() => undefined);
                postProgress(runId, "loading", 0, "Switching to CPU…", index, totalChunks);
                transcriber = await getTranscriber(runId, false, totalChunks);
                output = await transcriber(audio);
            }
            if (isCancelled(runId)) {
                return;
            }
            const text = extractText(output);
            post({
                type: "chunk",
                runId,
                cue: text
                    ? { startS: chunk.startS, endS: chunk.endS, text }
                    : null,
                throughS: chunk.endS,
                completedChunks: index + 1,
                totalChunks,
            });
        }
        post({ type: "done", runId });
    } catch (error) {
        if (isCancelled(runId)) {
            return;
        }
        postError(runId, describeError(error));
    } finally {
        if (activeRunId === runId) {
            activeRunId = null;
        }
        cancelledRunIds.delete(runId);
    }
}

function handleStart(message: StartMessage): void {
    if (activeRunId !== null) {
        postError(message.runId, "The transcription worker is already running.");
        return;
    }
    activeRunId = message.runId;
    void runTranscription(message);
}

function handleCancel(message: CancelMessage): void {
    if (activeRunId !== message.runId) {
        return;
    }
    cancelledRunIds.add(message.runId);
    post({ type: "cancelled", runId: message.runId });
}

scope.onmessage = (event: MessageEvent<IncomingMessage>) => {
    const message = event.data;
    if (message.type === "start") {
        handleStart(message);
        return;
    }
    handleCancel(message);
};
