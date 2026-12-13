import { afterEach, expect, it, vi } from "vitest";
import { captureTab } from "./tabAudio";

afterEach(() => vi.unstubAllGlobals());

function mockPicker(surface: string, withAudio: boolean) {
    const video = Object.assign(new EventTarget(), { stop: vi.fn(), getSettings: () => ({ displaySurface: surface }) });
    const audio = Object.assign(new EventTarget(), { stop: vi.fn() });
    const tracks = withAudio ? [video, audio] : [video];
    const stream = {
        getTracks: () => tracks,
        getVideoTracks: () => [video],
        getAudioTracks: () => withAudio ? [audio] : [],
    };
    vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia: async () => stream } });
    return tracks;
}

it.each([["browser", false], ["monitor", true]] as const)(
    "releases every track when the picker returns %s with audio=%s",
    async (surface, withAudio) => {
        const tracks = mockPicker(surface, withAudio);
        const controller = new AbortController();
        const receive = vi.fn();
        await expect(captureTab(controller.signal, new AbortController().signal, vi.fn(), receive))
            .rejects.toThrow("Share tab audio");
        for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce();
        expect(receive).not.toHaveBeenCalled();
    },
);

it("releases a late permission grant after cancellation", async () => {
    const tracks = mockPicker("browser", true);
    const controller = new AbortController();
    const receive = vi.fn();
    const result = captureTab(controller.signal, new AbortController().signal, vi.fn(), receive);
    controller.abort();
    await result;
    for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce();
    expect(receive).not.toHaveBeenCalled();
});

it("disconnects capture after a processor error and ignores subsequent finish requests", async () => {
    const tracks = mockPicker("browser", true);
    const finish = new AbortController();
    const port = { close: vi.fn(), postMessage: vi.fn(), onmessage: null };
    const node = { port, disconnect: vi.fn(), connect: vi.fn(), onprocessorerror: null as (() => void) | null };
    const source = { connect: () => node, disconnect: vi.fn() };
    vi.stubGlobal("window", { clearTimeout, setTimeout });
    vi.stubGlobal("MediaStream", class {});
    vi.stubGlobal("AudioWorkletNode", class { constructor() { return node; } });
    vi.stubGlobal("AudioContext", class {
        audioWorklet = { addModule: async () => {} };
        async resume() {}
        async close() {}
        createMediaStreamSource() { return source; }
    });
    const result = captureTab(new AbortController().signal, finish.signal,
        () => node.onprocessorerror?.(), vi.fn());
    await expect(result).rejects.toThrow("Tab audio stopped");
    finish.abort();
    expect(port.postMessage).not.toHaveBeenCalled();
    expect(port.close).toHaveBeenCalledOnce();
    expect(port.onmessage).toBeNull();
    expect(node.disconnect).toHaveBeenCalledOnce();
    expect(source.disconnect).toHaveBeenCalledOnce();
    for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce();
});
