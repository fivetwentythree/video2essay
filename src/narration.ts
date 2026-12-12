import {
    ESSAY_FOLLOW_BAND_BOTTOM_FRACTION,
    ESSAY_FOLLOW_EDGE_MARGIN_PX,
    ESSAY_FOLLOW_SCROLL_COOLDOWN_MS,
    ESSAY_FOLLOW_TARGET_FRACTION,
    NARRATION_BASE_ALPHA,
    NARRATION_CHARACTER_STAGGER_S,
    NARRATION_HOVER_CHARACTER_STAGGER_S,
    NARRATION_HOVER_FADE_IN_S,
    NARRATION_HOVER_PREVIEW_ALPHA,
    NARRATION_MAX_FRAME_DELTA_S,
    NARRATION_PRE_WAVE_BASE_WEIGHT,
    NARRATION_PRE_WAVE_END_S,
    NARRATION_REVEAL_DURATION_S,
    NARRATION_VOLUME_FADE_IN_S,
    NARRATION_VOLUME_FADE_OUT_S,
    NARRATION_WAVE_COLOR,
    NARRATION_WAVE_END_S,
} from "./constants";
import type { PlaybackController } from "./playback";
import type { EssayParagraph } from "./transcript";

export interface NarrationController {
    refresh: () => void;
    updateParagraphs: (paragraphs: readonly EssayParagraph[]) => void;
    dispose: () => void;
}

interface RgbColor {
    red: number;
    green: number;
    blue: number;
    alpha: number;
}

interface CharacterRef {
    element: HTMLElement;
    wordIndex: number;
    positionInWord: number;
    renderedColor: string;
}

interface HoverState {
    wordIndex: number;
    startedMs: number;
}

const FOLLOW_KEYS = new Set([
    "ArrowUp",
    "ArrowDown",
    "PageUp",
    "PageDown",
    "Home",
    "End",
]);

function clamp(value: number, min: number, max: number): number {
    return Math.min(Math.max(value, min), max);
}

function lerpColor(from: RgbColor, to: RgbColor, t: number): RgbColor {
    const amount = clamp(t, 0, 1);
    return {
        red: from.red + (to.red - from.red) * amount,
        green: from.green + (to.green - from.green) * amount,
        blue: from.blue + (to.blue - from.blue) * amount,
        alpha: from.alpha + (to.alpha - from.alpha) * amount,
    };
}

function withAlpha(color: RgbColor, alpha: number): RgbColor {
    return {
        red: color.red,
        green: color.green,
        blue: color.blue,
        alpha,
    };
}

function parseColor(raw: string): RgbColor {
    const match =
        /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)/i.exec(
            raw,
        );
    if (!match) {
        return { red: 0, green: 0, blue: 0, alpha: 1 };
    }
    const red = Number(match[1] ?? 0);
    const green = Number(match[2] ?? 0);
    const blue = Number(match[3] ?? 0);
    const rawAlpha = match[4];
    let alpha = 1;
    if (rawAlpha !== undefined) {
        alpha = rawAlpha.endsWith("%")
            ? Number(rawAlpha.slice(0, -1)) / 100
            : Number(rawAlpha);
    }
    return {
        red: clamp(red, 0, 255),
        green: clamp(green, 0, 255),
        blue: clamp(blue, 0, 255),
        alpha: clamp(alpha, 0, 1),
    };
}

function parseHexColor(raw: string): RgbColor {
    const hex = raw.replace("#", "").trim();
    if (hex.length !== 6) {
        return { red: 0, green: 0, blue: 0, alpha: 1 };
    }
    const value = Number.parseInt(hex, 16);
    return {
        red: (value >> 16) & 255,
        green: (value >> 8) & 255,
        blue: value & 255,
        alpha: 1,
    };
}

