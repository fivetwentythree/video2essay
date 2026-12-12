import {
    memo,
    useCallback,
    useEffect,
    useRef,
    useSyncExternalStore,
} from "react";
import type {
    KeyboardEvent as ReactKeyboardEvent,
    PointerEvent as ReactPointerEvent,
    RefObject,
} from "react";
import { Pause, Play, Volume2, VolumeX } from "lucide-react";
import {
    SEEK_PAGE_STEP_S,
    SEEK_STEP_S,
    YOUTUBE_NOCOOKIE_ORIGIN,
    YOUTUBE_PLAYER_READY_TIMEOUT_MS,
} from "./constants";
import { formatTimeRange, loadYouTubeIframeApi } from "./playback";
import type {
    PlaybackController,
    YouTubePlayerInstance,
} from "./playback";

export interface PlayerCardProps {
    posterUrl: string;
    watchUrl: string | null;
    durationS: number;
    playback: PlaybackController | null;
    mountRef?: RefObject<HTMLDivElement | null>;
    timeLabelRef?: RefObject<HTMLSpanElement | null>;
    seekRef?: RefObject<HTMLDivElement | null>;
    seekFillRef?: RefObject<HTMLDivElement | null>;
}

export interface YouTubePlayerProps {
    videoId: string;
    playback: PlaybackController;
    mountRef: RefObject<HTMLDivElement | null>;
    onMetaReady?: (meta: { title: string; author: string }) => void;
}

const NOOP_SUBSCRIBE = () => () => {};

function clampFraction(value: number): number {
    if (value < 0) {
        return 0;
    }
    if (value > 1) {
        return 1;
    }
    return value;
}

export function writePlaybackChrome(
    timeS: number,
    durationS: number,
    refs: {
        timeLabelRef?: RefObject<HTMLSpanElement | null>;
        seekRef?: RefObject<HTMLDivElement | null>;
        seekFillRef?: RefObject<HTMLDivElement | null>;
    },
): void {
    const fraction = durationS > 0 ? clampFraction(timeS / durationS) : 0;
    const fill = refs.seekFillRef?.current;
    if (fill) {
        fill.style.transform = `scaleX(${fraction})`;
    }
    const seek = refs.seekRef?.current;
    if (seek) {
        seek.setAttribute("aria-valuemax", String(Math.round(durationS)));
        seek.setAttribute("aria-valuenow", String(Math.round(timeS)));
        seek.setAttribute(
            "aria-valuetext",
            formatTimeRange(timeS, durationS),
        );
    }
    const label = refs.timeLabelRef?.current;
    if (label) {
        label.textContent = formatTimeRange(timeS, durationS);
    }
}

function YouTubeMark() {
    return (
        <svg
            className="player-youtube-mark"
            viewBox="0 0 24 24"
            width="15"
            height="15"
            aria-hidden="true"
            focusable="false"
        >
            <rect x="1.5" y="4.5" width="21" height="15" rx="4.5" fill="currentColor" />
            <path d="M10 8.9v6.2l5.4-3.1z" fill="#000" />
        </svg>
    );
}

