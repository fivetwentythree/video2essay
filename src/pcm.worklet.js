// Send one second at a time. Only mono audio crosses to the page.
class MonoCapture extends AudioWorkletProcessor {
    constructor() {
        super();
        this.samples = new Float32Array(sampleRate);
        this.used = 0;
        this.finished = false;
        this.port.onmessage = ({ data }) => {
            if (data !== "flush" || this.finished) return;
            this.finished = true;
            if (this.used) this.port.postMessage(this.samples.slice(0, this.used));
            this.used = 0;
            this.port.postMessage(null);
        };
    }
    process(inputs) {
        if (this.finished) return false;
        const mono = inputs[0]?.[0];
        if (!mono) return true;
        for (const sample of mono) {
            this.samples[this.used++] = sample;
            if (this.used === this.samples.length) {
                this.port.postMessage(this.samples, [this.samples.buffer]);
                this.samples = new Float32Array(sampleRate);
                this.used = 0;
            }
        }
        return true;
    }
}
registerProcessor("mono-capture", MonoCapture);
