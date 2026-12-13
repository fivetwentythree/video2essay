import {
    Fragment,
    memo,
    useCallback,
    useEffect,
    useId,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { PlayerCard, YouTubePlayer, writePlaybackChrome } from "./Player";
import {
    ASR_MODEL_ID,
    PAGE_SCROLL_FADE_HEIGHT_PX,
    PAGE_SCROLL_FADE_IDLE_DELAY_MS,
    SEEK_STEP_S,
    VIDEO_ESSAY_SAMPLES,
} from "./constants";
import {
    createPlaybackController,
    getPosterUrl,
    getWatchUrl,
    loadYouTubeIframeApi,
} from "./playback";
import type { PlaybackController } from "./playback";
import { preloadHyphenator, useJustifiedLines } from "./justify";
import type { JustifiedLine } from "./justify";
import { createNarrationController } from "./narration";
import type { NarrationController } from "./narration";
import {
    buildParagraphs,
    extractVideoId,
    loadVideoSource,
    mergeProgressiveCues,
    parseCaptions,
    writeCachedSource,
} from "./transcript";
import type { Cue, EssayParagraph, VideoSource } from "./transcript";
import { canShareTab } from "./tabAudio";
import { startBrowserTranscription } from "./transcribe";
import type {
    TranscriptionHandle,
    TranscriptionProgress,
} from "./transcribe";

interface JustifiedParagraphProps {
    index: number;
    words: readonly string[];
    languageCode: string | null;
    isActive: boolean;
}

interface LineViewProps {
    line: JustifiedLine;
    isActive: boolean;
}

function WordSpan({
    wordIndex,
    text,
    hasHyphen = false,
    isActive,
}: {
    wordIndex: number;
    text: string;
    hasHyphen?: boolean;
    isActive: boolean;
}) {
    const display = hasHyphen ? `${text}-` : text;
    return (
        <span className="essay-word" data-word={wordIndex}>
            {isActive
                ? Array.from(display).map((character, characterIndex) => (
                      <span
                          className="essay-character"
                          data-character=""
                          key={characterIndex}
                      >
                          {character}
                      </span>
                  ))
                : display}
        </span>
    );
}

function LineView({ line, isActive }: LineViewProps) {
    const lastFragmentIndex = line.fragments.length - 1;
    const isSingleFragment = line.fragments.length === 1;
    return (
        <span
            className={
                isSingleFragment ? "essay-line essay-line-wrap" : "essay-line"
            }
            style={{
                wordSpacing: `${line.wordSpacingPx}px`,
                letterSpacing: `${line.letterSpacingPx}px`,
                marginInlineStart: `${-line.startHangPx}px`,
            }}
        >
            {line.fragments.map((fragment, fragmentIndex) => {
                const isLast = fragmentIndex === lastFragmentIndex;
                return (
                    <Fragment key={fragmentIndex}>
                        {fragmentIndex > 0 ? " " : null}
                        <WordSpan
                            wordIndex={fragment.wordIndex}
                            text={fragment.text}
                            hasHyphen={isLast && line.isHyphenated}
                            isActive={isActive}
                        />
                    </Fragment>
                );
            })}
        </span>
    );
}

const JustifiedParagraph = memo(function JustifiedParagraph({
    index,
    words,
    languageCode,
    isActive,
}: JustifiedParagraphProps) {
    const ref = useRef<HTMLParagraphElement | null>(null);
    const lines = useJustifiedLines(ref, words, languageCode);
    return (
        <p
            ref={ref}
            className={
                lines ? "essay-paragraph essay-paragraph-justified" : "essay-paragraph"
            }
            data-paragraph={index}
            data-active={isActive ? "true" : "false"}
        >
            {lines
                ? lines.map((line, lineIndex) => (
                      <LineView
                          key={lineIndex}
                          line={line}
                          isActive={isActive}
                      />
                  ))
                : words.map((word, wordIndex) => (
                      <Fragment key={wordIndex}>
                          {wordIndex > 0 ? " " : null}
                          <WordSpan
                              wordIndex={wordIndex}
                              text={word}
                              isActive={isActive}
                          />
                      </Fragment>
                  ))}
        </p>
    );
});

interface UrlFormProps {
    onOpen: (videoId: string) => void;
    compact?: boolean;
}

function UrlForm({ onOpen, compact = false }: UrlFormProps) {
    const inputId = useId();
    const errorId = `${inputId}-error`;
    const [value, setValue] = useState("");
    const [error, setError] = useState<string | null>(null);

    const submit = useCallback(
        (raw: string) => {
            const videoId = extractVideoId(raw);
            if (!videoId) {
                setError("That doesn't look like a YouTube link.");
                return;
            }
            setError(null);
            setValue("");
            onOpen(videoId);
        },
        [onOpen],
    );

    return (
        <form
            className={compact ? "url-form url-form-compact" : "url-form"}
            onSubmit={(event) => {
                event.preventDefault();
                submit(value);
            }}
            noValidate
        >
            <div className="url-row">
                <label className="visually-hidden" htmlFor={inputId}>
                    YouTube link
                </label>
                <input
                    id={inputId}
                    type="text"
                    name="video-url"
                    inputMode="url"
                    autoComplete="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    placeholder="https://youtu.be/…"
                    value={value}
                    aria-invalid={error ? true : undefined}
                    aria-describedby={errorId}
                    onChange={(event) => {
                        setValue(event.target.value);
                        if (error) {
                            setError(null);
                        }
                    }}
                    onPaste={(event) => {
                        const pasted = event.clipboardData.getData("text");
                        const videoId = extractVideoId(pasted);
                        if (videoId) {
                            event.preventDefault();
                            submit(pasted);
                        }
                    }}
                />
                <button type="submit">Read</button>
            </div>
            <p
                className="url-error"
                id={errorId}
                role="status"
                aria-live="polite"
            >
                {error}
            </p>
        </form>
    );
}

interface CaptionsFileButtonProps {
    label: string;
    className?: string;
    onFile: (file: File) => void;
}

function CaptionsFileButton({
    label,
    className = "local-button",
    onFile,
}: CaptionsFileButtonProps) {
    const inputRef = useRef<HTMLInputElement | null>(null);
    return (
        <>
            <button
                type="button"
                className={className}
                onClick={() => inputRef.current?.click()}
            >
                {label}
            </button>
            <input
                ref={inputRef}
                className="visually-hidden"
                type="file"
                accept=".vtt,.srt,text/vtt,application/x-subrip"
                tabIndex={-1}
                onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (file) {
                        onFile(file);
                    }
                }}
            />
        </>
    );
}

