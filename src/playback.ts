import {
    NARRATION_CLOCK_CORRECTION_FRACTION,
    NARRATION_CLOCK_RESYNC_S,
    NARRATION_PLAY_CONFIRM_TIMEOUT_MS,
    NARRATION_SEEK_CONFIRM_TOLERANCE_S,
    NARRATION_SEEK_RETRY_MS,
    PLAYBACK_RATES,
    YOUTUBE_ORIGIN,
    YOUTUBE_PLAYER_STATE_BUFFERING,
    YOUTUBE_PLAYER_STATE_ENDED,
    YOUTUBE_PLAYER_STATE_PAUSED,
    YOUTUBE_PLAYER_STATE_PLAYING,
} from "./constants";

export interface YouTubePlayerInstance {
    getCurrentTime: () => number;
    getDuration: () => number;
    getPlayerState: () => number;
    getIframe: () => HTMLIFrameElement;
    getVideoData?: () => { title?: string; author?: string };
    playVideo: () => void;
    pauseVideo: () => void;
    mute: () => void;
    unMute: () => void;
    setPlaybackRate: (rate: number) => void;
    seekTo: (seconds: number, allowSeekAhead?: boolean) => void;
    destroy: () => void;
}

export interface YouTubeApi {
    Player: new (
        element: HTMLElement,
        options: {
            videoId: string;
            host: string;
            width: string;
            height: string;
            playerVars: Record<string, number | string>;
            events: {
                onReady?: () => void;
                onStateChange?: (event: { data: number }) => void;
                onError?: () => void;
            };
        },
    ) => YouTubePlayerInstance;
}

export interface PlaybackController {
    attachPlayer: (player: YouTubePlayerInstance | null) => void;
    handlePlayerStateChange: (state: number) => void;
    handlePlayerBlocked: () => void;
    subscribe: (listener: () => void) => () => void;
    isReady: () => boolean;
    isBlocked: () => boolean;
    isPlaying: () => boolean;
    getTimeS: () => number;
    getDurationS: () => number;
    getVideoMeta: () => { title: string; author: string };
    play: () => void;
    pause: () => void;
    toggle: () => void;
    isMuted: () => boolean;
    toggleMute: () => void;
    getRate: () => number;
    cycleRate: () => void;
    seek: (timeS: number, allowSeekAhead?: boolean) => void;
}

interface YouTubeWindow extends Window {
    YT?: YouTubeApi;
    onYouTubeIframeAPIReady?: () => void;
}

const YOUTUBE_IFRAME_API_SRC = `${YOUTUBE_ORIGIN}/iframe_api`;

let apiPromise: Promise<YouTubeApi> | null = null;

function readYouTubeWindow(): YouTubeWindow | null {
    if (typeof window === "undefined") {
        return null;
    }
    return window as unknown as YouTubeWindow;
}

export function loadYouTubeIframeApi(): Promise<YouTubeApi> {
    const scoped = readYouTubeWindow();
    if (!scoped) {
        return Promise.reject(new Error("The YouTube API needs a browser window."));
    }
    if (scoped.YT?.Player) {
        return Promise.resolve(scoped.YT);
    }
    if (apiPromise) {
        return apiPromise;
    }
    apiPromise = new Promise<YouTubeApi>((resolve, reject) => {
        const previousReady = scoped.onYouTubeIframeAPIReady;
        scoped.onYouTubeIframeAPIReady = () => {
            previousReady?.();
            const api = scoped.YT;
            if (api?.Player) {
                resolve(api);
                return;
            }
            apiPromise = null;
            reject(new Error("The YouTube API loaded without a player."));
        };
        const existingScript = document.querySelector(
            `script[src="${YOUTUBE_IFRAME_API_SRC}"]`,
        );
        if (existingScript) {
            return;
        }
        const script = document.createElement("script");
        script.src = YOUTUBE_IFRAME_API_SRC;
        script.async = true;
        script.addEventListener("error", () => {
            apiPromise = null;
            script.remove();
            reject(new Error("Couldn't load the YouTube iframe API."));
        });
        document.head.append(script);
    });
    return apiPromise;
}