export const PlayerCard = memo(function PlayerCard({
    posterUrl,
    watchUrl,
    durationS,
    playback,
    mountRef,
    timeLabelRef,
    seekRef,
    seekFillRef,
}: PlayerCardProps) {
    const scrubbingRef = useRef(false);

    const subscribe = useCallback(
        (onStoreChange: () => void) => {
            if (!playback) {
                return NOOP_SUBSCRIBE();
            }
            return playback.subscribe(onStoreChange);
        },
        [playback],
    );

    const isReady = useSyncExternalStore(
        subscribe,
        () => playback?.isReady() ?? false,
    );
    const isBlocked = useSyncExternalStore(
        subscribe,
        () => playback?.isBlocked() ?? false,
    );
    const isPlaying = useSyncExternalStore(
        subscribe,
        () => playback?.isPlaying() ?? false,
    );
    const isMuted = useSyncExternalStore(
        subscribe,
        () => playback?.isMuted() ?? false,
    );
    const rate = useSyncExternalStore(
        subscribe,
        () => playback?.getRate() ?? 1,
    );

    const updateProgress = useCallback(
        (timeS: number, nextDurationS: number) => {
            writePlaybackChrome(timeS, nextDurationS, {
                timeLabelRef,
                seekRef,
                seekFillRef,
            });
        },
        [timeLabelRef, seekRef, seekFillRef],
    );

    useEffect(() => {
        if (!playback) {
            updateProgress(0, durationS);
            return;
        }
        const sync = () => {
            const activeDuration = playback.getDurationS() || durationS;
            updateProgress(playback.getTimeS(), activeDuration);
        };
        sync();
        return playback.subscribe(sync);
    }, [playback, durationS, updateProgress]);

    const seekToClientX = useCallback(
        (clientX: number, commit: boolean) => {
            if (!playback) {
                return;
            }
            const element = seekRef?.current ?? null;
            const activeDuration = playback.getDurationS() || durationS;
            if (!element || activeDuration <= 0) {
                return;
            }
            const rect = element.getBoundingClientRect();
            if (rect.width <= 0) {
                return;
            }
            const fraction = clampFraction((clientX - rect.left) / rect.width);
            const timeS = fraction * activeDuration;
            updateProgress(timeS, activeDuration);
            playback.seek(timeS, commit);
        },
        [playback, durationS, seekRef, updateProgress],
    );

    const handleSeekPointerDown = useCallback(
        (event: ReactPointerEvent<HTMLDivElement>) => {
            const activeDuration = (playback?.getDurationS() ?? 0) || durationS;
            if (!playback || activeDuration <= 0) {
                return;
            }
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            scrubbingRef.current = true;
            seekToClientX(event.clientX, false);
        },
        [playback, durationS, seekToClientX],
    );

    const handleSeekPointerMove = useCallback(
        (event: ReactPointerEvent<HTMLDivElement>) => {
            if (!scrubbingRef.current) {
                return;
            }
            seekToClientX(event.clientX, false);
        },
        [seekToClientX],
    );

    const handleSeekPointerUp = useCallback(
        (event: ReactPointerEvent<HTMLDivElement>) => {
            if (!scrubbingRef.current) {
                return;
            }
            scrubbingRef.current = false;
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                event.currentTarget.releasePointerCapture(event.pointerId);
            }
            seekToClientX(event.clientX, true);
        },
        [seekToClientX],
    );

    const handleSeekPointerCancel = useCallback(
        (event: ReactPointerEvent<HTMLDivElement>) => {
            scrubbingRef.current = false;
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                event.currentTarget.releasePointerCapture(event.pointerId);
            }
        },
        [],
    );

    const handleSeekKeyDown = useCallback(
        (event: ReactKeyboardEvent<HTMLDivElement>) => {
            if (!playback) {
                return;
            }
            const activeDuration = playback.getDurationS() || durationS;
            const current = playback.getTimeS();
            const seekBy = (deltaS: number) => {
                event.preventDefault();
                const next = Math.min(
                    Math.max(current + deltaS, 0),
                    activeDuration > 0 ? activeDuration : current + deltaS,
                );
                updateProgress(next, activeDuration);
                playback.seek(next, true);
            };
            switch (event.key) {
                case "ArrowLeft":
                case "ArrowDown":
                    seekBy(-SEEK_STEP_S);
                    break;
                case "ArrowRight":
                case "ArrowUp":
                    seekBy(SEEK_STEP_S);
                    break;
                case "PageDown":
                    seekBy(-SEEK_PAGE_STEP_S);
                    break;
                case "PageUp":
                    seekBy(SEEK_PAGE_STEP_S);
                    break;
                case "Home":
                    event.preventDefault();
                    updateProgress(0, activeDuration);
                    playback.seek(0, true);
                    break;
                case "End":
                    event.preventDefault();
                    updateProgress(activeDuration, activeDuration);
                    playback.seek(activeDuration, true);
                    break;
                default:
                    break;
            }
        },
        [playback, durationS, updateProgress],
    );

    const handleWatchPointerDown = useCallback(
        (event: ReactPointerEvent<HTMLAnchorElement>) => {
            if (!playback || !watchUrl) {
                return;
            }
            const timeS = Math.floor(playback.getTimeS());
            event.currentTarget.href =
                timeS > 0 ? `${watchUrl}&t=${timeS}s` : watchUrl;
        },
        [playback, watchUrl],
    );

    const showControls = playback !== null;
    const controlsBlocked = isBlocked ? "true" : "false";
    const timeLabelWidthCh = formatTimeRange(
        durationS,
        durationS,
    ).length;

    return (
        <div className="player-sticky" data-sticky-player="">
            <div
                className="player-frame"
                data-blocked={controlsBlocked}
                onClick={(event) => {
                    if (!playback || isBlocked) {
                        return;
                    }
                    if (
                        event.target instanceof Element &&
                        event.target.closest(".player-controls")
                    ) {
                        return;
                    }
                    playback.toggle();
                }}
            >
                {posterUrl ? (
                    <img
                        className="player-poster"
                        src={posterUrl}
                        alt=""
                        draggable={false}
                    />
                ) : null}
                <div
                    className="player-mount"
                    data-blocked={controlsBlocked}
                    ref={mountRef}
                />
                {showControls ? (
                    <div
                        className="player-controls"
                        data-blocked={controlsBlocked}
                    >
                        <div className="player-controls-row">
                            <button
                                type="button"
                                className="player-button player-button-icon"
                                onClick={() => playback?.toggle()}
                                aria-label={isPlaying ? "Pause" : "Play"}
                                disabled={!isReady}
                            >
                                {isPlaying ? (
                                    <Pause
                                        size={16}
                                        strokeWidth={2}
                                        aria-hidden="true"
                                    />
                                ) : (
                                    <Play
                                        size={16}
                                        strokeWidth={2}
                                        fill="currentColor"
                                        aria-hidden="true"
                                    />
                                )}
                            </button>
                            <button
                                type="button"
                                className="player-button player-button-icon"
                                onClick={() => playback?.toggleMute()}
                                aria-label={isMuted ? "Unmute" : "Mute"}
                                disabled={!isReady}
                            >
                                {isMuted ? (
                                    <VolumeX
                                        size={16}
                                        strokeWidth={2}
                                        aria-hidden="true"
                                    />
                                ) : (
                                    <Volume2
                                        size={16}
                                        strokeWidth={2}
                                        aria-hidden="true"
                                    />
                                )}
                            </button>
                            <span
                                className="player-time"
                                ref={timeLabelRef}
                                style={{ minWidth: `${timeLabelWidthCh}ch` }}
                            />
                            <button
                                type="button"
                                className="player-button player-rate"
                                onClick={() => playback?.cycleRate()}
                                aria-label={`Playback speed, ${rate}×`}
                                disabled={!isReady}
                            >
                                {rate}×
                            </button>
                            {watchUrl ? (
                                <a
                                    className="player-button player-external"
                                    href={watchUrl}
                                    target="_blank"
                                    rel="noreferrer noopener"
                                    aria-label="Watch on YouTube"
                                    onPointerDown={handleWatchPointerDown}
                                >
                                    <YouTubeMark />
                                    <span className="player-external-label">
                                        YouTube
                                    </span>
                                </a>
                            ) : null}
                        </div>
                        <div
                            className="seek"
                            ref={seekRef}
                            role="slider"
                            aria-label="Seek"
                            aria-disabled={!isReady}
                            aria-valuemin={0}
                            tabIndex={0}
                            onPointerDown={handleSeekPointerDown}
                            onPointerMove={handleSeekPointerMove}
                            onPointerUp={handleSeekPointerUp}
                            onPointerCancel={handleSeekPointerCancel}
                            onKeyDown={handleSeekKeyDown}
                        >
                            <span className="seek-track">
                                <span className="seek-fill" ref={seekFillRef} />
                            </span>
                        </div>
                    </div>
                ) : null}
            </div>
        </div>
    );
});