interface LandingViewProps {
    onOpen: (videoId: string) => void;
    onFile: (file: File) => void;
    fileMessage: string | null;
}

function LandingView({ onOpen, onFile, fileMessage }: LandingViewProps) {
    return (
        <main id="main-content" tabIndex={-1} className="page landing">
            <h1 className="visually-hidden">Video to essay</h1>
            <p className="landing-intro">
                Paste a YouTube link. The transcript becomes an essay. Press
                play and the words light up as they're spoken. Click any word
                to jump there.
            </p>
            <UrlForm onOpen={onOpen} />
            <section className="samples" aria-labelledby="samples-heading">
                <h2 id="samples-heading">Or read one of these</h2>
                <ul className="sample-list">
                    {VIDEO_ESSAY_SAMPLES.map((sample) => (
                        <li key={sample.videoId}>
                            <a
                                className="sample-link"
                                href={`?v=${sample.videoId}`}
                                onClick={(event) => {
                                    event.preventDefault();
                                    onOpen(sample.videoId);
                                }}
                            >
                                <span className="sample-title">
                                    {sample.title}
                                </span>
                                <span className="sample-speaker">
                                    {sample.speaker}
                                </span>
                            </a>
                        </li>
                    ))}
                </ul>
            </section>
            <div className="local-option">
                <CaptionsFileButton
                    label="Or open a local .vtt / .srt captions file"
                    onFile={onFile}
                />
                {fileMessage ? (
                    <p
                        className="file-message"
                        role="status"
                        aria-live="polite"
                    >
                        {fileMessage}
                    </p>
                ) : null}
            </div>
        </main>
    );
}

interface LoadingEssayProps {
    videoId: string;
    backupStarted: boolean;
}

function LoadingEssay({ videoId, backupStarted }: LoadingEssayProps) {
    return (
        <main id="main-content" tabIndex={-1} className="page page-reader">
            <div className="reader-layout">
                <div className="inert-wrapper" inert>
                    <PlayerCard
                        posterUrl={getPosterUrl(videoId)}
                        watchUrl={getWatchUrl(videoId)}
                        durationS={0}
                        playback={null}
                    />
                </div>
                <div className="essay-column" aria-busy="true">
                    <output className="essay-meta">
                        {backupStarted
                            ? "The main transcript service is busy. Trying backup servers…"
                            : "Reading the transcript…"}
                    </output>
                    <div className="dinkus" aria-hidden="true">
                        * * *
                    </div>
                    {[6, 5, 7].map((lineCount, paragraphIndex) => (
                        <div
                            className="skeleton-paragraph"
                            key={paragraphIndex}
                            aria-hidden="true"
                        >
                            {Array.from(
                                { length: lineCount },
                                (_, lineIndex) => (
                                    <div
                                        className={
                                            lineIndex === lineCount - 1
                                                ? "skeleton-line skeleton-line-short"
                                                : "skeleton-line"
                                        }
                                        key={lineIndex}
                                    />
                                ),
                            )}
                        </div>
                    ))}
                </div>
            </div>
        </main>
    );
}

type AsrStatusKind = "idle" | "running" | "error";

interface AsrState {
    status: AsrStatusKind;
    progress: TranscriptionProgress;
    error: string | null;
}

