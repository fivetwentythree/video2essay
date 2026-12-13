import { captureTab } from "./tabAudio";
import { fetchAndChunkVideoAudio } from "./audio";
import type { AudioChunk } from "./audio";
import type { Cue } from "./transcript";

export type TranscriptionStage =
    | "sharing"
    | "fetching"
    | "decoding"
    | "downloading"
    | "loading"
    | "transcribing";

export interface TranscriptionProgress {
    stage: TranscriptionStage;
    progress: number;
    detail: string;
    completedChunks: number;
    totalChunks: number;
}

export interface TranscriptionHandle {
    cancel: () => void;
    finish: () => void;
}

interface WorkerProgressMessage {
    type: "progress";
    runId: number;
    stage: "downloading" | "loading" | "transcribing";
    progress: number;
    detail: string;
    completedChunks: number;
    totalChunks: number;
}

interface WorkerChunkMessage {
    type: "chunk";
    runId: number;
    cue: { startS: number; endS: number; text: string } | null;
    throughS: number;
    completedChunks: number;
    totalChunks: number;
}

interface WorkerDoneMessage {
    type: "done";
    runId: number;
}

interface WorkerCancelledMessage {
    type: "cancelled";
    runId: number;
}

interface WorkerErrorMessage {
    type: "error";
    runId: number;
    message: string;
}

type WorkerOutgoingMessage =
    | WorkerProgressMessage
    | WorkerChunkMessage
    | WorkerDoneMessage
    | WorkerCancelledMessage
    | WorkerErrorMessage;

interface WorkerStartMessage {
    type: "start";
    runId: number;
    chunks: AudioChunk[];
    preferWebGpu: boolean;
}

interface WorkerCancelMessage {
    type: "cancel";
    runId: number;
}

const NO_SPEECH_MESSAGE = "No speech was detected in this video.";
const WORKER_CRASHED_MESSAGE = "The transcription worker crashed.";
const WORKER_MESSAGE_ERROR = "The transcription worker sent an unreadable message.";
const UNKNOWN_ERROR_MESSAGE = "Something went wrong while transcribing.";

let idleWorker: Worker | null = null;
let nextRunId = 1;

export function hasWebGpu(): boolean {
    return typeof navigator !== "undefined" && "gpu" in navigator;
}

function createWorker(): Worker {
    return new Worker(new URL("./transcribe.worker.ts", import.meta.url), {
        type: "module",
    });
}

function takeWorker(): Worker {
    if (idleWorker) {
        const worker = idleWorker;
        idleWorker = null;
        return worker;
    }
    return createWorker();
}

function detachWorker(worker: Worker): void {
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
}

function disposeWorker(worker: Worker | null, keepWarm: boolean): void {
    if (!worker) {
        return;
    }
    detachWorker(worker);
    if (keepWarm && !idleWorker) {
        idleWorker = worker;
        return;
    }
    worker.terminate();
}

function collectTransferables(chunks: readonly AudioChunk[]): ArrayBuffer[] {
    const seen = new Set<ArrayBuffer>();
    const transferables: ArrayBuffer[] = [];
    for (const chunk of chunks) {
        const buffer = chunk.audio.buffer;
        if (buffer instanceof ArrayBuffer && !seen.has(buffer)) {
            seen.add(buffer);
            transferables.push(buffer);
        }
    }
    return transferables;
}

function describeError(error: unknown): string {
    if (error instanceof Error && error.message) {
        return error.message;
    }
    if (typeof error === "string" && error) {
        return error;
    }
    return UNKNOWN_ERROR_MESSAGE;
}