export const YouTubePlayer = memo(function YouTubePlayer({
    videoId,
    playback,
    mountRef,
    onMetaReady,
}: YouTubePlayerProps) {
    useEffect(() => {
        const mount = mountRef.current;
        if (!mount) {
            return;
        }
        let cancelled = false;
        let player: YouTubePlayerInstance | null = null;
        let readyTimer = 0;

        const reportMeta = () => {
            const meta = playback.getVideoMeta();
            if (meta.title || meta.author) {
                onMetaReady?.(meta);
            }
        };

        const clearReadyTimer = () => {
            if (readyTimer !== 0) {
                window.clearTimeout(readyTimer);
                readyTimer = 0;
            }
        };

        const markBlocked = () => {
            clearReadyTimer();
            if (!cancelled) {
                playback.handlePlayerBlocked();
            }
        };

        const host = document.createElement("div");
        host.className = "player-iframe-host";
        mount.appendChild(host);
        readyTimer = window.setTimeout(() => {
            markBlocked();
        }, YOUTUBE_PLAYER_READY_TIMEOUT_MS);

        void loadYouTubeIframeApi()
            .then((api) => {
                if (cancelled) {
                    return;
                }
                player = new api.Player(host, {
                    videoId,
                    host: YOUTUBE_NOCOOKIE_ORIGIN,
                    width: "100%",
                    height: "100%",
                    playerVars: {
                        controls: 0,
                        disablekb: 1,
                        iv_load_policy: 3,
                        playsinline: 1,
                        rel: 0,
                    },
                    events: {
                        onReady: () => {
                            if (cancelled) {
                                return;
                            }
                            clearReadyTimer();
                            const iframe = player?.getIframe();
                            if (iframe) {
                                iframe.tabIndex = -1;
                            }
                            playback.attachPlayer(player);
                            reportMeta();
                        },
                        onStateChange: (event) => {
                            if (cancelled) {
                                return;
                            }
                            playback.handlePlayerStateChange(event.data);
                            reportMeta();
                        },
                        onError: () => {
                            markBlocked();
                        },
                    },
                });
            })
            .catch(() => {
                markBlocked();
            });

        return () => {
            cancelled = true;
            clearReadyTimer();
            playback.attachPlayer(null);
            if (player) {
                player.destroy();
            }
            host.remove();
        };
    }, [videoId, playback, mountRef, onMetaReady]);

    useEffect(() => {
        const mount = mountRef.current;
        if (!mount) {
            return;
        }
        const sticky = mount.closest("[data-sticky-player]");
        if (!(sticky instanceof HTMLElement)) {
            return;
        }
        const parent = sticky.parentElement;
        const root = document.documentElement;
        const update = () => {
            const next = sticky.nextElementSibling;
            if (next instanceof HTMLElement) {
                const rect = sticky.getBoundingClientRect();
                const nextRect = next.getBoundingClientRect();
                if (rect.right <= nextRect.left) {
                    root.style.setProperty("--essay-header-height", "0px");
                    return;
                }
            }
            root.style.setProperty(
                "--essay-header-height",
                `${sticky.offsetHeight}px`,
            );
        };
        update();
        const observer = new ResizeObserver(update);
        observer.observe(sticky);
        if (parent) {
            observer.observe(parent);
        }
        window.addEventListener("resize", update);
        return () => {
            observer.disconnect();
            window.removeEventListener("resize", update);
            root.style.setProperty("--essay-header-height", "0px");
        };
    }, [mountRef]);

    return null;
});
