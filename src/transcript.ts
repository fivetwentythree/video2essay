import {
    FREE_TRANSCRIPT_API_URL,
    INVIDIOUS_INSTANCES_URL,
    INVIDIOUS_SEED_ORIGINS,
    METADATA_TIMEOUT_MS,
    NOEMBED_URL,
    OVERPOWERED_TRANSCRIPT_ORIGIN,
    PIPED_INSTANCES_MARKDOWN_URL,
    PIPED_INSTANCES_URL,
    PIPED_MIN_UPTIME_PERCENT,
    SPOKEN_CLAUSE_PAUSE_WEIGHT,
    SPOKEN_SENTENCE_PAUSE_WEIGHT,
    SPOKEN_WORD_BASE_WEIGHT,
    TRANSCRIPT_BACKUP_TIMEOUT_MS,
    TRANSCRIPT_INSTANCE_LIST_TIMEOUT_MS,
    TRANSCRIPT_MIRROR_MAX_ATTEMPTS,
    VIDEO_ESSAY_DATABASE_NAME,
    VIDEO_ESSAY_DATABASE_STORE,
    VIDEO_ESSAY_LOCAL_CACHE_MAX_AGE_MS,
    VIDEO_ESSAY_MAX_PARAGRAPH_WORDS,
    VIDEO_ESSAY_MIN_PARAGRAPH_WORDS,
    VIDEO_ESSAY_PARAGRAPH_LENGTH_WEIGHT_S,
    VIDEO_ESSAY_PARAGRAPH_TAIL_S,
    VIDEO_ESSAY_PUNCTUATED_WORDS_PER_SENTENCE,
    VIDEO_ESSAY_SENTENCE_BOUNDARY_BONUS_S,
    VIDEO_ESSAY_TARGET_PARAGRAPH_WORDS,
    YOUTUBE_ORIGIN,
    YOUTUBE_VIDEO_ID_LENGTH,
} from "./constants";

export interface WordTiming {
    text: string;
    startS: number;
}

export interface Cue {
    startS: number;
    endS: number;
    text: string;
    wordTimings?: WordTiming[];
}

export interface EssayWord {
    text: string;
    startS: number;
    endS: number;
}

export interface EssayParagraph {
    startS: number;
    endS: number;
    words: EssayWord[];
}

export interface VideoSource {
    videoId: string;
    title: string;
    author: string;
    durationS: number;
    cues: Cue[] | null;
    languageCode: string | null;
    asrModelId?: string | null;
    transcriptError: string | null;
    isTranscriptErrorRetryable: boolean;
}

interface TranscriptResult {
    cues: Cue[] | null;
    languageCode: string | null;
    title?: string | null;
    error: string | null;
    isRetryable: boolean;
}

const VIDEO_ID_RE = new RegExp(`^[\\w-]{${YOUTUBE_VIDEO_ID_LENGTH}}$`);
const YOUTUBE_PATH_PREFIXES = ["/shorts/", "/embed/", "/live/", "/v/"];
const HTML_ENTITIES: Record<string, string> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    nbsp: " ",
    quot: '"',
};
const CUE_TIMING_RE = /^\s*([\d:.,]+)\s+-->\s+([\d:.,]+)/;
const INLINE_TIME_RE = /<([\d:.]+)>/;
const INLINE_TIME_SPLIT_RE = /<([\d:.]+)>/g;
const AUTO_GENERATED_RE = /auto-generated/i;
const PIPED_MD_URL_RE = /^\|?[^|\n]+\|\s*(https:\/\/[^\s|]+)\s*\|/gm;
const TTML_PARAGRAPH_RE = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
const TTML_BR_RE = /<br\s*\/?>/g;
const RATE_LIMIT_CODES = new Set([
    "rate_limit_exceeded",
    "anonymous_daily_cap_exceeded",
]);
const NO_CAPTIONS_MSG = "This video doesn't have captions.";

