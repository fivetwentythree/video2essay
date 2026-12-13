import { afterEach, beforeEach, expect, it, vi } from "vitest";

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

function cacheRecord(source: unknown, savedAtMs = Date.now()) {
    const db = {
        transaction: () => ({
            objectStore: () => ({
                get: () => {
                    const request = {
                        result: { source, savedAtMs },
                        onsuccess: () => {},
                    };
                    queueMicrotask(() => request.onsuccess());
                    return request;
                },
            }),
        }),
    };
    vi.stubGlobal("indexedDB", {
        open: () => {
            const request = { result: db, onsuccess: () => {} };
            queueMicrotask(() => request.onsuccess());
            return request;
        },
    });
}

const captions = {
    videoId: "UF8uR6Z6KLc",
    title: "Sample talk",
    author: "Speaker",
    durationS: 2,
    cues: [{ startS: 0, endS: 2, text: "Original captions." }],
    languageCode: "en",
    transcriptError: null,
    isTranscriptErrorRetryable: false,
};

it("keeps ordinary captions in the cache", async () => {
    cacheRecord(captions);
    const { readCachedSource } = await import("./transcript");
    expect(await readCachedSource(captions.videoId)).toEqual(captions);
});

it("keeps uploaded captions with an empty legacy model marker", async () => {
    const uploaded = { ...captions, asrModelId: null };
    cacheRecord(uploaded);
    const { readCachedSource } = await import("./transcript");
    expect(await readCachedSource(captions.videoId)).toEqual(uploaded);
});

it("refetches captions when the cache contains a model-generated transcript", async () => {
    cacheRecord({ ...captions, asrModelId: "removed-model" });
    const { readCachedSource } = await import("./transcript");
    expect(await readCachedSource(captions.videoId)).toBeNull();
});

it("continues to expire cached captions after thirty days", async () => {
    cacheRecord(captions, Date.now() - 31 * 24 * 60 * 60 * 1000);
    const { readCachedSource } = await import("./transcript");
    expect(await readCachedSource(captions.videoId)).toBeNull();
});
