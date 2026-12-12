import { describe, expect, it } from "vitest";

import {
    ASR_MAX_CHUNK_S,
    ASR_MIN_CHUNK_S,
    ASR_SAMPLE_RATE,
} from "./constants";
import {
    selectBestAudioStream,
    selectInvidiousAudioStream,
    selectPipedAudioStream,
    splitAudioOnSilence,
} from "./audio";
import type { AudioChunk, AudioStreamCandidate } from "./audio";
import { mergeProgressiveCues } from "./transcript";
import type { Cue } from "./transcript";

const SAMPLE_RATE = ASR_SAMPLE_RATE;
const VIDEO_ID = "dQw4w9WgXcQ";

function makeSineWave(durationS: number, sampleRate: number): Float32Array {
    const totalSamples = Math.round(durationS * sampleRate);
    const pcm = new Float32Array(totalSamples);
    for (let i = 0; i < totalSamples; i += 1) {
        pcm[i] = 0.6 * Math.sin((2 * Math.PI * 220 * i) / sampleRate);
    }
    return pcm;
}

function makeSpeechLikeWaveform(
    durationS: number,
    sampleRate: number,
    quietRanges: readonly (readonly [number, number])[],
): Float32Array {
    const totalSamples = Math.round(durationS * sampleRate);
    const pcm = new Float32Array(totalSamples);
    for (let i = 0; i < totalSamples; i += 1) {
        const timeS = i / sampleRate;
        const quiet = quietRanges.some(
            (range) => timeS >= range[0] && timeS < range[1],
        );
        if (!quiet) {
            pcm[i] = 0.6 * Math.sin(2 * Math.PI * 220 * timeS);
        }
    }
    return pcm;
}

function nearestBoundaryS(
    chunks: readonly AudioChunk[],
    targetS: number,
): number {
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < chunks.length - 1; i += 1) {
        const endS = chunks[i]?.endS ?? best;
        if (Math.abs(endS - targetS) < Math.abs(best - targetS)) {
            best = endS;
        }
    }
    return best;
}

function expectChunkInvariants(
    chunks: readonly AudioChunk[],
    pcm: Float32Array,
    sampleRate: number,
): void {
    expect(chunks.length).toBeGreaterThan(0);
    const first = chunks[0];
    const last = chunks[chunks.length - 1];
    expect(first?.startS).toBe(0);
    expect(last?.endS).toBeCloseTo(pcm.length / sampleRate, 6);
    let totalSamples = 0;
    for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i];
        if (!chunk) {
            throw new Error("Missing chunk.");
        }
        expect(chunk.endS).toBeGreaterThan(chunk.startS);
        expect(chunk.audio.length).toBe(
            Math.round((chunk.endS - chunk.startS) * sampleRate),
        );
        const next = chunks[i + 1];
        if (next) {
            expect(chunk.endS).toBe(next.startS);
        }
        totalSamples += chunk.audio.length;
    }
    expect(totalSamples).toBe(pcm.length);
    const joined = new Float32Array(pcm.length);
    let offset = 0;
    for (const chunk of chunks) {
        joined.set(chunk.audio, offset);
        offset += chunk.audio.length;
    }
    expect(joined).toEqual(pcm);
}

function candidate(
    url: string,
    bitrate: number,
    mimeType: string,
): AudioStreamCandidate {
    return { url, bitrate, mimeType };
}

function expectChunkDurations(chunks: readonly AudioChunk[]): void {
    for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i];
        if (!chunk) {
            throw new Error("Missing chunk.");
        }
        const durationS = chunk.endS - chunk.startS;
        expect(durationS).toBeLessThanOrEqual(ASR_MAX_CHUNK_S + 1e-9);
        if (i < chunks.length - 1) {
            expect(durationS).toBeGreaterThanOrEqual(ASR_MIN_CHUNK_S - 1e-9);
        }
    }
}