const SENTENCE_END_RE = /[.?!…]["'”’)\]]*$/;
const TRAILING_CLAUSE_RE = /[,;:—–]$/;
const LOWERCASE_I_RE = /^i(?=$|['’])/;
const VOWEL_CLUSTER_RE = /[aeiouy]+/g;
const LETTER_OR_DIGIT_RE = /\p{L}|\p{N}/gu;
const SPOKEN_SENTENCE_END_RE = /[.!?…]["'”’)]*$/;
const SPOKEN_CLAUSE_END_RE = /[,;:—–]["'”’)]*$/;

let cachedInvidiousOrigins: Promise<string[]> | null = null;
let cachedPipedOrigins: Promise<string[]> | null = null;
let cachedDbPromise: Promise<IDBDatabase> | null = null;

export function extractVideoId(raw: string): string | null {
    const trimmed = raw.trim();
    if (VIDEO_ID_RE.test(trimmed)) {
        return trimmed;
    }
    const candidate = /^https?:\/\//i.test(trimmed)
        ? trimmed
        : `https://${trimmed}`;
    if (!URL.canParse(candidate)) {
        return null;
    }
    const url = new URL(candidate);
    const host = url.hostname.replace(/^(www\.|m\.|music\.)/, "");
    let id: string | null = null;
    if (host === "youtu.be") {
        id = url.pathname.slice(1).split("/")[0] ?? null;
    } else if (host === "youtube.com" || host === "youtube-nocookie.com") {
        id = url.searchParams.get("v");
        if (!id) {
            const prefix = YOUTUBE_PATH_PREFIXES.find((p) =>
                url.pathname.startsWith(p),
            );
            if (prefix) {
                id = url.pathname.slice(prefix.length).split("/")[0] ?? null;
            }
        }
    }
    if (id && VIDEO_ID_RE.test(id)) {
        return id;
    }
    return null;
}

export function cleanCaptionText(raw: string): string {
    return raw
        .replace(/&(#x?[\da-f]+|\w+);/gi, (full, entity: string) => {
            if (entity.startsWith("#x") || entity.startsWith("#X")) {
                return String.fromCodePoint(
                    Number.parseInt(entity.slice(2), 16),
                );
            }
            if (entity.startsWith("#")) {
                return String.fromCodePoint(
                    Number.parseInt(entity.slice(1), 10),
                );
            }
            return HTML_ENTITIES[entity.toLowerCase()] ?? full;
        })
        .replace(/<[^>]*>/g, "")
        .replace(/\[[^\]]*\]/g, " ")
        .replace(/(^|\s)(>>|-)\s+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

export function parseTimestampS(raw: string): number | null {
    const match = raw
        .trim()
        .match(/^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/);
    if (!match) {
        return null;
    }
    const hours = Number(match[1] ?? "0");
    const minutes = Number(match[2] ?? "0");
    const seconds = Number(match[3] ?? "0");
    const millis = Number((match[4] ?? "0").padEnd(3, "0"));
    return hours * 3600 + minutes * 60 + seconds + millis / 1000;
}

function parseInlineWordTimings(line: string, fallbackStartS: number): WordTiming[] {
    const out: WordTiming[] = [];
    let currentS = fallbackStartS;
    const parts = line.split(INLINE_TIME_SPLIT_RE);
    for (let i = 0; i < parts.length; i++) {
        const segment = parts[i] ?? "";
        if (i % 2 === 1) {
            currentS = parseTimestampS(segment) ?? currentS;
            continue;
        }
        const text = cleanCaptionText(segment);
        if (text) {
            out.push({ text, startS: currentS });
        }
    }
    return out;
}

export function parseCaptions(raw: string): Cue[] {
    const cues: Cue[] = [];
    let prevLines = new Set<string>();
    const blocks = raw.replace(/\r\n?/g, "\n").split(/\n{2,}/);
    for (const block of blocks) {
        const lines = block.split("\n");
        const timingIdx = lines.findIndex((line) => CUE_TIMING_RE.test(line));
        if (timingIdx < 0) {
            continue;
        }
        const timingMatch = lines[timingIdx]?.match(CUE_TIMING_RE);
        const startS = parseTimestampS(timingMatch?.[1] ?? "");
        const endS = parseTimestampS(timingMatch?.[2] ?? "");
        if (startS === null || endS === null) {
            continue;
        }
        const bodyLines = lines.slice(timingIdx + 1);
        const cleanedLines = bodyLines.map(cleanCaptionText).filter(Boolean);
        const inlineLines = bodyLines.filter((line) => INLINE_TIME_RE.test(line));
        if (inlineLines.length > 0) {
            const wordTimings = inlineLines.flatMap((line) =>
                parseInlineWordTimings(line, startS),
            );
            const text = wordTimings.map((w) => w.text).join(" ");
            if (text) {
                cues.push({ startS, endS, text, wordTimings });
            }
        } else {
            const text = cleanedLines
                .filter((line) => !prevLines.has(line))
                .join(" ");
            if (text) {
                cues.push({ startS, endS, text });
            }
        }
        prevLines = new Set(cleanedLines);
    }
    return cues;
}

function parseTtmlTimeS(raw: string | null): number | null {
    if (!raw) {
        return null;
    }
    if (raw.endsWith("ms")) {
        return Number(raw.slice(0, -2)) / 1000;
    }
    if (raw.endsWith("s")) {
        return Number(raw.slice(0, -1));
    }
    return parseTimestampS(raw);
}

export function parseTtml(raw: string): Cue[] {
    const cues: Cue[] = [];
    for (const match of raw.matchAll(TTML_PARAGRAPH_RE)) {
        const attrs = match[1] ?? "";
        const body = match[2] ?? "";
        const beginAttr = /\bbegin="([^"]+)"/.exec(attrs)?.[1] ?? null;
        const endAttr = /\bend="([^"]+)"/.exec(attrs)?.[1] ?? null;
        const startS = parseTtmlTimeS(beginAttr);
        const endS = parseTtmlTimeS(endAttr);
        const text = cleanCaptionText(body.replace(TTML_BR_RE, " "));
        if (startS === null || Number.isNaN(startS) || !text) {
            continue;
        }
        cues.push({
            startS,
            endS: endS !== null && endS > startS ? endS : startS,
            text,
        });
    }
    return cues;
}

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

function readNestedString(obj: unknown, path: string[]): string | null {
    let cur: unknown = obj;
    for (const key of path) {
        if (typeof cur !== "object" || cur === null || !(key in cur)) {
            return null;
        }
        cur = Reflect.get(cur, key);
    }
    if (typeof cur === "string") {
        return cur;
    }
    if (typeof cur === "number") {
        return String(cur);
    }
    return null;
}

function normalizeJsonTranscript(items: unknown): Cue[] {
    if (!Array.isArray(items)) {
        return [];
    }
    const cues: Cue[] = [];
    for (const item of items) {
        if (typeof item !== "object" || item === null) {
            continue;
        }
        const rawText = Reflect.get(item, "text");
        const start = Reflect.get(item, "start");
        const rawDur = Reflect.get(item, "duration") ?? Reflect.get(item, "dur");
        if (
            typeof rawText !== "string" ||
            typeof start !== "number" ||
            typeof rawDur !== "number"
        ) {
            continue;
        }
        const text = cleanCaptionText(rawText);
        if (text) {
            cues.push({ startS: start, endS: start + rawDur, text });
        }
    }
    return cues;
}

async function fetchFromFreeTranscriptApi(
    videoId: string,
    signal: AbortSignal,
): Promise<TranscriptResult> {
    const url = new URL(FREE_TRANSCRIPT_API_URL);
    url.searchParams.set("video_url", videoId);
    const res = await fetch(url, { signal });
    const data: unknown = await res.json().catch(() => null);
    const errorCode = readNestedString(data, ["error", "code"]);
    if (errorCode && RATE_LIMIT_CODES.has(errorCode)) {
        const retryAfterS = Number(res.headers.get("Retry-After"));
        const msg = retryAfterS
            ? `The free transcript service is busy. Try again in ${Math.max(1, Math.ceil(retryAfterS / 60))} min.`
            : "The free transcript service is busy. Try again later.";
        return { cues: null, languageCode: null, error: msg, isRetryable: true };
    }
    if (res.status >= 500) {
        return {
            cues: null,
            languageCode: null,
            error: "The free transcript service is down.",
            isRetryable: true,
        };
    }
    if (!res.ok || typeof data !== "object" || data === null) {
        return {
            cues: null,
            languageCode: null,
            error: NO_CAPTIONS_MSG,
            isRetryable: false,
        };
    }
    const cues = normalizeJsonTranscript(Reflect.get(data, "transcript"));
    if (cues.length === 0) {
        return {
            cues: null,
            languageCode: null,
            error: NO_CAPTIONS_MSG,
            isRetryable: false,
        };
    }
    return {
        cues,
        languageCode: readNestedString(data, ["language"]),
        title: readNestedString(data, ["title"]),
        error: null,
        isRetryable: false,
    };
}

async function fetchFromOverpowered(
    videoId: string,
    signal: AbortSignal,
): Promise<TranscriptResult> {
    const timeout = createTimeoutSignal(signal, TRANSCRIPT_BACKUP_TIMEOUT_MS);
    try {
        const res = await fetch(
            `${OVERPOWERED_TRANSCRIPT_ORIGIN}/${videoId}?format=json`,
            { signal: timeout.signal },
        );
        const data: unknown = res.ok ? await res.json().catch(() => null) : null;
        const cues = normalizeJsonTranscript(data);
        if (cues.length > 0) {
            return {
                cues,
                languageCode: res.headers.get("Content-Language"),
                error: null,
                isRetryable: false,
            };
        }
        return {
            cues: null,
            languageCode: null,
            error:
                res.status === 429
                    ? "The backup transcript service is busy."
                    : NO_CAPTIONS_MSG,
            isRetryable: res.status !== 404,
        };
    } finally {
        timeout.dispose();
    }
}

async function loadInvidiousOrigins(signal: AbortSignal): Promise<string[]> {
    const timeout = createTimeoutSignal(
        signal,
        TRANSCRIPT_INSTANCE_LIST_TIMEOUT_MS,
    );
    try {
        const res = await fetch(INVIDIOUS_INSTANCES_URL, {
            signal: timeout.signal,
        });
        const list: unknown = res.ok ? await res.json() : [];
        const origins: string[] = [];
        if (Array.isArray(list)) {
            for (const entry of list) {
                if (!Array.isArray(entry)) {
                    continue;
                }
                const meta: unknown = entry[1];
                if (typeof meta !== "object" || meta === null) {
                    continue;
                }
                const uri = Reflect.get(meta, "uri");
                const monitor = Reflect.get(meta, "monitor");
                const isDown =
                    typeof monitor === "object" &&
                    monitor !== null &&
                    Reflect.get(monitor, "down") === true;
                if (
                    Reflect.get(meta, "type") === "https" &&
                    Reflect.get(meta, "api") === true &&
                    Reflect.get(meta, "cors") === true &&
                    !isDown &&
                    typeof uri === "string"
                ) {
                    origins.push(uri.replace(/\/$/, ""));
                }
            }
        }
        return [...new Set([...origins, ...INVIDIOUS_SEED_ORIGINS])];
    } catch {
        cachedInvidiousOrigins = null;
        return [...INVIDIOUS_SEED_ORIGINS];
    } finally {
        timeout.dispose();
    }
}

async function fetchFromInvidiousMirror(
    origin: string,
    videoId: string,
    signal: AbortSignal,
): Promise<TranscriptResult> {
    const fallback: TranscriptResult = {
        cues: null,
        languageCode: null,
        error: NO_CAPTIONS_MSG,
        isRetryable: true,
    };
    const timeout = createTimeoutSignal(signal, TRANSCRIPT_BACKUP_TIMEOUT_MS);
    try {
        const res = await fetch(`${origin}/api/v1/captions/${videoId}`, {
            signal: timeout.signal,
        });
        if (!res.ok) {
            return fallback;
        }
        const data: unknown = await res.json().catch(() => null);
        const rawTracks =
            typeof data === "object" && data !== null
                ? Reflect.get(data, "captions")
                : null;
        if (!Array.isArray(rawTracks)) {
            return fallback;
        }
        const tracks: { label: string; languageCode: string; url: string }[] = [];
        for (const item of rawTracks) {
            const label = readNestedString(item, ["label"]);
            const languageCode = readNestedString(item, ["languageCode"]);
            const url = readNestedString(item, ["url"]);
            if (label && languageCode && url) {
                tracks.push({ label, languageCode, url });
            }
        }
        const autoTrack = tracks.find((t) => AUTO_GENERATED_RE.test(t.label));
        const autoBaseLang = autoTrack?.languageCode.split("-")[0];
        const chosen =
            tracks.find(
                (t) =>
                    !AUTO_GENERATED_RE.test(t.label) &&
                    (!autoBaseLang || t.languageCode.split("-")[0] === autoBaseLang),
            ) ??
            autoTrack ??
            tracks[0];
        if (!chosen) {
            return fallback;
        }
        const vttRes = await fetch(new URL(chosen.url, origin), {
            signal: timeout.signal,
        });
        if (!vttRes.ok) {
            return fallback;
        }
        const cues = parseCaptions(await vttRes.text());
        if (cues.length === 0) {
            return fallback;
        }
        return {
            cues,
            languageCode: chosen.languageCode,
            error: null,
            isRetryable: false,
        };
    } finally {
        timeout.dispose();
    }
}

export function getInvidiousOrigins(signal: AbortSignal): Promise<string[]> {
    cachedInvidiousOrigins ??= loadInvidiousOrigins(signal);
    return cachedInvidiousOrigins;
}

async function fetchFromInvidious(
    videoId: string,
    signal: AbortSignal,
): Promise<TranscriptResult> {
    const origins = await getInvidiousOrigins(signal);
    let lastError: TranscriptResult = {
        cues: null,
        languageCode: null,
        error: "Couldn't reach the backup transcript servers.",
        isRetryable: true,
    };
    for (const origin of origins.slice(0, TRANSCRIPT_MIRROR_MAX_ATTEMPTS)) {
        if (signal.aborted) {
            break;
        }
        const result = await fetchFromInvidiousMirror(
            origin,
            videoId,
            signal,
        ).catch(() => lastError);
        if (result.cues) {
            return result;
        }
        lastError = result;
    }
    return lastError;
}

async function fetchTextWithTimeout(url: string, signal: AbortSignal): Promise<string> {
    const timeout = createTimeoutSignal(
        signal,
        TRANSCRIPT_INSTANCE_LIST_TIMEOUT_MS,
    );
    try {
        const res = await fetch(url, { signal: timeout.signal });
        return res.ok ? await res.text() : "";
    } finally {
        timeout.dispose();
    }
}

async function loadPipedOrigins(signal: AbortSignal): Promise<string[]> {
    const rawJson = await fetchTextWithTimeout(PIPED_INSTANCES_URL, signal).catch(
        () => "",
    );
    const origins: string[] = [];
    if (rawJson) {
        try {
            const parsed: unknown = JSON.parse(rawJson);
            if (Array.isArray(parsed)) {
                for (const item of parsed) {
                    if (typeof item !== "object" || item === null) {
                        continue;
                    }
                    const apiUrl = Reflect.get(item, "api_url");
                    const uptime = Reflect.get(item, "uptime_24h");
                    const upToDate = Reflect.get(item, "up_to_date");
                    if (
                        typeof apiUrl === "string" &&
                        upToDate !== false &&
                        (typeof uptime !== "number" ||
                            uptime >= PIPED_MIN_UPTIME_PERCENT)
                    ) {
                        origins.push(apiUrl.replace(/\/$/, ""));
                    }
                }
            }
        } catch {
            // Fall through to markdown list.
        }
    }
    if (origins.length > 0) {
        return origins;
    }
    const md = await fetchTextWithTimeout(
        PIPED_INSTANCES_MARKDOWN_URL,
        signal,
    ).catch(() => "");
    const mdOrigins: string[] = [];
    for (const match of md.matchAll(PIPED_MD_URL_RE)) {
        const apiUrl = match[1];
        if (apiUrl) {
            mdOrigins.push(apiUrl.replace(/\/$/, ""));
        }
    }
    if (mdOrigins.length === 0) {
        cachedPipedOrigins = null;
    }
    return [...new Set(mdOrigins)];
}

async function fetchFromPipedMirror(
    origin: string,
    videoId: string,
    signal: AbortSignal,
): Promise<TranscriptResult> {
    const fallback: TranscriptResult = {
        cues: null,
        languageCode: null,
        error: NO_CAPTIONS_MSG,
        isRetryable: true,
    };
    const timeout = createTimeoutSignal(signal, TRANSCRIPT_BACKUP_TIMEOUT_MS);
    try {
        const res = await fetch(`${origin}/streams/${videoId}`, {
            signal: timeout.signal,
        });
        if (!res.ok) {
            return fallback;
        }
        const data: unknown = await res.json().catch(() => null);
        const rawSubs =
            typeof data === "object" && data !== null
                ? Reflect.get(data, "subtitles")
                : null;
        if (!Array.isArray(rawSubs)) {
            return fallback;
        }
        const subs: {
            url: string;
            code: string;
            autoGenerated: boolean;
            mimeType: string;
        }[] = [];
        for (const item of rawSubs) {
            if (typeof item !== "object" || item === null) {
                continue;
            }
            const url = Reflect.get(item, "url");
            const code = Reflect.get(item, "code");
            if (typeof url === "string" && typeof code === "string") {
                subs.push({
                    url,
                    code,
                    autoGenerated: Reflect.get(item, "autoGenerated") === true,
                    mimeType:
                        typeof Reflect.get(item, "mimeType") === "string"
                            ? String(Reflect.get(item, "mimeType"))
                            : "",
                });
            }
        }
        const autoSub = subs.find((s) => s.autoGenerated);
        const autoBaseLang = autoSub?.code.split("-")[0];
        const chosen =
            subs.find(
                (s) =>
                    !s.autoGenerated &&
                    (!autoBaseLang || s.code.split("-")[0] === autoBaseLang),
            ) ??
            autoSub ??
            subs[0];
        if (!chosen) {
            return fallback;
        }
        const subRes = await fetch(chosen.url, { signal: timeout.signal });
        if (!subRes.ok) {
            return fallback;
        }
        const body = await subRes.text();
        const isTtml =
            chosen.mimeType.includes("ttml") || body.includes("<tt");
        const cues = isTtml ? parseTtml(body) : parseCaptions(body);
        if (cues.length === 0) {
            return fallback;
        }
        return {
            cues,
            languageCode: chosen.code,
            error: null,
            isRetryable: false,
        };
    } finally {
        timeout.dispose();
    }
}

export function getPipedOrigins(signal: AbortSignal): Promise<string[]> {
    cachedPipedOrigins ??= loadPipedOrigins(signal).catch(() => {
        cachedPipedOrigins = null;
        return [];
    });
    return cachedPipedOrigins;
}

async function fetchFromPiped(
    videoId: string,
    signal: AbortSignal,
): Promise<TranscriptResult> {
    const origins = await getPipedOrigins(signal);
    let lastError: TranscriptResult = {
        cues: null,
        languageCode: null,
        error: "Couldn't reach the backup transcript servers.",
        isRetryable: true,
    };
    for (const origin of origins.slice(0, TRANSCRIPT_MIRROR_MAX_ATTEMPTS)) {
        if (signal.aborted) {
            break;
        }
        const result = await fetchFromPipedMirror(origin, videoId, signal).catch(
            () => lastError,
        );
        if (result.cues) {
            return result;
        }
        lastError = result;
    }
    return lastError;
}

const TRANSCRIPT_PROVIDERS = [
    fetchFromFreeTranscriptApi,
    fetchFromOverpowered,
    fetchFromInvidious,
    fetchFromPiped,
] as const;

async function fetchTranscriptWaterfall(
    videoId: string,
    signal: AbortSignal,
    onBackupStart: () => void,
): Promise<TranscriptResult> {
    const defaultError: TranscriptResult = {
        cues: null,
        languageCode: null,
        error: "Couldn't reach the transcript service.",
        isRetryable: true,
    };
    const failures: TranscriptResult[] = [];
    for (let i = 0; i < TRANSCRIPT_PROVIDERS.length; i++) {
        if (signal.aborted) {
            break;
        }
        if (i > 0) {
            onBackupStart();
        }
        const provider = TRANSCRIPT_PROVIDERS[i]!;
        const result = await provider(videoId, signal).catch(() => defaultError);
        if (result.cues) {
            return result;
        }
        failures.push(result);
    }
    const primary = failures[0] ?? defaultError;
    return {
        ...primary,
        isRetryable: failures.some((f) => f.isRetryable),
    };
}

async function fetchNoembedMetadata(
    videoId: string,
    signal: AbortSignal,
): Promise<{ title: string; author: string }> {
    const timeout = createTimeoutSignal(signal, METADATA_TIMEOUT_MS);
    try {
        const url = new URL(NOEMBED_URL);
        url.searchParams.set("url", `${YOUTUBE_ORIGIN}/watch?v=${videoId}`);
        const res = await fetch(url, { signal: timeout.signal });
        if (!res.ok) {
            return { title: "", author: "" };
        }
        const data: unknown = await res.json().catch(() => null);
        return {
            title: readNestedString(data, ["title"]) ?? "",
            author: readNestedString(data, ["author_name"]) ?? "",
        };
    } catch {
        return { title: "", author: "" };
    } finally {
        timeout.dispose();
    }
}

function openCacheDb(): Promise<IDBDatabase> {
    cachedDbPromise ??= new Promise((resolve, reject) => {
        const req = indexedDB.open(VIDEO_ESSAY_DATABASE_NAME, 1);
        req.onupgradeneeded = () => {
            if (
                !req.result.objectStoreNames.contains(VIDEO_ESSAY_DATABASE_STORE)
            ) {
                req.result.createObjectStore(VIDEO_ESSAY_DATABASE_STORE, {
                    keyPath: "videoId",
                });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
            cachedDbPromise = null;
            reject(req.error ?? new Error("Couldn't open transcript cache."));
        };
    });
    return cachedDbPromise;
}

export async function readCachedSource(
    videoId: string,
): Promise<VideoSource | null> {
    const db = await openCacheDb().catch(() => null);
    if (!db) {
        return null;
    }
    const record = await new Promise<unknown>((resolve) => {
        const req = db
            .transaction(VIDEO_ESSAY_DATABASE_STORE, "readonly")
            .objectStore(VIDEO_ESSAY_DATABASE_STORE)
            .get(videoId);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
    });
    if (typeof record !== "object" || record === null) {
        return null;
    }
    const savedAtMs = Reflect.get(record, "savedAtMs");
    const source = Reflect.get(record, "source") as VideoSource | null;
    if (typeof savedAtMs !== "number" || !source || !source.cues?.length) {
        return null;
    }
    if (Date.now() - savedAtMs > VIDEO_ESSAY_LOCAL_CACHE_MAX_AGE_MS) {
        return null;
    }
    return source;
}

export async function writeCachedSource(source: VideoSource): Promise<void> {
    if (!source.cues?.length) {
        return;
    }
    const db = await openCacheDb().catch(() => null);
    if (!db) {
        return;
    }
    await new Promise<void>((resolve) => {
        const tx = db.transaction(VIDEO_ESSAY_DATABASE_STORE, "readwrite");
        tx.objectStore(VIDEO_ESSAY_DATABASE_STORE).put({
            videoId: source.videoId,
            savedAtMs: Date.now(),
            source,
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
    });
}

export async function loadVideoSource(
    videoId: string,
    signal: AbortSignal,
    onBackupStart: () => void,
): Promise<VideoSource> {
    const cached = await readCachedSource(videoId);
    if (cached) {
        return cached;
    }
    const [meta, transcript] = await Promise.all([
        fetchNoembedMetadata(videoId, signal),
        fetchTranscriptWaterfall(videoId, signal, onBackupStart),
    ]);
    const source: VideoSource = {
        videoId,
        title: meta.title || transcript.title || "",
        author: meta.author,
        durationS: 0,
        cues: transcript.cues,
        languageCode: transcript.languageCode,
        transcriptError: transcript.error,
        isTranscriptErrorRetryable: transcript.isRetryable,
    };
    void writeCachedSource(source);
    return source;
}

function spokenWordWeight(word: string): number {
    const pause = SPOKEN_SENTENCE_END_RE.test(word)
        ? SPOKEN_SENTENCE_PAUSE_WEIGHT
        : SPOKEN_CLAUSE_END_RE.test(word)
          ? SPOKEN_CLAUSE_PAUSE_WEIGHT
          : 0;
    const lower = word.toLowerCase();
    const latin = lower.replace(/[^a-z]/g, "");
    let units: number;
    if (!latin) {
        units = lower.match(LETTER_OR_DIGIT_RE)?.length ?? 0;
    } else {
        const digits = lower.replace(/\D/g, "").length;
        let syllables = latin.match(VOWEL_CLUSTER_RE)?.length ?? 0;
        if (latin.endsWith("e") && !latin.endsWith("le") && syllables > 1) {
            syllables -= 1;
        }
        units = Math.max(syllables, 1) + digits;
    }
    return SPOKEN_WORD_BASE_WEIGHT + units + pause;
}

function distributeWords(
    words: string[],
    startS: number,
    endS: number,
): WordTiming[] {
    const weights = words.map(spokenWordWeight);
    const totalWeight = weights.reduce((sum, w) => sum + w, 0);
    const spanS = Math.max(endS - startS, 0);
    let elapsedWeight = 0;
    return words.map((text, idx) => {
        const wordStartS =
            totalWeight > 0 ? startS + (spanS * elapsedWeight) / totalWeight : startS;
        elapsedWeight += weights[idx] ?? 0;
        return { text, startS: wordStartS };
    });
}

function scoreParagraphBreak(
    words: EssayWord[],
    paraStart: number,
    candidateIdx: number,
    requireSentenceEnd: boolean,
): number | null {
    const cur = words[candidateIdx];
    const next = words[candidateIdx + 1];
    if (!cur || !next) {
        return null;
    }
    const endsSentence = SENTENCE_END_RE.test(cur.text);
    if (requireSentenceEnd && !endsSentence) {
        return null;
    }
    const gapS = Math.max(next.startS - cur.endS, 0);
    const wordCount = candidateIdx - paraStart + 1;
    const lengthCloseness =
        1 -
        Math.abs(wordCount - VIDEO_ESSAY_TARGET_PARAGRAPH_WORDS) /
            (VIDEO_ESSAY_MAX_PARAGRAPH_WORDS - VIDEO_ESSAY_MIN_PARAGRAPH_WORDS);
    return (
        gapS +
        (endsSentence ? VIDEO_ESSAY_SENTENCE_BOUNDARY_BONUS_S : 0) +
        lengthCloseness * VIDEO_ESSAY_PARAGRAPH_LENGTH_WEIGHT_S
    );
}

function findParagraphEnd(
    words: EssayWord[],
    startIdx: number,
    isPunctuated: boolean,
): number {
    const lastIdx = words.length - 1;
    if (lastIdx - startIdx + 1 <= VIDEO_ESSAY_MAX_PARAGRAPH_WORDS) {
        return lastIdx;
    }
    const minEnd = startIdx + VIDEO_ESSAY_MIN_PARAGRAPH_WORDS - 1;
    const maxEnd = Math.min(
        startIdx + VIDEO_ESSAY_MAX_PARAGRAPH_WORDS - 1,
        lastIdx - Math.ceil(VIDEO_ESSAY_MIN_PARAGRAPH_WORDS / 2),
    );
    let bestIdx = -1;
    let bestScore = -Infinity;
    for (let i = minEnd; i <= maxEnd; i++) {
        const score = scoreParagraphBreak(words, startIdx, i, isPunctuated);
        if (score !== null && score > bestScore) {
            bestScore = score;
            bestIdx = i;
        }
    }
    if (bestIdx >= 0) {
        return bestIdx;
    }
    for (let i = maxEnd + 1; i < lastIdx; i++) {
        if (scoreParagraphBreak(words, startIdx, i, isPunctuated) !== null) {
            return i;
        }
    }
    return lastIdx;
}

export function buildParagraphs(
    cues: Cue[],
    durationS: number,
): EssayParagraph[] {
    const sorted = [...cues].sort((a, b) => a.startS - b.startS);
    const rawWords: { text: string; startS: number; cueEndS: number }[] = [];
    for (let i = 0; i < sorted.length; i++) {
        const cue = sorted[i]!;
        const nextStart = sorted[i + 1]?.startS ?? cue.endS;
        const clampedEndS = Math.min(cue.endS, nextStart);
        const expanded = cue.wordTimings
            ? cue.wordTimings.flatMap((wt, idx) => {
                  const nextWtStart =
                      cue.wordTimings?.[idx + 1]?.startS ?? clampedEndS;
                  return distributeWords(
                      wt.text.split(" "),
                      wt.startS,
                      nextWtStart,
                  );
              })
            : distributeWords(cue.text.split(" "), cue.startS, clampedEndS);
        for (const item of expanded) {
            if (item.text) {
                rawWords.push({
                    text: item.text,
                    startS: item.startS,
                    cueEndS: cue.endS,
                });
            }
        }
    }
    const words: EssayWord[] = rawWords.map((word, idx) => {
        const next = rawWords[idx + 1];
        const nextStart = next?.startS ?? word.cueEndS;
        const endS =
            next && next.cueEndS !== word.cueEndS
                ? Math.min(word.cueEndS, nextStart)
                : nextStart;
        return {
            text: word.text,
            startS: word.startS,
            endS: Math.max(endS, word.startS),
        };
    });
    const totalS =
        durationS > 0 ? durationS : (words[words.length - 1]?.endS ?? 0);
    const sentenceEnds = words.filter((w) => SENTENCE_END_RE.test(w.text)).length;
    const isPunctuated =
        sentenceEnds * VIDEO_ESSAY_PUNCTUATED_WORDS_PER_SENTENCE >= words.length;
    const chunks: EssayWord[][] = [];
    let cursor = 0;
    while (cursor < words.length) {
        const end = findParagraphEnd(words, cursor, isPunctuated);
        chunks.push(words.slice(cursor, end + 1));
        cursor = end + 1;
    }
    return chunks.map((chunk, chunkIdx) => {
        const firstWord = chunk[0]!;
        const lastWord = chunk[chunk.length - 1]!;
        const nextChunkStart = chunks[chunkIdx + 1]?.[0]?.startS;
        const maxEnd = Math.min(
            lastWord.endS + VIDEO_ESSAY_PARAGRAPH_TAIL_S,
            nextChunkStart ?? totalS,
            totalS > 0 ? totalS : Infinity,
        );
        const polishedWords = chunk.map((word, idx) => {
            const isLast = idx === chunk.length - 1;
            const prevEndsSentence = SENTENCE_END_RE.test(
                chunk[idx - 1]?.text ?? "",
            );
            let text = word.text.replace(LOWERCASE_I_RE, "I");
            if (idx === 0 || prevEndsSentence) {
                text = text.replace(
                    /^(\P{L}*)(\p{Ll})/u,
                    (_, lead: string, ch: string) =>
                        `${lead}${ch.toUpperCase()}`,
                );
            }
            if (isLast && !SENTENCE_END_RE.test(text)) {
                text = `${text.replace(TRAILING_CLAUSE_RE, "")}.`;
            }
            return text === word.text ? word : { ...word, text };
        });
        return {
            startS: firstWord.startS,
            endS: Math.max(maxEnd, lastWord.endS),
            words: polishedWords,
        };
    });
}

export function mergeProgressiveCues(
    existingCues: readonly Cue[] | null,
    enhancedCues: readonly Cue[],
    enhancedThroughS: number,
): Cue[] {
    const merged: Cue[] = [...enhancedCues];
    if (existingCues) {
        const cutoffS = Math.max(0, enhancedThroughS - 0.05);
        for (const cue of existingCues) {
            if (cue.startS >= cutoffS) {
                merged.push(cue);
            }
        }
    }
    return merged.sort((a, b) => a.startS - b.startS);
}