const INITIAL_ASR_PROGRESS: TranscriptionProgress = {
    stage: "fetching",
    progress: 0,
    detail: "Fetching audio…",
    completedChunks: 0,
    totalChunks: 0,
};

const IDLE_ASR_STATE: AsrState = {
    status: "idle",
    progress: INITIAL_ASR_PROGRESS,
    error: null,
};

function createBareSource(videoId: string): VideoSource {
    return {
        videoId,
        title: "",
        author: "",
        durationS: 0,
        cues: null,
        languageCode: null,
        asrModelId: null,
        transcriptError: null,
        isTranscriptErrorRetryable: false,
    };
}

interface InlineAsrBarProps {
    state: AsrState;
    enhanced: boolean;
    canEnhance: boolean;
    videoId: string;
    onShare: () => void;
    onFinish: () => void;
    sharing: boolean;
    onStart: () => void;
    onCancel: () => void;
    onDismiss?: () => void;
}

function InlineAsrBar({
    state,
    enhanced,
    canEnhance,
    videoId, onShare, onFinish, sharing,
    onStart,
    onCancel,
    onDismiss,
}: InlineAsrBarProps) {
    const running = state.status === "running";
    const error = state.status === "error";
    const offerTab = canShareTab() && (!running || (!sharing && state.progress.stage === "fetching"));
    if (enhanced && !running && !error) return null;
    return (
        <div className="asr-bar">
            <span role="status">{running ? state.progress.detail : state.error}</span>
            {running ? (
                <>
                    {sharing && <button type="button" className="inline-action" onClick={onFinish}>
                        Finish
                    </button>}
                    <button type="button" className="inline-action" onClick={onCancel}>Cancel</button>
                </>
            ) : canEnhance ? (
                <button type="button" className="inline-action" onClick={onStart}>
                    {error ? "Try again" : "Enhance transcript"}
                </button>
            ) : null}
            {offerTab && (
                <details className="tab-help">
                    <summary className="inline-action">Transcribe a YouTube tab</summary>
                    <p>
                        <a className="inline-action" href={getWatchUrl(videoId)} target="_blank" rel="noreferrer">
                            Open the video in a new tab
                        </a> and pause at the start. Choose that tab with “Share tab audio” on,
                        then play at 1×. Stop sharing when it ends. Only audio is processed, on this device.
                    </p>
                    <button type="button" className="pill-button" onClick={onShare}>Share tab audio</button>
                </details>
            )}
            {error && !canShareTab() && <span>For tab audio, open this page in desktop Chrome or Edge.</span>}
            {error && onDismiss && <button type="button" className="inline-action" onClick={onDismiss}>Dismiss</button>}
        </div>
    );
}

interface ErrorViewProps {
    tabActions: Pick<InlineAsrBarProps, "onShare" | "onFinish" | "sharing">;
    videoId: string;
    source: VideoSource | null;
    reason: string;
    canRetry: boolean;
    fileMessage: string | null;
    asrState: AsrState;
    onRetry: () => void;
    onFile: (file: File) => void;
    onOpen: (videoId: string) => void;
    onTranscribe: () => void;
    onCancelTranscription: () => void;
}

function ErrorView({
    tabActions,
    videoId,
    source,
    reason,
    canRetry,
    fileMessage,
    asrState,
    onRetry,
    onFile,
    onOpen,
    onTranscribe,
    onCancelTranscription,
}: ErrorViewProps) {
    const byline = source
        ? [source.author, source.title].filter(Boolean).join(", ")
        : "";
    const isTranscribing = asrState.status === "running";
    return (
        <main id="main-content" tabIndex={-1} className="page page-reader">
            <h1 className="visually-hidden">
                {source?.title || "Video to essay"}
            </h1>
            <div className="reader-layout">
                <div className="inert-wrapper" inert>
                    <PlayerCard
                        posterUrl={getPosterUrl(videoId)}
                        watchUrl={getWatchUrl(videoId)}
                        durationS={0}
                        playback={null}
                    />
                </div>
                <div className="essay-column">
                    {byline ? <div className="essay-meta">{byline}</div> : null}
                    <div className="fallback-block">
                        <p
                            className="essay-meta"
                            role="status"
                            aria-live="polite"
                        >
                            {reason} Choose a .vtt or .srt captions file for
                            this video, or transcribe the audio in your browser.
                        </p>
                        <div className="fallback-actions">
                            {canRetry ? (
                                <button
                                    type="button"
                                    className="pill-button"
                                    onClick={onRetry}
                                >
                                    Try again
                                </button>
                            ) : null}
                            <button
                                type="button"
                                className="pill-button"
                                onClick={onTranscribe}
                                disabled={isTranscribing}
                            >
                                Transcribe in browser
                            </button>
                            <CaptionsFileButton
                                label="Choose captions file…"
                                className="pill-button"
                                onFile={onFile}
                            />
                        </div>
                        <InlineAsrBar
                            state={asrState}
                            videoId={videoId}
                            {...tabActions}
                            enhanced={false}
                            canEnhance={false}
                            onStart={onTranscribe}
                            onCancel={onCancelTranscription}
                        />
                        {fileMessage ? (
                            <p
                                className="essay-meta"
                                role="status"
                                aria-live="polite"
                            >
                                {fileMessage}
                            </p>
                        ) : null}
                    </div>
                    <UrlForm onOpen={onOpen} compact />
                </div>
            </div>
        </main>
    );
}