export function startBrowserTranscription(options: {
    videoId: string;
    shareTab?: boolean;
    onProgress: (progress: TranscriptionProgress) => void;
    onChunk: (
        cue: Cue | null,
        throughS: number,
        completedChunks: number,
        totalChunks: number,
    ) => void;
    onComplete: (allCues: Cue[], durationS: number) => void;
    onError: (message: string) => void;
    onCancel?: () => void;
}): TranscriptionHandle {
    const {
        videoId,
        onProgress,
        onChunk,
        onComplete,
        onError,
        onCancel,
    } = options;
    const controller = new AbortController();
    const finishSignal = new AbortController();
    const queue: AudioChunk[] = [];
    let busy = false;
    let capturing = Boolean(options.shareTab);
    const runId = nextRunId;
    nextRunId += 1;
    const cues: Cue[] = [];
    let durationS = 0;
    let worker: Worker | null = null;
    let settled = false;
    let cancelled = false;

    const fail = (message: string): void => {
        if (settled) {
            return;
        }
        settled = true;
        controller.abort();
        disposeWorker(worker, false);
        worker = null;
        onError(message);
    };

    const finish = (): void => {
        if (settled) {
            return;
        }
        settled = true;
        disposeWorker(worker, true);
        worker = null;
        if (cues.length === 0) {
            onError(NO_SPEECH_MESSAGE);
            return;
        }
        onComplete(cues, durationS);
    };

    const handleMessage = (message: WorkerOutgoingMessage): void => {
        if (settled || message.runId !== runId) {
            return;
        }
        switch (message.type) {
            case "progress":
                onProgress({
                    stage: message.stage,
                    progress: message.progress,
                    detail: message.detail,
                    completedChunks: message.completedChunks,
                    totalChunks: message.totalChunks,
                });
                break;
            case "chunk":
                if (message.cue) {
                    cues.push(message.cue);
                }
                onChunk(
                    message.cue,
                    message.throughS,
                    message.completedChunks,
                    message.totalChunks,
                );
                break;
            case "done":
                busy = false;
                if (options.shareTab) drain();
                else finish();
                break;
            case "cancelled":
                break;
            case "error":
                fail(message.message);
                break;
        }
    };

    const attachWorker = (activeWorker: Worker): void => {
        activeWorker.onmessage = (
            event: MessageEvent<WorkerOutgoingMessage>,
        ) => {
            handleMessage(event.data);
        };
        activeWorker.onerror = (event: ErrorEvent) => {
            fail(event.message || WORKER_CRASHED_MESSAGE);
        };
        activeWorker.onmessageerror = () => {
            fail(WORKER_MESSAGE_ERROR);
        };
    };

    const send = (chunks: AudioChunk[]) => {
        worker ??= takeWorker();
        attachWorker(worker);
        busy = true;
        const payload: WorkerStartMessage = {
            type: "start", runId, chunks, preferWebGpu: hasWebGpu(),
        };
        worker.postMessage(payload, collectTransferables(chunks));
    };

    const sharingProgress = (detail: string) => onProgress({
        stage: "sharing", progress: 0, detail, completedChunks: 0, totalChunks: 0,
    });

    const drain = () => {
        if (settled || busy) return;
        const next = queue.shift();
        if (next) {
            try { send([next]); }
            catch (error) { fail(describeError(error)); }
        } else if (!capturing) finish();
        else sharingProgress("Listening to tab audio…");
    };

    const run = async (): Promise<void> => {
        onProgress({
            stage: "fetching",
            progress: 0,
            detail: "Fetching audio…",
            completedChunks: 0,
            totalChunks: 0,
        });
        try {
            if (options.shareTab) {
                sharingProgress("Choose the YouTube tab and share its audio.");
                await captureTab(controller.signal, finishSignal.signal,
                    sharingProgress,
                    chunk => {
                        durationS = chunk.endS;
                        queue.push(chunk);
                        drain();
                    });
                capturing = false;
                if (!settled && busy) sharingProgress("Finishing transcript…");
                drain();
                return;
            }
            const audio = await fetchAndChunkVideoAudio(
                videoId,
                controller.signal,
                (detail) => {
                    if (settled || cancelled) {
                        return;
                    }
                    onProgress({
                        stage: "decoding",
                        progress: 0,
                        detail,
                        completedChunks: 0,
                        totalChunks: 0,
                    });
                },
            );
            if (settled || cancelled) {
                return;
            }
            durationS = audio.durationS;
            if (audio.chunks.length === 0) {
                fail(NO_SPEECH_MESSAGE);
                return;
            }
            send(audio.chunks);
        } catch (error) {
            if (settled || cancelled) {
                return;
            }
            if (options.shareTab && error instanceof DOMException && error.name === "NotAllowedError") {
                cancel();
                return;
            }
            fail(describeError(error));
        }
    };

    const cancel = (): void => {
        if (settled) {
            return;
        }
        settled = true;
        cancelled = true;
        controller.abort();
        const activeWorker = worker;
        worker = null;
        if (activeWorker) {
            const cancelMessage: WorkerCancelMessage = { type: "cancel", runId };
            activeWorker.postMessage(cancelMessage);
            detachWorker(activeWorker);
            activeWorker.terminate();
        }
        onCancel?.();
    };

    void run();
    return { cancel, finish: () => finishSignal.abort() };
}
