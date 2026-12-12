import { addHyphenation, addKerning, breakLines, prepare } from "fast-justify";
import type { Line, Prepared } from "fast-justify";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import {
    JUSTIFY_OVERFLOW_TOLERANCE_PX,
    JUSTIFY_PREPARE_ROOT_MARGIN_PX,
} from "./constants";

export interface LineFragment {
    wordIndex: number;
    text: string;
}

export interface JustifiedLine {
    fragments: LineFragment[];
    wordSpacingPx: number;
    letterSpacingPx: number;
    startHangPx: number;
    isHyphenated: boolean;
}

type Hyphenate = (word: string) => string[];

interface FontSignature {
    key: string;
    css: string;
    style: string;
    weight: string;
    size: string;
    family: string;
    letterSpacing: string;
}

interface ParagraphState {
    element: HTMLParagraphElement;
    words: readonly string[];
    font: FontSignature;
    hyphenator: Hyphenate | null;
    prepared: Prepared | null;
    width: number;
    relayout: (width: number) => void;
    reprepare: () => void;
}

interface OverflowHealing {
    width: number;
    attempts: number;
}

const HYPHENATOR_LOADERS: Record<string, () => Promise<Hyphenate>> = {
    en: () => import("fast-justify/english").then((module) => module.hyphenate),
    es: () => import("fast-justify/spanish").then((module) => module.hyphenate),
    gl: () => import("fast-justify/galician").then((module) => module.hyphenate),
};

const hyphenatorCache = new Map<string, Promise<Hyphenate | null>>();
const resolvedHyphenators = new Map<string, Hyphenate | null>();
const widthCache = new Map<string, number>();
const reprepareListeners = new Set<() => void>();
const prepareQueue: (() => void)[] = [];

let measureContainer: HTMLDivElement | null = null;
let measureSpan: HTMLSpanElement | null = null;
let measuredFontKey = "";
let fontsListenerInstalled = false;
let queueScheduled = false;

function drainPrepareQueue() {
    queueScheduled = false;
    const next = prepareQueue.shift();
    if (next) {
        next();
    }
    if (prepareQueue.length > 0) {
        scheduleQueueDrain();
    }
}

function scheduleQueueDrain() {
    if (queueScheduled || typeof window === "undefined") {
        return;
    }
    queueScheduled = true;
    window.requestAnimationFrame(drainPrepareQueue);
}

function enqueuePrepare(task: () => void): () => void {
    prepareQueue.push(task);
    scheduleQueueDrain();
    return () => {
        const index = prepareQueue.indexOf(task);
        if (index >= 0) {
            prepareQueue.splice(index, 1);
        }
    };
}

function normalizeLanguage(languageCode: string | null): string {
    if (!languageCode) {
        return "";
    }
    return languageCode.trim().toLowerCase().split("-")[0] ?? "";
}

export function preloadHyphenator(
    languageCode: string | null,
): Promise<((word: string) => string[]) | null> {
    const base = normalizeLanguage(languageCode);
    if (resolvedHyphenators.has(base)) {
        return Promise.resolve(resolvedHyphenators.get(base) ?? null);
    }
    const cached = hyphenatorCache.get(base);
    if (cached) {
        return cached;
    }
    const loader = HYPHENATOR_LOADERS[base];
    const loading = loader ? loader().catch(() => null) : Promise.resolve(null);
    const resolved = loading.then((hyphenate) => {
        resolvedHyphenators.set(base, hyphenate);
        return hyphenate;
    });
    hyphenatorCache.set(base, resolved);
    return resolved;
}

function getLoadedHyphenator(
    languageCode: string | null,
): Hyphenate | null | undefined {
    return resolvedHyphenators.get(normalizeLanguage(languageCode));
}

function ensureMeasureSpan(): HTMLSpanElement | null {
    if (typeof document === "undefined") {
        return null;
    }
    if (measureContainer) {
        return measureSpan;
    }
    const container = document.createElement("div");
    container.setAttribute("aria-hidden", "true");
    container.style.contain = "strict";
    container.style.position = "absolute";
    container.style.visibility = "hidden";
    container.style.pointerEvents = "none";
    container.style.width = "0";
    container.style.height = "0";
    container.style.overflow = "hidden";
    container.style.top = "0";
    container.style.left = "0";
    const span = document.createElement("span");
    span.style.fontVariantLigatures = "none";
    span.style.whiteSpace = "pre";
    span.style.position = "absolute";
    container.append(span);
    document.body.append(container);
    measureContainer = container;
    measureSpan = span;
    return span;
}