const EMPTY_PARAGRAPHS: EssayParagraph[] = [];

function readVideoIdFromLocation(): string | null {
    const params = new URLSearchParams(window.location.search);
    const value = params.get("v");
    if (!value) {
        return null;
    }
    return extractVideoId(value);
}

type ViewKind = "landing" | "loading" | "reading" | "error";
type StatusKind = "idle" | "loading" | "ready" | "error";

export default function App() {
    const [videoId, setVideoId] = useState<string | null>(
        readVideoIdFromLocation,
    );
    const [localSource, setLocalSource] = useState<VideoSource | null>(null);
    const [source, setSource] = useState<VideoSource | null>(null);
    const [status, setStatus] = useState<StatusKind>("idle");
    const [backupStarted, setBackupStarted] = useState(false);
    const [fatalError, setFatalError] = useState<string | null>(null);
    const [reloadCount, setReloadCount] = useState(0);
    const [fileMessage, setFileMessage] = useState<string | null>(null);
    const [durationS, setDurationS] = useState(0);
    const [activeParagraph, setActiveParagraph] = useState(-1);
    const [asrState, setAsrState] = useState<AsrState>(IDLE_ASR_STATE);

    const playerMountRef = useRef<HTMLDivElement | null>(null);
    const timeLabelRef = useRef<HTMLSpanElement | null>(null);
    const seekRef = useRef<HTMLDivElement | null>(null);
    const seekFillRef = useRef<HTMLDivElement | null>(null);
    const essayBodyRef = useRef<HTMLDivElement | null>(null);
    const narrationRef = useRef<NarrationController | null>(null);
    const topFadeRef = useRef<HTMLDivElement | null>(null);
    const bottomFadeRef = useRef<HTMLDivElement | null>(null);
    const sourceRef = useRef<VideoSource | null>(null);
    const paragraphsRef = useRef<readonly EssayParagraph[]>(EMPTY_PARAGRAPHS);
    const durationRef = useRef(0);
    const transcriptionRef = useRef<TranscriptionHandle | null>(null);
    const transcriptionRunRef = useRef(0);
    const baseCuesRef = useRef<Cue[] | null>(null);
    const enhancedCuesRef = useRef<Cue[]>([]);

    const playback = useMemo<PlaybackController | null>(
        () => (videoId ? createPlaybackController() : null),
        [videoId],
    );
    const [sharing, setSharing] = useState(false);
    const playerVideoId = localSource ? null : videoId;

    useLayoutEffect(() => {
        sourceRef.current = source;
    }, [source]);

    const restoreBaseCues = useCallback(() => {
        const base = baseCuesRef.current;
        const previous = sourceRef.current;
        baseCuesRef.current = null;
        enhancedCuesRef.current = [];
        if (!previous) return;
        if (!base?.length) {
            setSource({ ...previous, cues: null });
            setStatus("error");
            return;
        }
        const restored: VideoSource = { ...previous, cues: [...base] };
        sourceRef.current = restored;
        setSource(restored);
    }, []);

    const stopTranscription = useCallback(
        (shouldRestoreCues = true) => {
            transcriptionRunRef.current += 1;
            const handle = transcriptionRef.current;
            transcriptionRef.current = null;
            handle?.cancel();
            if (shouldRestoreCues) {
                restoreBaseCues();
            } else {
                baseCuesRef.current = null;
                enhancedCuesRef.current = [];
            }
            setAsrState(IDLE_ASR_STATE);
        },
        [restoreBaseCues],
    );

    const startTranscription = useCallback((shareTab = false) => {
        if (!playerVideoId || transcriptionRef.current) {
            return;
        }
        transcriptionRunRef.current += 1;
        const runId = transcriptionRunRef.current;
        setSharing(shareTab);
        const currentCues = sourceRef.current?.cues ?? null;
        baseCuesRef.current = currentCues ? [...currentCues] : null;
        enhancedCuesRef.current = [];
        setAsrState({
            status: "running",
            progress: INITIAL_ASR_PROGRESS,
            error: null,
        });
        let active = true;
        const isCurrent = () => active && transcriptionRunRef.current === runId;
        const commitCues = (nextCues: Cue[]) => {
            const previous = sourceRef.current ?? createBareSource(playerVideoId);
            const updated: VideoSource = { ...previous, cues: nextCues };
            sourceRef.current = updated;
            setSource(updated);
            setStatus("ready");
            setFatalError(null);
        };
        const handle = startBrowserTranscription({
            shareTab,
            videoId: playerVideoId,
            onProgress: (progress) => {
                if (!isCurrent()) {
                    return;
                }
                setAsrState({ status: "running", progress, error: null });
            },
            onChunk: (cue, throughS) => {
                if (!isCurrent()) {
                    return;
                }
                if (cue) {
                    enhancedCuesRef.current.push(cue);
                }
                if (enhancedCuesRef.current.length === 0) {
                    return;
                }
                commitCues(
                    mergeProgressiveCues(
                        baseCuesRef.current,
                        enhancedCuesRef.current,
                        throughS,
                    ),
                );
            },
            onComplete: (allCues, audioDurationS) => {
                if (!isCurrent()) {
                    return;
                }
                active = false;
                transcriptionRef.current = null;
                baseCuesRef.current = null;
                enhancedCuesRef.current = [];
                if (shareTab) {
                    // The user may stop at any point. Keep the merged text for this visit only.
                    setAsrState(IDLE_ASR_STATE);
                    return;
                }
                const previous =
                    sourceRef.current ?? createBareSource(playerVideoId);
                const updated: VideoSource = {
                    ...previous,
                    cues: allCues,
                    durationS: previous.durationS || audioDurationS,
                    languageCode: previous.languageCode ?? "en",
                    asrModelId: ASR_MODEL_ID,
                    transcriptError: null,
                    isTranscriptErrorRetryable: false,
                };
                sourceRef.current = updated;
                setSource(updated);
                setStatus("ready");
                setFatalError(null);
                setAsrState(IDLE_ASR_STATE);
                void writeCachedSource(updated);
            },
            onError: (message) => {
                if (!isCurrent()) {
                    return;
                }
                active = false;
                transcriptionRef.current = null;
                restoreBaseCues();
                setAsrState({
                    status: "error",
                    progress: INITIAL_ASR_PROGRESS,
                    error: message,
                });
            },
            onCancel: () => {
                if (!isCurrent()) {
                    return;
                }
                active = false;
                transcriptionRef.current = null;
                restoreBaseCues();
                setAsrState(IDLE_ASR_STATE);
            },
        });
        transcriptionRef.current = active ? handle : null;
    }, [playerVideoId, restoreBaseCues]);

    useEffect(() => {
        return () => {
            transcriptionRunRef.current += 1;
            transcriptionRef.current?.cancel();
            transcriptionRef.current = null;
        };
    }, []);

    const openVideo = useCallback(
        (nextVideoId: string) => {
            stopTranscription(false);
            setLocalSource(null);
            setFileMessage(null);
            setSource(null);
            setStatus("loading");
            setBackupStarted(false);
            setFatalError(null);
            setDurationS(0);
            setActiveParagraph(-1);
            setVideoId(nextVideoId);
            const url = new URL(window.location.href);
            url.searchParams.set("v", nextVideoId);
            window.history.pushState({ videoId: nextVideoId }, "", url);
            window.scrollTo({ top: 0 });
        },
        [stopTranscription],
    );

    const goHome = useCallback(() => {
        stopTranscription(false);
        setLocalSource(null);
        setFileMessage(null);
        setSource(null);
        setStatus("idle");
        setBackupStarted(false);
        setFatalError(null);
        setDurationS(0);
        setActiveParagraph(-1);
        setVideoId(null);
        const url = new URL(window.location.href);
        url.searchParams.delete("v");
        window.history.pushState({}, "", url);
        window.scrollTo({ top: 0 });
    }, [stopTranscription]);

    useEffect(() => {
        const onPopState = () => {
            stopTranscription(false);
            const nextVideoId = readVideoIdFromLocation();
            setLocalSource(null);
            setFileMessage(null);
            setSource(null);
            setStatus(nextVideoId ? "loading" : "idle");
            setFatalError(null);
            setBackupStarted(false);
            setDurationS(0);
            setActiveParagraph(-1);
            setVideoId(nextVideoId);
        };
        window.addEventListener("popstate", onPopState);
        return () => window.removeEventListener("popstate", onPopState);
    }, [stopTranscription]);

    useEffect(() => {
        if (!videoId) {
            return;
        }
        setStatus("loading");
        setBackupStarted(false);
        void loadYouTubeIframeApi().catch(() => undefined);
        const fontReady =
            typeof document !== "undefined" && document.fonts
                ? document.fonts.load('18px "Newsreader"').catch(() => undefined)
                : Promise.resolve();
        const controller = new AbortController();
        let cancelled = false;
        loadVideoSource(videoId, controller.signal, () => {
            if (!cancelled) {
                setBackupStarted(true);
            }
        })
            .then(async (next) => {
                await Promise.all([
                    fontReady,
                    preloadHyphenator(next.languageCode),
                ]);
                if (cancelled) {
                    return;
                }
                setSource(next);
                setStatus("ready");
            })
            .catch((error: unknown) => {
                if (cancelled) {
                    return;
                }
                setFatalError(
                    error instanceof Error
                        ? error.message
                        : "Couldn't load this video.",
                );
                setStatus("error");
            });
        return () => {
            cancelled = true;
            controller.abort();
        };
    }, [videoId, reloadCount]);

    const activeSource = localSource ?? source;
    const cues = activeSource?.cues ?? null;
    const languageCode = activeSource?.languageCode ?? null;

    const paragraphs = useMemo<EssayParagraph[]>(() => {
        if (!cues || cues.length === 0) {
            return EMPTY_PARAGRAPHS;
        }
        return buildParagraphs(cues, 0);
    }, [cues]);

    const paragraphWords = useMemo(
        () =>
            paragraphs.map((paragraph) =>
                paragraph.words.map((word) => word.text),
            ),
        [paragraphs],
    );

    const cueDurationS = useMemo(() => {
        if (!cues || cues.length === 0) {
            return 0;
        }
        return cues[cues.length - 1]?.endS ?? 0;
    }, [cues]);

    const displayDurationS =
        durationS > 0
            ? durationS
            : cueDurationS || activeSource?.durationS || 0;

    useLayoutEffect(() => {
        durationRef.current = displayDurationS;
    }, [displayDurationS]);

    useEffect(() => {
        if (!cues || cues.length === 0) {
            return;
        }
        void preloadHyphenator(languageCode);
    }, [cues, languageCode]);

    const handleMetaReady = useCallback(
        (meta: { title: string; author: string }) => {
            setSource((previous) => {
                if (!previous) {
                    return previous;
                }
                const title = previous.title || meta.title;
                const author = previous.author || meta.author;
                if (
                    title === previous.title &&
                    author === previous.author
                ) {
                    return previous;
                }
                return { ...previous, title, author };
            });
        },
        [],
    );

    let view: ViewKind = "landing";
    if (localSource) {
        view = "reading";
    } else if (!videoId) {
        view = "landing";
    } else if (status === "ready" && source) {
        view = source.cues && source.cues.length > 0 ? "reading" : "error";
    } else if (status === "error") {
        view = "error";
    } else {
        view = "loading";
    }

    useEffect(() => {
        if (view !== "reading" || !playback) {
            return;
        }
        const sync = () => {
            const nextDuration = playback.getDurationS();
            setDurationS(nextDuration);
            writePlaybackChrome(
                playback.getTimeS(),
                nextDuration || durationRef.current,
                { timeLabelRef, seekRef, seekFillRef },
            );
        };
        sync();
        return playback.subscribe(sync);
    }, [view, playback]);

    const handleFrame = useCallback(
        (timeS: number) => {
            const effectiveDuration =
                playback?.getDurationS() || durationRef.current;
            writePlaybackChrome(timeS, effectiveDuration, {
                timeLabelRef,
                seekRef,
                seekFillRef,
            });
        },
        [playback],
    );

    useLayoutEffect(() => {
        paragraphsRef.current = paragraphs;
        narrationRef.current?.updateParagraphs(paragraphs);
    }, [paragraphs]);

    useEffect(() => {
        const root = essayBodyRef.current;
        if (
            view !== "reading" ||
            !root ||
            !playback ||
            paragraphsRef.current.length === 0
        ) {
            return;
        }
        const controller = createNarrationController({
            root,
            paragraphs: paragraphsRef.current,
            playback,
            onActiveParagraphChange: (index) => {
                setActiveParagraph(index);
            },
            onFrame: handleFrame,
        });
        narrationRef.current = controller;
        return () => {
            narrationRef.current = null;
            controller.dispose();
        };
    }, [view, playback, handleFrame]);

    useLayoutEffect(() => {
        narrationRef.current?.refresh();
    }, [activeParagraph]);

    useEffect(() => {
        if (view !== "reading" || !playback) {
            return;
        }
        const onKeyDown = (event: KeyboardEvent) => {
            if (
                event.defaultPrevented ||
                event.repeat ||
                event.metaKey ||
                event.ctrlKey ||
                event.altKey
            ) {
                return;
            }
            if (event.target instanceof HTMLElement) {
                const ignored = event.target.closest(
                    "input, textarea, select, button, a, [role='slider'], " +
                        "[contenteditable='true']",
                );
                if (ignored) {
                    return;
                }
            }
            const seekBy = (deltaS: number) => {
                const activeDuration = playback.getDurationS();
                const target = playback.getTimeS() + deltaS;
                const clamped = Math.min(
                    Math.max(target, 0),
                    activeDuration > 0 ? activeDuration : Math.max(target, 0),
                );
                playback.seek(clamped, true);
            };
            switch (event.key) {
                case " ":
                    event.preventDefault();
                    playback.toggle();
                    break;
                case "ArrowLeft":
                    event.preventDefault();
                    seekBy(-SEEK_STEP_S);
                    break;
                case "ArrowRight":
                    event.preventDefault();
                    seekBy(SEEK_STEP_S);
                    break;
                case "m":
                case "M":
                    event.preventDefault();
                    playback.toggleMute();
                    break;
                default:
                    break;
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [view, playback]);

    useEffect(() => {
        const root = document.documentElement;
        let idleTimer = 0;
        let frameId = 0;
        let scrolling = false;
        const paintFades = () => {
            frameId = 0;
            const scrollTop = Math.max(0, root.scrollTop);
            const remaining = Math.max(
                0,
                root.scrollHeight - root.clientHeight - scrollTop,
            );
            const active = scrolling && document.hasFocus() && !document.hidden;
            const topOpacity = active
                ? Math.min(scrollTop / PAGE_SCROLL_FADE_HEIGHT_PX, 1)
                : 0;
            const bottomOpacity = active
                ? Math.min(remaining / PAGE_SCROLL_FADE_HEIGHT_PX, 1)
                : 0;
            if (topFadeRef.current) {
                topFadeRef.current.style.opacity = String(topOpacity);
            }
            if (bottomFadeRef.current) {
                bottomFadeRef.current.style.opacity = String(bottomOpacity);
            }
        };
        const schedulePaint = () => {
            if (frameId === 0) {
                frameId = window.requestAnimationFrame(paintFades);
            }
        };
        const stopScroll = () => {
            scrolling = false;
            window.clearTimeout(idleTimer);
            schedulePaint();
        };
        const onScroll = () => {
            scrolling = true;
            window.clearTimeout(idleTimer);
            schedulePaint();
            idleTimer = window.setTimeout(
                stopScroll,
                PAGE_SCROLL_FADE_IDLE_DELAY_MS,
            );
        };
        const onFocusChange = (event?: Event) => {
            const focused =
                event?.type !== "blur" &&
                (event?.type === "focus" || document.hasFocus()) &&
                !document.hidden;
            root.toggleAttribute("data-page-focused", focused);
            if (!focused) {
                stopScroll();
            }
        };
        onFocusChange();
        window.addEventListener("scroll", onScroll, { passive: true });
        window.addEventListener("resize", schedulePaint);
        window.addEventListener("focus", onFocusChange);
        window.addEventListener("blur", onFocusChange);
        document.addEventListener("visibilitychange", onFocusChange);
        return () => {
            window.clearTimeout(idleTimer);
            if (frameId !== 0) {
                window.cancelAnimationFrame(frameId);
            }
            window.removeEventListener("scroll", onScroll);
            window.removeEventListener("resize", schedulePaint);
            window.removeEventListener("focus", onFocusChange);
            window.removeEventListener("blur", onFocusChange);
            document.removeEventListener("visibilitychange", onFocusChange);
            root.removeAttribute("data-page-focused");
        };
    }, [view]);

    useEffect(() => {
        const title = activeSource?.title;
        document.title = title ? `${title} — Video to essay` : "Video to essay";
    }, [activeSource]);

    const handleFile = useCallback(
        async (file: File) => {
            stopTranscription(false);
            setFileMessage(null);
            let text = "";
            try {
                text = await file.text();
            } catch {
                setFileMessage("Couldn't read that file.");
                return;
            }
            const fileCues = parseCaptions(text);
            if (fileCues.length === 0) {
                setFileMessage(
                    "Couldn't find captions in that file. Try a .vtt or .srt export.",
                );
                return;
            }
            const lastCue = fileCues[fileCues.length - 1];
            const nextDurationS = lastCue?.endS ?? 0;
            if (videoId) {
                const next: VideoSource = {
                    videoId,
                    title:
                        source?.title ||
                        file.name.replace(/\.[^.]+$/, ""),
                    author: source?.author ?? "",
                    durationS: nextDurationS,
                    cues: fileCues,
                    languageCode: source?.languageCode ?? null,
                    transcriptError: null,
                    isTranscriptErrorRetryable: false,
                };
                setSource(next);
                setStatus("ready");
                setFatalError(null);
                setActiveParagraph(-1);
                void writeCachedSource(next);
                return;
            }
            const local: VideoSource = {
                videoId: `local:${file.name}`,
                title: file.name.replace(/\.[^.]+$/, ""),
                author: "Local captions",
                durationS: nextDurationS,
                cues: fileCues,
                languageCode: null,
                transcriptError: null,
                isTranscriptErrorRetryable: false,
            };
            setLocalSource(local);
            setSource(local);
            setStatus("ready");
            setFatalError(null);
            setActiveParagraph(-1);
            void writeCachedSource(local);
        },
        [videoId, source, stopTranscription],
    );

    const retry = useCallback(() => {
        stopTranscription(false);
        setReloadCount((count) => count + 1);
        setFileMessage(null);
    }, [stopTranscription]);

    const byline = activeSource
        ? [activeSource.author, activeSource.title].filter(Boolean).join(", ")
        : "";
    const reason =
        source?.transcriptError ??
        fatalError ??
        "Couldn't read this video's transcript.";
    const canRetry = source ? source.isTranscriptErrorRetryable : true;
    const asrEnhanced = activeSource?.asrModelId === ASR_MODEL_ID;
    const tabActions = {
        sharing,
        onShare: () => {
            if (transcriptionRef.current) stopTranscription(true);
            startTranscription(true);
        },
        onFinish: () => {
            setSharing(false);
            transcriptionRef.current?.finish();
        },
    };
    const showAsrStrip =
        playerVideoId !== null &&
        (asrState.status === "running" ||
            (asrState.status === "error" && asrState.error !== null) ||
            !asrEnhanced);

    return (
        <>
            <div
                ref={topFadeRef}
                className="page-fade page-fade-top"
                data-page-scroll-fade="top"
                aria-hidden="true"
                style={{
                    height: `calc(${PAGE_SCROLL_FADE_HEIGHT_PX}px + env(safe-area-inset-top))`,
                }}
            />
            <div
                ref={bottomFadeRef}
                className="page-fade page-fade-bottom"
                data-page-scroll-fade="bottom"
                aria-hidden="true"
                style={{
                    height: `calc(${PAGE_SCROLL_FADE_HEIGHT_PX}px + env(safe-area-inset-bottom))`,
                }}
            />
            {view === "landing" ? (
                <LandingView
                    onOpen={openVideo}
                    onFile={handleFile}
                    fileMessage={fileMessage}
                />
            ) : null}
            {view === "loading" && videoId ? (
                <LoadingEssay videoId={videoId} backupStarted={backupStarted} />
            ) : null}
            {view === "error" && videoId ? (
                <ErrorView
                    videoId={videoId}
                    source={source}
                    reason={reason}
                    canRetry={canRetry}
                    fileMessage={fileMessage}
                    asrState={asrState}
                    onRetry={retry}
                    onFile={handleFile}
                    onOpen={openVideo}
                    tabActions={tabActions}
                    onTranscribe={() => startTranscription()}
                    onCancelTranscription={() => stopTranscription(true)}
                />
            ) : null}
            {view === "reading" ? (
                <main
                    id="main-content"
                    tabIndex={-1}
                    className={playerVideoId ? "page page-reader" : "page"}
                >
                    <h1 className="visually-hidden">
                        {activeSource?.title || "Video to essay"}
                    </h1>
                    <div
                        className={
                            playerVideoId
                                ? "reader-layout"
                                : "reader-layout reader-layout-solo"
                        }
                    >
                        {playerVideoId ? (
                            <PlayerCard
                                posterUrl={getPosterUrl(playerVideoId)}
                                watchUrl={getWatchUrl(playerVideoId)}
                                durationS={displayDurationS}
                                playback={playback}
                                mountRef={playerMountRef}
                                timeLabelRef={timeLabelRef}
                                seekRef={seekRef}
                                seekFillRef={seekFillRef}
                            />
                        ) : null}
                        <div
                            className="essay-column"
                            data-playable={playerVideoId ? "true" : "false"}
                            ref={essayBodyRef}
                        >
                            {byline || showAsrStrip ? (
                                <div className="essay-header-group">
                                    {byline ? (
                                        <div className="essay-meta">
                                            {byline}
                                        </div>
                                    ) : null}
                                    {playerVideoId ? (
                                        <InlineAsrBar
                                            state={asrState}
                                            enhanced={asrEnhanced}
                                            videoId={playerVideoId}
                                            {...tabActions}
                                            canEnhance
                                            onStart={() => startTranscription()}
                                            onCancel={() =>
                                                stopTranscription(true)
                                            }
                                            onDismiss={() => {
                                                setAsrState(IDLE_ASR_STATE);
                                            }}
                                        />
                                    ) : null}
                                </div>
                            ) : null}
                            <div className="dinkus" aria-hidden="true">
                                * * *
                            </div>
                            {paragraphs.map((_paragraph, paragraphIndex) => (
                                <Fragment key={paragraphIndex}>
                                    <JustifiedParagraph
                                        index={paragraphIndex}
                                        words={
                                            paragraphWords[paragraphIndex] ?? []
                                        }
                                        languageCode={languageCode}
                                        isActive={
                                            activeParagraph === paragraphIndex
                                        }
                                    />
                                    {paragraphIndex < paragraphs.length - 1 ? (
                                        <div
                                            className="dinkus"
                                            aria-hidden="true"
                                        >
                                            * * *
                                        </div>
                                    ) : null}
                                </Fragment>
                            ))}
                            <div className="dinkus" aria-hidden="true">
                                * * *
                            </div>
                            <button
                                type="button"
                                className="essay-meta read-another"
                                onClick={goHome}
                            >
                                Read another video
                            </button>
                        </div>
                    </div>
                </main>
            ) : null}
            {view === "reading" && playerVideoId && playback ? (
                <YouTubePlayer
                    videoId={playerVideoId}
                    playback={playback}
                    mountRef={playerMountRef}
                    onMetaReady={handleMetaReady}
                />
            ) : null}
        </>
    );
}
