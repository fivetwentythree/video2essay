import { afterEach, expect, it, vi } from "vitest";
import { captureTab } from "./tabAudio";

afterEach(() => vi.unstubAllGlobals());

function mockPicker(surface: string, withAudio: boolean) {
    const video = { stop: vi.fn(), getSettings: () => ({ displaySurface: surface }) };
    const audio = { stop: vi.fn() };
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