function applyFont(span: HTMLSpanElement, font: FontSignature) {
    if (measuredFontKey === font.key) {
        return;
    }
    span.style.fontStyle = font.style;
    span.style.fontWeight = font.weight;
    span.style.fontSize = font.size;
    span.style.fontFamily = font.family;
    span.style.letterSpacing = font.letterSpacing;
    measuredFontKey = font.key;
}

function measureText(text: string, font: FontSignature): number {
    const key = `${font.key}|${text}`;
    const cached = widthCache.get(key);
    if (cached !== undefined) {
        return cached;
    }
    const span = ensureMeasureSpan();
    if (!span) {
        return 0;
    }
    applyFont(span, font);
    span.textContent = text;
    const width = span.getBoundingClientRect().width;
    widthCache.set(key, width);
    return width;
}

function ensureFontsListener() {
    if (fontsListenerInstalled || typeof document === "undefined" || !document.fonts) {
        return;
    }
    fontsListenerInstalled = true;
    document.fonts.addEventListener("loadingdone", () => {
        widthCache.clear();
        for (const listener of [...reprepareListeners]) {
            listener();
        }
    });
}

function readFont(element: HTMLElement): FontSignature {
    const computed = getComputedStyle(element);
    const style = computed.fontStyle || "normal";
    const weight = computed.fontWeight || "400";
    const size = computed.fontSize || "16px";
    const family = computed.fontFamily || "serif";
    const letterSpacing =
        computed.letterSpacing === "normal" ? "0px" : computed.letterSpacing;
    return {
        style,
        weight,
        size,
        family,
        letterSpacing,
        css: `${style} ${weight} ${size} ${family}`,
        key: [style, weight, size, family, letterSpacing].join("|"),
    };
}