export function createPlaybackController(): PlaybackController {
    const listeners = new Set<() => void>();
    const defaultRate = PLAYBACK_RATES[0] ?? 1;
    let player: YouTubePlayerInstance | null = null;
    let ready = false;
    let blocked = false;
    let playing = false;
    let muted = false;
    let rate: number = defaultRate;
    let rateIndex = 0;
    let anchorS = 0;
    let anchorPerfMs = 0;
    let clockRunning = false;
    let clockRate: number = defaultRate;
    let lastReportedS = 0;
    let monotonicS = 0;
    let pendingSeekS: number | null = null;
    let lastSeekSentMs = 0;
    let playConfirmTimer: number | null = null;

    const notify = () => {
        for (const listener of [...listeners]) {
            listener();
        }
    };

    const clearPlayTimer = () => {
        if (playConfirmTimer !== null) {
            window.clearTimeout(playConfirmTimer);
            playConfirmTimer = null;
        }
    };

    const readPlayerState = (): number => {
        if (!player) {
            return -1;
        }
        try {
            return player.getPlayerState();
        } catch {
            return -1;
        }
    };

    const readCurrentTime = (): number => {
        if (!player) {
            return lastReportedS;
        }
        try {
            const value = player.getCurrentTime();
            return Number.isFinite(value) ? value : lastReportedS;
        } catch {
            return lastReportedS;
        }
    };

    const reanchor = (timeS: number) => {
        anchorS = timeS;
        anchorPerfMs = performance.now();
    };

    const getTimeS = (): number => {
        if (!player) {
            return 0;
        }
        const now = performance.now();
        const reportedS = readCurrentTime();
        if (pendingSeekS !== null) {
            const targetS = pendingSeekS;
            if (Math.abs(reportedS - targetS) > NARRATION_SEEK_CONFIRM_TOLERANCE_S) {
                const state = readPlayerState();
                const isBuffering = state === YOUTUBE_PLAYER_STATE_BUFFERING;
                if (!isBuffering && now - lastSeekSentMs > NARRATION_SEEK_RETRY_MS) {
                    try {
                        player.seekTo(targetS, true);
                    } catch {
                        // Ignore seeks on a player that is still attaching.
                    }
                    lastSeekSentMs = now;
                }
                return targetS;
            }
            pendingSeekS = null;
            const confirmedPlaying =
                readPlayerState() === YOUTUBE_PLAYER_STATE_PLAYING;
            clockRunning = confirmedPlaying;
            clockRate = rate;
            reanchor(reportedS);
            lastReportedS = reportedS;
            monotonicS = reportedS;
            return reportedS;
        }
        const predicted = clockRunning
            ? anchorS + ((now - anchorPerfMs) / 1000) * clockRate
            : anchorS;
        let nextS = predicted;
        if (reportedS !== lastReportedS) {
            if (Math.abs(reportedS - predicted) > NARRATION_CLOCK_RESYNC_S) {
                nextS = reportedS;
                reanchor(reportedS);
            } else {
                nextS =
                    predicted +
                    (reportedS - predicted) * NARRATION_CLOCK_CORRECTION_FRACTION;
                reanchor(nextS);
            }
            lastReportedS = reportedS;
        }
        monotonicS = Math.max(nextS, monotonicS);
        return monotonicS;
    };

    const applyPlayerSettings = (target: YouTubePlayerInstance) => {
        try {
            if (muted) {
                target.mute();
            } else {
                target.unMute();
            }
            target.setPlaybackRate(rate);
        } catch {
            // Ignore settings on a player that is still attaching.
        }
    };

    const startPlaybackOnPlayer = (target: YouTubePlayerInstance) => {
        applyPlayerSettings(target);
        clearPlayTimer();
        playConfirmTimer = window.setTimeout(() => {
            playConfirmTimer = null;
            if (!playing) {
                return;
            }
            const state = readPlayerState();
            const isAlive =
                state === YOUTUBE_PLAYER_STATE_PLAYING ||
                state === YOUTUBE_PLAYER_STATE_BUFFERING;
            if (isAlive) {
                return;
            }
            blocked = true;
            playing = false;
            clockRunning = false;
            notify();
        }, NARRATION_PLAY_CONFIRM_TIMEOUT_MS);
        try {
            target.playVideo();
        } catch {
            blocked = true;
            playing = false;
            clockRunning = false;
        }
    };

    const attachPlayer = (next: YouTubePlayerInstance | null) => {
        player = next;
        ready = next !== null;
        clearPlayTimer();
        if (next) {
            blocked = false;
            applyPlayerSettings(next);
            const timeS = pendingSeekS ?? readCurrentTime();
            const now = performance.now();
            lastReportedS = timeS;
            monotonicS = timeS;
            anchorS = timeS;
            anchorPerfMs = now;
            if (playing) {
                clockRunning = true;
                clockRate = rate;
                startPlaybackOnPlayer(next);
            } else {
                const state = readPlayerState();
                playing = state === YOUTUBE_PLAYER_STATE_PLAYING;
                clockRunning = playing;
            }
        } else {
            playing = false;
            clockRunning = false;
            anchorS = 0;
            anchorPerfMs = performance.now();
        }
        notify();
    };

    const handlePlayerStateChange = (state: number) => {
        const now = performance.now();
        const timeS = readCurrentTime();
        if (state === YOUTUBE_PLAYER_STATE_PLAYING) {
            playing = true;
            blocked = false;
            clockRunning = true;
            clockRate = rate;
            anchorS = timeS;
            anchorPerfMs = now;
            lastReportedS = timeS;
            clearPlayTimer();
        } else if (state === YOUTUBE_PLAYER_STATE_BUFFERING) {
            clockRunning = false;
            anchorS = timeS;
            anchorPerfMs = now;
        } else if (state === YOUTUBE_PLAYER_STATE_PAUSED) {
            playing = false;
            clockRunning = false;
            anchorS = timeS;
            anchorPerfMs = now;
            clearPlayTimer();
        } else if (state === YOUTUBE_PLAYER_STATE_ENDED) {
            playing = false;
            clockRunning = false;
            clearPlayTimer();
            anchorS = timeS;
            anchorPerfMs = now;
        }
        notify();
    };

    const handlePlayerBlocked = () => {
        blocked = true;
        playing = false;
        clockRunning = false;
        clearPlayTimer();
        notify();
    };

    const play = () => {
        const currentS = getTimeS();
        blocked = false;
        playing = true;
        clockRunning = player !== null;
        clockRate = rate;
        anchorS = currentS;
        anchorPerfMs = performance.now();
        if (player) {
            startPlaybackOnPlayer(player);
        }
        notify();
    };

    const pause = () => {
        clearPlayTimer();
        const timeS = getTimeS();
        playing = false;
        clockRunning = false;
        anchorS = timeS;
        anchorPerfMs = performance.now();
        try {
            player?.pauseVideo();
        } catch {
            // Ignore pauses on a player that is still attaching.
        }
        notify();
    };

    const toggle = () => {
        if (playing) {
            pause();
            return;
        }
        play();
    };

    const toggleMute = () => {
        muted = !muted;
        try {
            if (muted) {
                player?.mute();
            } else {
                player?.unMute();
            }
        } catch {
            // Ignore mute changes on a player that is still attaching.
        }
        notify();
    };

    const cycleRate = () => {
        rateIndex = (rateIndex + 1) % PLAYBACK_RATES.length;
        rate = PLAYBACK_RATES[rateIndex] ?? defaultRate;
        const currentS = getTimeS();
        clockRate = rate;
        anchorS = currentS;
        anchorPerfMs = performance.now();
        try {
            player?.setPlaybackRate(rate);
        } catch {
            // Ignore rate changes on a player that is still attaching.
        }
        notify();
    };

    const seek = (timeS: number, allowSeekAhead = true) => {
        const targetS = Number.isFinite(timeS) ? Math.max(0, timeS) : 0;
        const now = performance.now();
        anchorS = targetS;
        anchorPerfMs = now;
        clockRunning = false;
        monotonicS = targetS;
        lastReportedS = targetS;
        if (!player) {
            pendingSeekS = targetS;
            notify();
            return;
        }
        pendingSeekS = targetS;
        lastSeekSentMs = now;
        try {
            player.seekTo(targetS, allowSeekAhead);
        } catch {
            // Ignore seeks on a player that is still attaching.
        }
        notify();
    };

    const getDurationS = (): number => {
        if (!player) {
            return 0;
        }
        try {
            const value = player.getDuration();
            return Number.isFinite(value) && value > 0 ? value : 0;
        } catch {
            return 0;
        }
    };

    const getVideoMeta = (): { title: string; author: string } => {
        if (!player?.getVideoData) {
            return { title: "", author: "" };
        }
        try {
            const data = player.getVideoData();
            return { title: data?.title ?? "", author: data?.author ?? "" };
        } catch {
            return { title: "", author: "" };
        }
    };

    const subscribe = (listener: () => void) => {
        listeners.add(listener);
        return () => {
            listeners.delete(listener);
        };
    };

    return {
        attachPlayer,
        handlePlayerStateChange,
        handlePlayerBlocked,
        subscribe,
        isReady: () => ready,
        isBlocked: () => blocked,
        isPlaying: () => playing,
        getTimeS,
        getDurationS,
        getVideoMeta,
        play,
        pause,
        toggle,
        isMuted: () => muted,
        toggleMute,
        getRate: () => rate,
        cycleRate,
        seek,
    };
}

export function formatTime(seconds: number): string {
    const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const paddedSeconds = String(secs).padStart(2, "0");
    if (hours >= 1) {
        const paddedMinutes = String(minutes).padStart(2, "0");
        return `${hours}:${paddedMinutes}:${paddedSeconds}`;
    }
    return `${minutes}:${paddedSeconds}`;
}

export function formatTimeRange(currentS: number, durationS: number): string {
    const duration = durationS > 0 ? formatTime(durationS) : "–:––";
    return `${formatTime(currentS)} / ${duration}`;
}

export function getPosterUrl(videoId: string): string {
    return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

export function getWatchUrl(videoId: string): string {
    return `${YOUTUBE_ORIGIN}/watch?v=${videoId}`;
}