function formatColor(color: RgbColor): string {
    const red = Math.round(color.red);
    const green = Math.round(color.green);
    const blue = Math.round(color.blue);
    const alpha = Math.round(color.alpha * 1000) / 1000;
    return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

function easeOutCubic(t: number): number {
    const clamped = clamp(t, 0, 1);
    return 1 - (1 - clamped) ** 3;
}

function isTextInput(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) {
        return false;
    }
    const tag = target.tagName;
    return (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target.isContentEditable
    );
}

export function createNarrationController(options: {
    root: HTMLElement;
    paragraphs: readonly EssayParagraph[];
    playback: PlaybackController;
    onActiveParagraphChange: (index: number) => void;
    onFrame: (timeS: number) => void;
}): NarrationController {
    const { root, playback, onActiveParagraphChange, onFrame } = options;
    let paragraphs: readonly EssayParagraph[] = options.paragraphs;
    const reducedMotion =
        typeof window !== "undefined" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const waveSource = parseHexColor(NARRATION_WAVE_COLOR);

    let disposed = false;
    let running = false;
    let frameHandle = 0;
    let lastFrameMs = 0;
    let volume = 0;
    let stylesApplied = false;
    let activeIndex = -1;
    let activeParagraphEl: HTMLElement | null = null;
    let characters: CharacterRef[] = [];
    let finalColor: RgbColor = { red: 0, green: 0, blue: 0, alpha: 1 };
    let baseColor: RgbColor = finalColor;
    let resolvedWaveColor: RgbColor = finalColor;
    let preWaveColor: RgbColor = finalColor;
    let mutationObserver: MutationObserver | null = null;
    let userScrolled = false;
    let wasPlaying = false;
    let touchStartY = 0;
    let lastFollowScrollMs = 0;
    let hoverState: HoverState | null = null;
    let hoverAnimating = false;
    let cachedWordKey = "";
    let cachedWordEl: HTMLElement | null = null;

    function readParagraphIndex(paragraphEl: HTMLElement): number {
        const raw = paragraphEl.getAttribute("data-paragraph");
        const parsed = raw === null ? Number.NaN : Number(raw);
        if (Number.isInteger(parsed) && parsed >= 0) {
            return parsed;
        }
        const all = Array.from(
            root.querySelectorAll<HTMLElement>("[data-paragraph]"),
        );
        return all.indexOf(paragraphEl);
    }

    function readWordIndex(wordEl: HTMLElement, paragraphEl: HTMLElement): number {
        const raw = wordEl.getAttribute("data-word");
        if (raw !== null) {
            const parsed = Number(raw);
            if (Number.isInteger(parsed) && parsed >= 0) {
                return parsed;
            }
        }
        const all = Array.from(
            paragraphEl.querySelectorAll<HTMLElement>("[data-word]"),
        );
        return all.indexOf(wordEl);
    }

    function collectCharacters(): CharacterRef[] {
        const paragraphEl = activeParagraphEl;
        if (!paragraphEl) {
            return [];
        }
        const collected: CharacterRef[] = [];
        const countsByWord = new Map<number, number>();
        const elements = paragraphEl.querySelectorAll<HTMLElement>("[data-character]");
        for (const element of elements) {
            const wordEl = element.closest<HTMLElement>("[data-word]");
            if (!wordEl || !paragraphEl.contains(wordEl)) {
                continue;
            }
            const wordIndex = readWordIndex(wordEl, paragraphEl);
            if (wordIndex < 0) {
                continue;
            }
            const positionInWord = countsByWord.get(wordIndex) ?? 0;
            countsByWord.set(wordIndex, positionInWord + 1);
            element.style.color = "";
            collected.push({
                element,
                wordIndex,
                positionInWord,
                renderedColor: "",
            });
        }
        return collected;
    }

    function clearCharacterStyles() {
        for (const character of characters) {
            character.element.style.color = "";
            character.renderedColor = "";
        }
        stylesApplied = false;
    }

    function disconnectParagraphObserver() {
        mutationObserver?.disconnect();
        mutationObserver = null;
    }

    function observeActiveParagraph() {
        disconnectParagraphObserver();
        if (!activeParagraphEl) {
            return;
        }
        mutationObserver = new MutationObserver(() => {
            if (disposed || !activeParagraphEl) {
                return;
            }
            characters = collectCharacters();
            ensureLoop();
        });
        mutationObserver.observe(activeParagraphEl, {
            childList: true,
            subtree: true,
        });
    }

    function findParagraphElement(index: number): HTMLElement | null {
        return root.querySelector<HTMLElement>(`[data-paragraph="${index}"]`);
    }

    function findActiveParagraphIndex(timeS: number): number {
        if (paragraphs.length === 0) {
            return -1;
        }
        let low = 0;
        let high = paragraphs.length - 1;
        let best = -1;
        while (low <= high) {
            const middle = (low + high) >> 1;
            const paragraph = paragraphs[middle];
            if (!paragraph) {
                break;
            }
            if (paragraph.startS <= timeS) {
                best = middle;
                low = middle + 1;
            } else {
                high = middle - 1;
            }
        }
        return best >= 0 ? best : 0;
    }

    function findWordIndex(paragraph: EssayParagraph, timeS: number): number {
        let low = 0;
        let high = paragraph.words.length - 1;
        let best = -1;
        while (low <= high) {
            const middle = (low + high) >> 1;
            const word = paragraph.words[middle];
            if (!word) {
                break;
            }
            if (word.startS <= timeS) {
                best = middle;
                low = middle + 1;
            } else {
                high = middle - 1;
            }
        }
        return best;
    }

    function findWordElement(
        paragraphEl: HTMLElement,
        wordIndex: number,
    ): HTMLElement | null {
        const key = `${activeIndex}:${wordIndex}`;
        if (key === cachedWordKey && cachedWordEl?.isConnected) {
            return cachedWordEl;
        }
        const element = paragraphEl.querySelector<HTMLElement>(
            `[data-word="${wordIndex}"]`,
        );
        cachedWordKey = key;
        cachedWordEl = element;
        return element;
    }

    function resolveWordTime(wordEl: HTMLElement): number | null {
        const paragraphEl = wordEl.closest<HTMLElement>("[data-paragraph]");
        if (paragraphEl) {
            const index = readParagraphIndex(paragraphEl);
            const paragraph = paragraphs[index];
            if (paragraph) {
                const wordIndex = readWordIndex(wordEl, paragraphEl);
                const word = paragraph.words[wordIndex];
                if (word) {
                    return word.startS;
                }
            }
        }
        const startRaw = wordEl.getAttribute("data-start");
        const parsedStart = startRaw === null ? Number.NaN : Number(startRaw);
        if (Number.isFinite(parsedStart)) {
            return parsedStart;
        }
        const raw = wordEl.getAttribute("data-word");
        const parsedWord = raw === null ? Number.NaN : Number(raw);
        if (Number.isFinite(parsedWord) && !Number.isInteger(parsedWord)) {
            return parsedWord;
        }
        return null;
    }

    function readHeaderHeight(): number {
        const raw = document.documentElement.style.getPropertyValue(
            "--essay-header-height",
        );
        const parsed = Number.parseFloat(raw);
        if (Number.isFinite(parsed) && parsed > 0) {
            return parsed;
        }
        return 0;
    }

    function activateParagraph(index: number) {
        clearCharacterStyles();
        disconnectParagraphObserver();
        activeIndex = index;
        cachedWordKey = "";
        cachedWordEl = null;
        activeParagraphEl = findParagraphElement(index);
        if (activeParagraphEl) {
            finalColor = parseColor(getComputedStyle(activeParagraphEl).color);
        }
        baseColor = withAlpha(finalColor, finalColor.alpha * NARRATION_BASE_ALPHA);
        resolvedWaveColor = reducedMotion ? finalColor : waveSource;
        preWaveColor = withAlpha(
            lerpColor(
                resolvedWaveColor,
                finalColor,
                NARRATION_PRE_WAVE_BASE_WEIGHT,
            ),
            baseColor.alpha,
        );
        characters = collectCharacters();
        observeActiveParagraph();
        hoverState = null;
        onActiveParagraphChange(index);
    }

    function applyColors(timeS: number, nowMs: number) {
        const paragraph = paragraphs[activeIndex];
        hoverAnimating = false;
        if (!paragraph) {
            return;
        }
        const hoverWordIndex = hoverState?.wordIndex ?? -1;
        const hoverElapsedS = hoverState ? (nowMs - hoverState.startedMs) / 1000 : 0;
        const hoverColor = withAlpha(
            finalColor,
            finalColor.alpha * NARRATION_HOVER_PREVIEW_ALPHA,
        );
        for (const character of characters) {
            const word = paragraph.words[character.wordIndex];
            if (!word) {
                continue;
            }
            const characterStartS =
                word.startS + NARRATION_CHARACTER_STAGGER_S * character.positionInWord;
            const elapsed = timeS - characterStartS;
            let color: RgbColor;
            if (elapsed <= 0) {
                color = baseColor;
                if (character.wordIndex === hoverWordIndex && hoverElapsedS > 0) {
                    const previewS =
                        hoverElapsedS -
                        character.positionInWord * NARRATION_HOVER_CHARACTER_STAGGER_S;
                    if (previewS > 0) {
                        const progress = clamp(
                            previewS / NARRATION_HOVER_FADE_IN_S,
                            0,
                            1,
                        );
                        if (progress < 1) {
                            hoverAnimating = true;
                        }
                        color = lerpColor(baseColor, hoverColor, progress);
                    }
                }
            } else if (elapsed < NARRATION_PRE_WAVE_END_S) {
                color = lerpColor(
                    baseColor,
                    preWaveColor,
                    elapsed / NARRATION_PRE_WAVE_END_S,
                );
            } else if (elapsed < NARRATION_WAVE_END_S) {
                color = lerpColor(
                    preWaveColor,
                    resolvedWaveColor,
                    (elapsed - NARRATION_PRE_WAVE_END_S) /
                        (NARRATION_WAVE_END_S - NARRATION_PRE_WAVE_END_S),
                );
            } else if (elapsed < NARRATION_REVEAL_DURATION_S) {
                const revealT =
                    (elapsed - NARRATION_WAVE_END_S) /
                    (NARRATION_REVEAL_DURATION_S - NARRATION_WAVE_END_S);
                color = lerpColor(
                    resolvedWaveColor,
                    finalColor,
                    easeOutCubic(revealT),
                );
            } else {
                color = finalColor;
            }
            if (volume < 1) {
                color = lerpColor(color, finalColor, 1 - volume);
            }
            const formatted = formatColor(color);
            if (formatted !== character.renderedColor) {
                character.element.style.color = formatted;
                character.renderedColor = formatted;
            }
        }
    }

    function followActiveWord(playing: boolean, timeS: number) {
        if (!playing || !activeParagraphEl) {
            return;
        }
        const paragraph = paragraphs[activeIndex];
        if (!paragraph) {
            return;
        }
        const wordIndex = findWordIndex(paragraph, timeS);
        const word = paragraph.words[wordIndex];
        if (!word) {
            return;
        }
        const wordEl = findWordElement(activeParagraphEl, wordIndex);
        if (!wordEl) {
            return;
        }
        const rect = wordEl.getBoundingClientRect();
        const headerHeight = readHeaderHeight();
        const usableHeight = Math.max(window.innerHeight - headerHeight, 1);
        const edgeMargin = ESSAY_FOLLOW_EDGE_MARGIN_PX;
        const lowerBound = headerHeight + edgeMargin;
        const upperBound = headerHeight + usableHeight - edgeMargin;
        if (userScrolled) {
            if (rect.top >= lowerBound && rect.bottom <= upperBound) {
                userScrolled = false;
            } else {
                return;
            }
        }
        const bandBottom =
            headerHeight + usableHeight * ESSAY_FOLLOW_BAND_BOTTOM_FRACTION;
        if (rect.top >= lowerBound && rect.bottom <= bandBottom) {
            return;
        }
        const nowMs = performance.now();
        if (nowMs - lastFollowScrollMs < ESSAY_FOLLOW_SCROLL_COOLDOWN_MS) {
            return;
        }
        lastFollowScrollMs = nowMs;
        const targetTop =
            window.scrollY +
            rect.top -
            (headerHeight + usableHeight * ESSAY_FOLLOW_TARGET_FRACTION);
        window.scrollTo({
            top: Math.max(targetTop, 0),
            behavior: reducedMotion ? "auto" : "smooth",
        });
    }

    function handleFrame(nowMs: number) {
        if (disposed) {
            return;
        }
        const deltaS = clamp(
            (nowMs - lastFrameMs) / 1000,
            0,
            NARRATION_MAX_FRAME_DELTA_S,
        );
        lastFrameMs = nowMs;
        const playing = playback.isPlaying();
        if (playing && !wasPlaying) {
            userScrolled = false;
        }
        wasPlaying = playing;
        const fadeStep =
            deltaS /
            (playing ? NARRATION_VOLUME_FADE_IN_S : NARRATION_VOLUME_FADE_OUT_S);
        volume = playing
            ? Math.min(1, volume + fadeStep)
            : Math.max(0, volume - fadeStep);
        const timeS = playback.getTimeS();
        const nextIndex = findActiveParagraphIndex(timeS);
        if (nextIndex >= 0 && nextIndex !== activeIndex) {
            activateParagraph(nextIndex);
        }
        followActiveWord(playing, timeS);
        hoverAnimating = false;
        if (volume > 0) {
            applyColors(timeS, nowMs);
            stylesApplied = true;
        } else if (stylesApplied) {
            clearCharacterStyles();
        }
        onFrame(timeS);
        if (playing || volume > 0 || hoverAnimating) {
            frameHandle = window.requestAnimationFrame(handleFrame);
            return;
        }
        running = false;
        frameHandle = 0;
    }

    function ensureLoop() {
        if (disposed || running) {
            return;
        }
        running = true;
        lastFrameMs = performance.now();
        frameHandle = window.requestAnimationFrame(handleFrame);
    }

    function stopLoop() {
        running = false;
        if (frameHandle !== 0) {
            window.cancelAnimationFrame(frameHandle);
            frameHandle = 0;
        }
    }

    function clearHover() {
        if (hoverState === null) {
            return;
        }
        hoverState = null;
        ensureLoop();
    }

    function handlePointerMove(event: PointerEvent) {
        if (disposed || event.pointerType === "touch") {
            return;
        }
        const target = event.target;
        if (!(target instanceof Element)) {
            clearHover();
            return;
        }
        const wordEl = target.closest<HTMLElement>("[data-word]");
        if (
            !wordEl ||
            !root.contains(wordEl) ||
            !activeParagraphEl ||
            !activeParagraphEl.contains(wordEl)
        ) {
            clearHover();
            return;
        }
        const wordIndex = readWordIndex(wordEl, activeParagraphEl);
        const paragraph = paragraphs[activeIndex];
        const word = paragraph?.words[wordIndex];
        if (!word || word.startS <= playback.getTimeS()) {
            clearHover();
            return;
        }
        if (hoverState?.wordIndex !== wordIndex) {
            hoverState = { wordIndex, startedMs: performance.now() };
        }
        ensureLoop();
    }

    function handlePointerLeave() {
        clearHover();
    }

    function handleTouchStart(event: TouchEvent) {
        touchStartY = event.touches[0]?.clientY ?? 0;
    }

    function handleTouchMove(event: TouchEvent) {
        if (!playback.isPlaying()) {
            return;
        }
        const currentY = event.touches[0]?.clientY ?? touchStartY;
        if (Math.abs(currentY - touchStartY) >= 10) {
            userScrolled = true;
        }
    }

    function handleUserScrollIntent() {
        if (playback.isPlaying()) {
            userScrolled = true;
        }
    }

    function handleKeyDown(event: KeyboardEvent) {
        if (isTextInput(event.target)) {
            return;
        }
        if (FOLLOW_KEYS.has(event.key) && playback.isPlaying()) {
            userScrolled = true;
        }
    }

    function handleClick(event: MouseEvent) {
        const target = event.target;
        if (!(target instanceof Element)) {
            return;
        }
        const wordEl = target.closest<HTMLElement>("[data-word]");
        if (!wordEl || !root.contains(wordEl)) {
            return;
        }
        if (!playback.isReady()) {
            return;
        }
        const startS = resolveWordTime(wordEl);
        if (startS === null) {
            return;
        }
        userScrolled = false;
        hoverState = null;
        playback.seek(startS);
        playback.play();
        ensureLoop();
    }

    function refresh() {
        if (disposed) {
            return;
        }
        const timeS = playback.getTimeS();
        const nextIndex = findActiveParagraphIndex(timeS);
        if (nextIndex >= 0 && nextIndex !== activeIndex) {
            activateParagraph(nextIndex);
        } else if (nextIndex >= 0) {
            if (!activeParagraphEl || !activeParagraphEl.isConnected) {
                activeParagraphEl = findParagraphElement(activeIndex);
                observeActiveParagraph();
            }
            characters = collectCharacters();
        }
        if (volume > 0) {
            applyColors(timeS, performance.now());
            stylesApplied = true;
        }
        ensureLoop();
    }

    function updateParagraphs(nextParagraphs: readonly EssayParagraph[]) {
        if (disposed) {
            return;
        }
        paragraphs = nextParagraphs;
        cachedWordKey = "";
        cachedWordEl = null;
        const timeS = playback.getTimeS();
        const nextIndex = findActiveParagraphIndex(timeS);
        if (nextIndex >= 0 && nextIndex !== activeIndex) {
            activateParagraph(nextIndex);
        } else if (nextIndex >= 0) {
            activeParagraphEl = findParagraphElement(activeIndex);
            observeActiveParagraph();
            characters = collectCharacters();
        }
        if (volume > 0) {
            applyColors(timeS, performance.now());
            stylesApplied = true;
        }
        ensureLoop();
    }

    function dispose() {
        if (disposed) {
            return;
        }
        disposed = true;
        stopLoop();
        unsubscribe();
        disconnectParagraphObserver();
        clearCharacterStyles();
        window.removeEventListener("wheel", handleUserScrollIntent);
        window.removeEventListener("touchstart", handleTouchStart);
        window.removeEventListener("touchmove", handleTouchMove);
        window.removeEventListener("keydown", handleKeyDown);
        root.removeEventListener("pointermove", handlePointerMove);
        root.removeEventListener("pointerleave", handlePointerLeave);
        root.removeEventListener("click", handleClick);
        characters = [];
    }

    const unsubscribe = playback.subscribe(() => {
        if (!disposed) {
            ensureLoop();
        }
    });

    window.addEventListener("wheel", handleUserScrollIntent, { passive: true });
    window.addEventListener("touchstart", handleTouchStart, { passive: true });
    window.addEventListener("touchmove", handleTouchMove, { passive: true });
    window.addEventListener("keydown", handleKeyDown);
    root.addEventListener("pointermove", handlePointerMove);
    root.addEventListener("pointerleave", handlePointerLeave);
    root.addEventListener("click", handleClick);

    const initialIndex = findActiveParagraphIndex(playback.getTimeS());
    if (initialIndex >= 0) {
        activateParagraph(initialIndex);
    }
    ensureLoop();

    return { refresh, updateParagraphs, dispose };
}