function isFontLoaded(font: FontSignature): boolean {
    if (typeof document === "undefined" || !document.fonts) {
        return true;
    }
    const primary = font.family
        .split(",")[0]
        ?.trim()
        .replace(/^["']|["']$/g, "");
    if (!primary) {
        return true;
    }
    for (const face of document.fonts) {
        const faceFamily = face.family.trim().replace(/^["']|["']$/g, "");
        if (faceFamily === primary && face.status === "loaded") {
            return true;
        }
    }
    return false;
}

async function waitForFont(font: FontSignature): Promise<void> {
    if (typeof document === "undefined" || !document.fonts) {
        return;
    }
    try {
        await document.fonts.load(font.css);
    } catch {
        // Keep the fallback font metrics when the font cannot be loaded.
    }
}

function mapLine(line: Line, words: readonly string[]): JustifiedLine {
    const fragments: LineFragment[] = [];
    const start = Math.max(0, Math.min(line.start, words.length));
    const end = Math.max(start, Math.min(line.end, words.length));
    for (let i = start; i < end; i++) {
        const raw = words[i] ?? "";
        const sliceStart = i === start ? (line.startOffset ?? 0) : 0;
        const sliceEnd = i === end - 1 ? (line.endOffset ?? raw.length) : raw.length;
        const text = raw.slice(sliceStart, sliceEnd);
        if (text) {
            fragments.push({ wordIndex: i, text });
        }
    }
    return {
        fragments,
        wordSpacingPx: line.wordSpacing,
        letterSpacingPx: line.letterSpacing,
        startHangPx: line.startHang,
        isHyphenated: line.isHyphenated,
    };
}

export function useJustifiedLines(
    ref: RefObject<HTMLParagraphElement | null>,
    words: readonly string[],
    languageCode: string | null,
): JustifiedLine[] | null {
    const [lines, setLines] = useState<JustifiedLine[] | null>(null);
    const stateRef = useRef<ParagraphState | null>(null);
    const healingRef = useRef<OverflowHealing>({ width: 0, attempts: 0 });
    const paragraphText = words.join(" ");

    useEffect(() => {
        const element = ref.current;
        if (!element || words.length === 0) {
            stateRef.current = null;
            setLines(null);
            return;
        }
        ensureFontsListener();
        const localWords = words;
        const font = readFont(element);
        const knownHyphenator = getLoadedHyphenator(languageCode);
        let disposed = false;
        const state: ParagraphState = {
            element,
            words: localWords,
            font,
            hyphenator: knownHyphenator ?? null,
            prepared: null,
            width: element.clientWidth,
            relayout: () => undefined,
            reprepare: () => undefined,
        };
        stateRef.current = state;
        healingRef.current = { width: 0, attempts: 0 };
        setLines(null);

        const measure = (text: string): number => measureText(text, font);

        const publish = (next: JustifiedLine[] | null) => {
            if (!disposed) {
                setLines(next);
            }
        };

        const build = (): Prepared => {
            let prepared = prepare(localWords.join(" "), measure);
            prepared = addKerning(prepared, measure);
            if (state.hyphenator) {
                prepared = addHyphenation(prepared, state.hyphenator, measure);
            }
            return prepared;
        };

        const relayout = (width: number) => {
            if (disposed) {
                return;
            }
            state.width = width;
            const prepared = state.prepared;
            if (!prepared || width <= 0) {
                publish(null);
                return;
            }
            try {
                const layout = breakLines(prepared, width);
                publish(layout.lines.map((line) => mapLine(line, localWords)));
            } catch {
                publish(null);
            }
        };

        const reprepare = () => {
            if (disposed) {
                return;
            }
            try {
                state.prepared = build();
            } catch {
                state.prepared = null;
            }
            relayout(state.element.clientWidth || state.width);
        };

        state.relayout = relayout;
        state.reprepare = reprepare;

        const handleFontsLoaded = () => {
            if (state.prepared) {
                state.reprepare();
            }
        };
        reprepareListeners.add(handleFontsLoaded);

        const resizeObserver = new ResizeObserver((entries) => {
            const entry = entries[0];
            const width = Math.round(
                entry ? entry.contentRect.width : element.clientWidth,
            );
            if (!state.prepared) {
                state.width = width;
                return;
            }
            if (Math.abs(width - state.width) < 1) {
                return;
            }
            state.relayout(width);
        });
        resizeObserver.observe(element);

        const isOnScreen = (): boolean => {
            const rect = element.getBoundingClientRect();
            return rect.top < window.innerHeight + 200 && rect.bottom > -200;
        };

        const isWithinMargin = (): boolean => {
            const rect = element.getBoundingClientRect();
            const margin = JUSTIFY_PREPARE_ROOT_MARGIN_PX;
            return rect.top < window.innerHeight + margin && rect.bottom > -margin;
        };

        let cancelQueued: (() => void) | null = null;

        const runPrepare = () => {
            if (disposed) {
                return;
            }
            state.reprepare();
        };

        const schedulePrepare = (immediate: boolean) => {
            if (immediate) {
                runPrepare();
                return;
            }
            cancelQueued?.();
            cancelQueued = enqueuePrepare(runPrepare);
        };

        const prepareWhenReady = async (immediate: boolean) => {
            const hyphenator = await preloadHyphenator(languageCode);
            await waitForFont(font);
            if (disposed) {
                return;
            }
            state.hyphenator = hyphenator;
            schedulePrepare(immediate);
        };

        const prepareVisibleParagraph = (immediate: boolean) => {
            const loaded = getLoadedHyphenator(languageCode);
            if (loaded !== undefined && isFontLoaded(font)) {
                state.hyphenator = loaded;
                schedulePrepare(immediate);
                return;
            }
            void prepareWhenReady(immediate);
        };

        let intersectionObserver: IntersectionObserver | null = null;
        if (isWithinMargin()) {
            prepareVisibleParagraph(isOnScreen());
        } else if (typeof IntersectionObserver !== "undefined") {
            intersectionObserver = new IntersectionObserver(
                (entries) => {
                    const visible = entries.some((entry) => entry.isIntersecting);
                    if (!visible) {
                        return;
                    }
                    intersectionObserver?.disconnect();
                    intersectionObserver = null;
                    prepareVisibleParagraph(false);
                },
                { rootMargin: `${JUSTIFY_PREPARE_ROOT_MARGIN_PX}px 0px` },
            );
            intersectionObserver.observe(element);
        } else {
            prepareVisibleParagraph(true);
        }

        return () => {
            disposed = true;
            cancelQueued?.();
            intersectionObserver?.disconnect();
            resizeObserver.disconnect();
            reprepareListeners.delete(handleFontsLoaded);
            if (stateRef.current === state) {
                stateRef.current = null;
            }
        };
    }, [ref, paragraphText, languageCode]);

    useLayoutEffect(() => {
        const state = stateRef.current;
        const element = ref.current;
        if (!state || !element || lines === null) {
            return;
        }
        const overflow = element.scrollWidth - element.clientWidth;
        const healing = healingRef.current;
        if (overflow <= JUSTIFY_OVERFLOW_TOLERANCE_PX) {
            healingRef.current = { width: state.width, attempts: 0 };
            return;
        }
        const attempts = healing.width === state.width ? healing.attempts + 1 : 1;
        if (attempts > 2) {
            return;
        }
        healingRef.current = { width: state.width, attempts };
        state.reprepare();
    }, [lines, ref]);

    return lines;
}