describe("splitAudioOnSilence", () => {
    it("returns no chunks for an empty buffer", () => {
        expect(splitAudioOnSilence(new Float32Array(0))).toEqual([]);
    });

    it("returns one full-length chunk for clips shorter than the max", () => {
        for (const durationS of [8, 18]) {
            const pcm = makeSineWave(durationS, SAMPLE_RATE);
            const chunks = splitAudioOnSilence(pcm);
            expect(chunks).toHaveLength(1);
            const chunk = chunks[0];
            expect(chunk?.startS).toBe(0);
            expect(chunk?.endS).toBeCloseTo(durationS, 6);
            expect(chunk?.audio.length).toBe(pcm.length);
            expect(chunk?.audio).toEqual(pcm);
        }
    });

    it("splits a 38s waveform inside the silence valleys", () => {
        const durationS = 38;
        const valleys = [
            [13.75, 14.25],
            [28.25, 28.75],
        ] as const;
        const pcm = makeSpeechLikeWaveform(durationS, SAMPLE_RATE, valleys);

        const chunks = splitAudioOnSilence(pcm);

        expect(chunks.length).toBeGreaterThanOrEqual(3);
        expectChunkInvariants(chunks, pcm, SAMPLE_RATE);
        expectChunkDurations(chunks);

        const firstCutS = nearestBoundaryS(chunks, 14);
        expect(Math.abs(firstCutS - 14)).toBeLessThanOrEqual(0.25);
        const secondCutS = nearestBoundaryS(chunks, 28.5);
        expect(Math.abs(secondCutS - 28.5)).toBeLessThanOrEqual(0.25);
    });

    it("keeps continuous loud audio within the max chunk length", () => {
        const durationS = 65;
        const pcm = makeSineWave(durationS, SAMPLE_RATE);

        const chunks = splitAudioOnSilence(pcm);

        expect(chunks.length).toBeGreaterThan(1);
        expectChunkInvariants(chunks, pcm, SAMPLE_RATE);
        expectChunkDurations(chunks);
        for (const chunk of chunks) {
            expect(chunk.endS - chunk.startS).toBeLessThanOrEqual(
                ASR_MAX_CHUNK_S + 1e-9,
            );
        }
    });
});

describe("selectBestAudioStream", () => {
    it("picks the lowest positive bitrate among decodable audio types", () => {
        const candidates = [
            candidate("https://cdn.example/audio-128.m4a", 128_000, "audio/mp4"),
            candidate("https://cdn.example/audio-64.webm", 64_000, "audio/webm"),
            candidate("https://cdn.example/audio-96.ogg", 96_000, "audio/ogg"),
            candidate("https://cdn.example/video.mp4", 1_000, "video/mp4"),
        ];

        const best = selectBestAudioStream(candidates);

        expect(best?.url).toBe("https://cdn.example/audio-64.webm");
        expect(best?.bitrate).toBe(64_000);
        expect(best?.mimeType).toBe("audio/webm");
    });

    it("ignores video streams, bad urls and invalid bitrates", () => {
        const missingUrl = {
            bitrate: 1,
            mimeType: "audio/mp4",
        } as unknown as AudioStreamCandidate;
        const candidates: readonly AudioStreamCandidate[] = [
            candidate("https://cdn.example/video.mp4", 500, "video/mp4"),
            candidate("", 1_000, "audio/mp4"),
            candidate("ftp://cdn.example/audio.m4a", 2_000, "audio/mp4"),
            candidate("not a url", 3_000, "audio/mp4"),
            candidate("https://cdn.example/zero.m4a", 0, "audio/mp4"),
            candidate("https://cdn.example/negative.m4a", -5, "audio/mp4"),
            candidate("https://cdn.example/nan.m4a", Number.NaN, "audio/mp4"),
            missingUrl,
            candidate("https://cdn.example/ok.ogg", 48_000, "audio/ogg"),
        ];

        const best = selectBestAudioStream(candidates);

        expect(best?.url).toBe("https://cdn.example/ok.ogg");
        expect(best?.bitrate).toBe(48_000);
    });

    it("returns null when no candidate is playable", () => {
        expect(selectBestAudioStream([])).toBeNull();
        expect(
            selectBestAudioStream([
                candidate("https://cdn.example/video.mp4", 500, "video/mp4"),
                candidate("https://cdn.example/zero.m4a", 0, "audio/mp4"),
                candidate("nope", 10, "audio/ogg"),
            ]),
        ).toBeNull();
    });
});

describe("selectPipedAudioStream", () => {
    it("parses audioStreams and picks the lowest bitrate", () => {
        const payload = {
            audioStreams: [
                { url: "https://piped.example/a.m4a", bitrate: 128_000, mimeType: "audio/mp4" },
                { url: "https://piped.example/b.webm", bitrate: 64_000, mimeType: "audio/webm" },
                { url: "https://piped.example/c.ogg", bitrate: 96_000, mimeType: "audio/ogg" },
                { url: "https://piped.example/v.mp4", bitrate: 1_000, mimeType: "video/mp4" },
            ],
        };

        const best = selectPipedAudioStream(payload);

        expect(best?.url).toBe("https://piped.example/b.webm");
        expect(best?.bitrate).toBe(64_000);
        expect(best?.mimeType).toBe("audio/webm");
    });

    it("returns null for malformed or unusable payloads", () => {
        const payloads: readonly unknown[] = [
            null,
            undefined,
            42,
            "audioStreams",
            {},
            { audioStreams: null },
            { audioStreams: "nope" },
            { audioStreams: [] },
            {
                audioStreams: [
                    null,
                    42,
                    {},
                    { url: "https://piped.example/x.m4a", bitrate: "128000" },
                ],
            },
            {
                audioStreams: [
                    { url: "data:audio/mp4;base64,AAAA", bitrate: 1, mimeType: "audio/mp4" },
                ],
            },
        ];
        for (const payload of payloads) {
            expect(selectPipedAudioStream(payload)).toBeNull();
        }
    });
});

