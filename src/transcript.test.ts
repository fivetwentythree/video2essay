import { describe, expect, it } from "vitest";

import {
    VIDEO_ESSAY_MAX_PARAGRAPH_WORDS,
    VIDEO_ESSAY_MIN_PARAGRAPH_WORDS,
    VIDEO_ESSAY_TARGET_PARAGRAPH_WORDS,
} from "./constants";
import {
    buildParagraphs,
    cleanCaptionText,
    extractVideoId,
    parseCaptions,
    parseTimestampS,
    parseTtml,
} from "./transcript";

const SENTENCE_END_RE = /[.?!…]["'”’)\]]*$/;
const BASE_WORDS = [
    "alpha",
    "bravo",
    "charlie",
    "delta",
    "echo",
    "foxtrot",
    "golf",
    "hotel",
    "india",
    "juliet",
];

function buildWordList(
    count: number,
    options: { sentenceEvery?: number; suffix?: string } = {},
): string[] {
    const { sentenceEvery = 0, suffix = "" } = options;
    return Array.from({ length: count }, (_, index) => {
        const base = BASE_WORDS[index % BASE_WORDS.length] ?? "alpha";
        const punctuated =
            sentenceEvery > 0 && (index + 1) % sentenceEvery === 0
                ? `${base}.`
                : base;
        return `${punctuated}${suffix}`;
    });
}

describe("extractVideoId", () => {
    const videoId = "dQw4w9WgXcQ";

    it("returns a raw 11-character video id unchanged", () => {
        expect(extractVideoId(videoId)).toBe(videoId);
        expect(extractVideoId("abc_defghij")).toBe("abc_defghij");
        expect(extractVideoId("abc-defghij")).toBe("abc-defghij");
    });

    it("trims surrounding whitespace before matching", () => {
        expect(extractVideoId(`  ${videoId}\n`)).toBe(videoId);
        expect(extractVideoId(`   https://youtu.be/${videoId}   `)).toBe(
            videoId,
        );
    });

    it("extracts the id from supported youtube hosts and paths", () => {
        const urls = [
            `https://youtu.be/${videoId}`,
            `https://www.youtube.com/watch?v=${videoId}`,
            `https://m.youtube.com/watch?v=${videoId}`,
            `https://music.youtube.com/watch?v=${videoId}`,
            `https://www.youtube-nocookie.com/embed/${videoId}`,
            `https://www.youtube.com/shorts/${videoId}`,
            `https://www.youtube.com/embed/${videoId}`,
            `https://www.youtube.com/live/${videoId}`,
            `https://www.youtube.com/v/${videoId}`,
        ];
        for (const url of urls) {
            expect(extractVideoId(url)).toBe(videoId);
        }
    });

    it("accepts urls without an explicit protocol", () => {
        expect(extractVideoId(`www.youtube.com/watch?v=${videoId}`)).toBe(
            videoId,
        );
        expect(extractVideoId(`youtu.be/${videoId}`)).toBe(videoId);
        expect(extractVideoId(`youtube.com/shorts/${videoId}`)).toBe(videoId);
    });

    it("ignores extra query parameters", () => {
        expect(
            extractVideoId(
                `https://www.youtube.com/watch?v=${videoId}&t=42s&list=PL123`,
            ),
        ).toBe(videoId);
        expect(extractVideoId(`https://youtu.be/${videoId}?t=30`)).toBe(
            videoId,
        );
        expect(
            extractVideoId(
                `https://www.youtube.com/shorts/${videoId}?feature=share`,
            ),
        ).toBe(videoId);
    });

    it("returns null for invalid urls and ids", () => {
        const invalids = [
            "",
            "   ",
            "not a video",
            "https://example.com/watch?v=dQw4w9WgXcQ",
            "https://www.youtube.com/watch?v=abc",
            "https://youtu.be/dQw4w9WgXcQx",
            "https://youtu.be/dQw4w9WgXc!",
            "https://youtu.be/",
            "https://www.youtube.com/watch",
        ];
        for (const value of invalids) {
            expect(extractVideoId(value)).toBeNull();
        }
    });
});

describe("cleanCaptionText", () => {
    it("decodes named html entities", () => {
        expect(cleanCaptionText("Tom &amp; Jerry")).toBe("Tom & Jerry");
        expect(cleanCaptionText("&apos;quoted&apos;")).toBe("'quoted'");
        expect(cleanCaptionText('say &quot;hi&quot;')).toBe('say "hi"');
        expect(cleanCaptionText("a &lt; b")).toBe("a < b");
        expect(cleanCaptionText("a &gt; b")).toBe("a > b");
        expect(cleanCaptionText("a&nbsp;b")).toBe("a b");
        expect(cleanCaptionText("&AMP;")).toBe("&");
    });

    it("decodes decimal and hexadecimal numeric entities", () => {
        expect(cleanCaptionText("it&#39;s")).toBe("it's");
        expect(cleanCaptionText("it&#x2019;s")).toBe("it’s");
        expect(cleanCaptionText("dash&#x2014;mark")).toBe("dash—mark");
        expect(cleanCaptionText("upper&#X2014;mark")).toBe("upper—mark");
    });

    it("leaves unknown entities untouched", () => {
        expect(cleanCaptionText("&unknown;")).toBe("&unknown;");
    });

    it("strips html tags", () => {
        expect(
            cleanCaptionText("<i>Hello</i> <c.colorE5E5E5>world</c>"),
        ).toBe("Hello world");
    });

    it("removes bracketed non-speech annotations", () => {
        expect(cleanCaptionText("[Music] Hello [Applause] world")).toBe(
            "Hello world",
        );
        expect(cleanCaptionText("[Music]")).toBe("");
    });

    it("removes speaker prefixes", () => {
        expect(cleanCaptionText(">> Hello there")).toBe("Hello there");
        expect(cleanCaptionText("Hello >> there")).toBe("Hello there");
        expect(cleanCaptionText("- Hello")).toBe("Hello");
        expect(cleanCaptionText("Hello - there")).toBe("Hello there");
    });

    it("collapses whitespace", () => {
        expect(cleanCaptionText("  Hello \n\n   world  ")).toBe("Hello world");
    });

    it("decodes entities before stripping tags and annotations", () => {
        expect(cleanCaptionText(">> <i>Hello</i> &amp; [Music] world")).toBe(
            "Hello & world",
        );
    });
});

describe("parseTimestampS", () => {
    it("parses HH:MM:SS.mmm timestamps", () => {
        expect(parseTimestampS("00:00:01.000")).toBe(1);
        expect(parseTimestampS("01:02:03.456")).toBeCloseTo(3723.456, 6);
        expect(parseTimestampS("1:02:03.456")).toBeCloseTo(3723.456, 6);
    });

    it("parses MM:SS,mmm timestamps", () => {
        expect(parseTimestampS("02:03,456")).toBeCloseTo(123.456, 6);
        expect(parseTimestampS("00:05.500")).toBeCloseTo(5.5, 6);
    });

    it("pads short fractional seconds to milliseconds", () => {
        expect(parseTimestampS("00:00:01.5")).toBeCloseTo(1.5, 6);
        expect(parseTimestampS("00:00:01.45")).toBeCloseTo(1.45, 6);
        expect(parseTimestampS("00:00:01.456")).toBeCloseTo(1.456, 6);
    });

    it("trims surrounding whitespace", () => {
        expect(parseTimestampS("  00:00:02.000  ")).toBe(2);
    });

    it("returns null for invalid timestamps", () => {
        const invalids = [
            "",
            "abc",
            "00:00:01",
            "00:00:01.1234",
            "1:2",
            "00:00:01.x",
            "00:00:01.000 extra",
        ];
        for (const value of invalids) {
            expect(parseTimestampS(value)).toBeNull();
        }
    });
});

describe("parseCaptions", () => {
    it("parses standard WebVTT cues", () => {
        const raw = [
            "WEBVTT",
            "",
            "00:00:01.000 --> 00:00:04.000",
            "Hello world",
            "",
            "00:00:05.000 --> 00:00:08.000",
            "Second line",
        ].join("\n");

        expect(parseCaptions(raw)).toEqual([
            { startS: 1, endS: 4, text: "Hello world" },
            { startS: 5, endS: 8, text: "Second line" },
        ]);
    });

    it("parses SRT cues with comma decimal separators", () => {
        const raw = [
            "1",
            "00:00:01,000 --> 00:00:04,000",
            "Hello world",
            "",
            "2",
            "00:00:05,500 --> 00:00:07,250",
            "Second line",
        ].join("\n");

        expect(parseCaptions(raw)).toEqual([
            { startS: 1, endS: 4, text: "Hello world" },
            { startS: 5.5, endS: 7.25, text: "Second line" },
        ]);
    });

    it("normalizes CRLF line endings", () => {
        const raw = [
            "WEBVTT",
            "",
            "00:00:01.000 --> 00:00:02.000",
            "Hello world",
        ].join("\r\n");

        expect(parseCaptions(raw)).toEqual([
            { startS: 1, endS: 2, text: "Hello world" },
        ]);
    });

    it("deduplicates rolling caption lines across consecutive cues", () => {
        const raw = [
            "00:00:01.000 --> 00:00:03.000",
            "hello world",
            "",
            "00:00:02.000 --> 00:00:04.000",
            "hello world",
            "this is new",
        ].join("\n");

        const cues = parseCaptions(raw);
        expect(cues).toHaveLength(2);
        expect(cues[0]?.text).toBe("hello world");
        expect(cues[1]?.text).toBe("this is new");
    });

    it("extracts YouTube inline word-level timings", () => {
        const raw = [
            "00:00:01.000 --> 00:00:05.000",
            "<00:00:01.000>Hello <00:00:02.500>big world",
        ].join("\n");

        const cues = parseCaptions(raw);
        expect(cues).toHaveLength(1);
        const cue = cues[0]!;
        expect(cue.startS).toBe(1);
        expect(cue.endS).toBe(5);
        expect(cue.text).toBe("Hello big world");
        expect(cue.wordTimings).toEqual([
            { text: "Hello", startS: 1 },
            { text: "big world", startS: 2.5 },
        ]);
    });
});

describe("parseTtml", () => {
    it("parses begin/end attributes in ms, s, and clock formats", () => {
        const raw = [
            "<tt><body><div>",
            '<p begin="0ms" end="1500ms">Hello &amp; welcome</p>',
            '<p begin="2s" end="3.5s">Second line</p>',
            '<p begin="00:00:04.000" end="00:00:05.000">Third<br/>line</p>',
            "</div></body></tt>",
        ].join("\n");

        expect(parseTtml(raw)).toEqual([
            { startS: 0, endS: 1.5, text: "Hello & welcome" },
            { startS: 2, endS: 3.5, text: "Second line" },
            { startS: 4, endS: 5, text: "Third line" },
        ]);
    });

    it("replaces br variants with spaces and decodes entities", () => {
        const raw =
            '<p begin="1s" end="2s">A<br>B<br />C &amp; &#39;D&#39;</p>';

        expect(parseTtml(raw)).toEqual([
            { startS: 1, endS: 2, text: "A B C & 'D'" },
        ]);
    });

    it("strips nested formatting tags", () => {
        const raw = '<p begin="1s" end="2s"><span>Hel</span>lo</p>';

        expect(parseTtml(raw)).toEqual([
            { startS: 1, endS: 2, text: "Hello" },
        ]);
    });

    it("ignores empty and invalid cues", () => {
        const raw = [
            '<p begin="bad" end="1s">Bad</p>',
            '<p begin="1s" end="2s">   </p>',
            '<p end="4s">No begin</p>',
            '<p begin="3s" end="2s">Reversed</p>',
        ].join("");

        expect(parseTtml(raw)).toEqual([
            { startS: 3, endS: 3, text: "Reversed" },
        ]);
    });
});

describe("buildParagraphs", () => {
    it("sorts cues by start time", () => {
        const paragraphs = buildParagraphs(
            [
                { startS: 10, endS: 12, text: "later" },
                { startS: 2, endS: 4, text: "early" },
            ],
            12,
        );

        expect(paragraphs).toHaveLength(1);
        const paragraph = paragraphs[0]!;
        expect(paragraph.words.map((word) => word.text)).toEqual([
            "Early",
            "later.",
        ]);
        expect(paragraph.words.map((word) => word.startS)).toEqual([2, 10]);
    });

    it("clamps overlapping cue ends to the next cue start", () => {
        const paragraphs = buildParagraphs(
            [
                { startS: 3, endS: 8, text: "gamma delta" },
                { startS: 0, endS: 5, text: "alpha beta" },
            ],
            8,
        );

        const words = paragraphs[0]!.words;
        expect(words.map((word) => word.text)).toEqual([
            "Alpha",
            "beta",
            "gamma",
            "delta.",
        ]);
        expect(words.map((word) => word.startS)).toEqual([0, 1.5, 3, 5.5]);
        expect(words[1]!.endS).toBe(3);
        expect(words[2]!.startS).toBe(3);

        for (let index = 1; index < words.length; index++) {
            expect(words[index]!.startS).toBeGreaterThanOrEqual(
                words[index - 1]!.startS,
            );
        }
    });

    it("weights word durations by syllables and punctuation", () => {
        const paragraphs = buildParagraphs(
            [{ startS: 0, endS: 10, text: "go extraordinary stop. now" }],
            10,
        );

        const words = paragraphs[0]!.words;
        expect(words.map((word) => word.text)).toEqual([
            "Go",
            "extraordinary",
            "stop.",
            "Now.",
        ]);

        const durations = words.map((word) => word.endS - word.startS);
        expect(durations[1]!).toBeGreaterThan(durations[0]!);
        expect(durations[1]!).toBeGreaterThan(durations[3]!);
        expect(durations[2]!).toBeGreaterThan(durations[0]!);
        expect(durations[2]!).toBeGreaterThan(durations[3]!);

        for (let index = 1; index < words.length; index++) {
            expect(words[index]!.startS).toBeGreaterThanOrEqual(
                words[index - 1]!.startS,
            );
        }
    });

    it("prefers sentence boundaries near the target length for punctuated transcripts", () => {
        const tokens = buildWordList(200, { sentenceEvery: 10 });
        const paragraphs = buildParagraphs(
            [{ startS: 0, endS: 200, text: tokens.join(" ") }],
            200,
        );

        expect(paragraphs.length).toBeGreaterThanOrEqual(2);
        const counts = paragraphs.map((paragraph) => paragraph.words.length);
        for (const count of counts) {
            expect(count).toBeGreaterThanOrEqual(
                VIDEO_ESSAY_MIN_PARAGRAPH_WORDS,
            );
            expect(count).toBeLessThanOrEqual(
                VIDEO_ESSAY_MAX_PARAGRAPH_WORDS,
            );
        }
        expect(counts.reduce((sum, count) => sum + count, 0)).toBe(200);
        expect(
            Math.abs(counts[0]! - VIDEO_ESSAY_TARGET_PARAGRAPH_WORDS),
        ).toBeLessThanOrEqual(20);

        for (const paragraph of paragraphs) {
            const lastWord = paragraph.words[paragraph.words.length - 1]!;
            expect(SENTENCE_END_RE.test(lastWord.text)).toBe(true);
        }
    });

    it("breaks unpunctuated transcripts cleanly and appends a trailing period", () => {
        const tokens = buildWordList(320, { suffix: "," });
        const paragraphs = buildParagraphs(
            [{ startS: 0, endS: 320, text: tokens.join(" ") }],
            320,
        );

        expect(paragraphs.length).toBeGreaterThanOrEqual(3);
        const counts = paragraphs.map((paragraph) => paragraph.words.length);
        for (const count of counts) {
            expect(count).toBeGreaterThanOrEqual(
                VIDEO_ESSAY_MIN_PARAGRAPH_WORDS,
            );
            expect(count).toBeLessThanOrEqual(
                VIDEO_ESSAY_MAX_PARAGRAPH_WORDS,
            );
        }
        expect(counts.reduce((sum, count) => sum + count, 0)).toBe(320);

        for (const paragraph of paragraphs) {
            const firstWord = paragraph.words[0]!;
            const lastWord = paragraph.words[paragraph.words.length - 1]!;
            expect(/^\p{Lu}/u.test(firstWord.text)).toBe(true);
            expect(lastWord.text.endsWith(".")).toBe(true);
            expect(lastWord.text.endsWith(",")).toBe(false);
        }

        let previousStartS = -Infinity;
        for (const paragraph of paragraphs) {
            expect(paragraph.startS).toBeGreaterThanOrEqual(previousStartS);
            previousStartS = paragraph.startS;
        }
    });

    it("strips trailing clause punctuation before appending the closing period", () => {
        for (const ending of [",", ";", ":", "—", "–"]) {
            const paragraphs = buildParagraphs(
                [{ startS: 0, endS: 2, text: `hello${ending}` }],
                2,
            );
            expect(paragraphs[0]!.words[0]!.text).toBe("Hello.");
        }

        const alreadyEnded = buildParagraphs(
            [{ startS: 0, endS: 1, text: "done." }],
            1,
        );
        expect(alreadyEnded[0]!.words[0]!.text).toBe("Done.");
    });

    it("normalizes standalone lowercase i and capitalizes sentence starts", () => {
        const paragraphs = buildParagraphs(
            [
                {
                    startS: 0,
                    endS: 5,
                    text: "hello i am here. and i'm sure it is fine",
                },
            ],
            5,
        );

        expect(paragraphs[0]!.words.map((word) => word.text)).toEqual([
            "Hello",
            "I",
            "am",
            "here.",
            "And",
            "I'm",
            "sure",
            "it",
            "is",
            "fine.",
        ]);
    });

    it("normalizes i with a typographic apostrophe", () => {
        const paragraphs = buildParagraphs(
            [{ startS: 0, endS: 2, text: "i’m ready to go" }],
            2,
        );

        expect(paragraphs[0]!.words.map((word) => word.text)).toEqual([
            "I’m",
            "ready",
            "to",
            "go.",
        ]);
    });
});