describe("selectInvidiousAudioStream", () => {
    const origin = "https://inv.example";

    const buildPayload = () => ({
        adaptiveFormats: [
            { type: "audio/mp4; codecs=mp4a.40.2", bitrate: "128000", itag: 140 },
            { type: "audio/webm; codecs=opus", bitrate: "64000", itag: "251" },
            { type: "audio/ogg; codecs=opus", bitrate: 96000, itag: 250 },
            { type: "video/mp4", bitrate: "500000", itag: 137 },
        ],
    });

    it("filters audio formats and builds a proxied local url", () => {
        const best = selectInvidiousAudioStream(
            buildPayload(),
            origin,
            VIDEO_ID,
        );

        expect(best).not.toBeNull();
        expect(best?.bitrate).toBe(64_000);
        expect(best?.mimeType).toBe("audio/webm; codecs=opus");
        expect(best?.url).toBe(
            `${origin}/latest_version?id=${VIDEO_ID}&itag=251&local=true`,
        );
    });

    it("normalizes a trailing slash on the origin", () => {
        const best = selectInvidiousAudioStream(
            buildPayload(),
            `${origin}/`,
            VIDEO_ID,
        );

        expect(best?.url).toBe(
            `${origin}/latest_version?id=${VIDEO_ID}&itag=251&local=true`,
        );
    });

    it("returns null for malformed payloads and unusable formats", () => {
        const payloads: readonly unknown[] = [
            null,
            undefined,
            42,
            "adaptiveFormats",
            {},
            { adaptiveFormats: null },
            { adaptiveFormats: {} },
            { adaptiveFormats: [] },
            {
                adaptiveFormats: [
                    { type: "video/mp4", bitrate: "1", itag: 137 },
                ],
            },
            {
                adaptiveFormats: [
                    { type: "audio/mp4", bitrate: "not-a-number", itag: 140 },
                ],
            },
            {
                adaptiveFormats: [{ type: "audio/mp4", bitrate: Number.NaN, itag: 140 }],
            },
        ];
        for (const payload of payloads) {
            expect(
                selectInvidiousAudioStream(payload, origin, VIDEO_ID),
            ).toBeNull();
        }
    });
});

function cue(startS: number, endS: number, text: string): Cue {
    return { startS, endS, text };
}

function cueTexts(cues: readonly Cue[]): string[] {
    return cues.map((item) => item.text);
}

function expectSortedByStart(cues: readonly Cue[]): void {
    for (let i = 1; i < cues.length; i += 1) {
        const previous = cues[i - 1];
        const current = cues[i];
        if (!previous || !current) {
            throw new Error("Missing cue.");
        }
        expect(previous.startS).toBeLessThanOrEqual(current.startS);
    }
}

describe("mergeProgressiveCues", () => {
    it("replaces existing cues before the cutoff and keeps the rest", () => {
        const existing = [
            cue(0, 4, "old-0"),
            cue(8, 12, "old-8"),
            cue(16, 18, "old-16"),
            cue(25, 27, "old-25"),
        ];
        const enhanced = [cue(0, 5, "new-0"), cue(9, 14, "new-9")];

        const merged = mergeProgressiveCues(existing, enhanced, 15);

        expect(cueTexts(merged)).toEqual([
            "new-0",
            "new-9",
            "old-16",
            "old-25",
        ]);
        expect(cueTexts(merged)).not.toContain("old-8");
        expectSortedByStart(merged);
    });

    it("handles a captionless video with no existing cues", () => {
        const enhanced = [cue(10, 12, "bravo"), cue(2, 4, "alpha")];

        const merged = mergeProgressiveCues(null, enhanced, 20);

        expect(cueTexts(merged)).toEqual(["alpha", "bravo"]);
        expectSortedByStart(merged);
    });

    it("drops overlapping cues just before the tolerance boundary", () => {
        const existing = [
            cue(19.9, 20, "old-overlap"),
            cue(20, 22, "old-boundary"),
        ];
        const enhanced = [cue(10, 20, "new-through")];

        const merged = mergeProgressiveCues(existing, enhanced, 20);

        expect(cueTexts(merged)).toEqual(["new-through", "old-boundary"]);
        expect(cueTexts(merged)).not.toContain("old-overlap");
        const starts = merged.map((item) => item.startS);
        expect(starts).toEqual([10, 20]);
        expect(new Set(starts).size).toBe(starts.length);
        expectSortedByStart(merged);
    });

    it("returns cues sorted by start time", () => {
        const existing = [cue(30, 31, "old-late"), cue(5, 6, "old-early")];
        const enhanced = [cue(12, 13, "new-mid"), cue(1, 2, "new-first")];

        const merged = mergeProgressiveCues(existing, enhanced, 0);

        expect(cueTexts(merged)).toEqual([
            "new-first",
            "old-early",
            "new-mid",
            "old-late",
        ]);
        expectSortedByStart(merged);
    });
});
