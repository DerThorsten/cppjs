// C++ in a web worker (a module worker), for the demo page with ?worker: one
// worker is one runtime. The page keeps the editor and the output and sends
// {id, call, args}; the answer is {id, result} or {id, error: {message, kind}}.
// Output goes back as {print: [line, kind]}. The code draws on the page's
// canvas: an OffscreenCanvas, which document.getElementById("canvas") gives
// here too, so that the examples are the same.
import { dispatchCanvasEvent } from './worker-canvas.js';

let cpp, canvas;
const print = (kind) => (line) => self.postMessage({ print: [line, kind] });

const calls = {
    async start({ cppjs, threads }) {
        const { createCppJs } = await import(cppjs);
        cpp = await createCppJs({ threads, print: print(''), printErr: print('err') });
        return { threads: cpp.threads, jspi: cpp.jspi };
    },
    canvas({ canvas: offscreen }) {
        canvas = self.canvas = offscreen;
        self.document = { getElementById: (id) => (id === 'canvas' ? canvas : null) };
    },
    install: async ({ specs }) => void (await cpp.install(specs, { log: print('info') })),
    async run({ cells }) {
        for (const cell of cells) await cpp.execAsync(cell);
    },
    event: (fields) => canvas && dispatchCanvasEvent(canvas, fields),
    // for the tests: a pixel of the canvas
    pixel: ({ x, y }) => Array.from(canvas.getContext('2d').getImageData(x, y, 1, 1).data),
};

self.onmessage = async ({ data: { id, call, args } }) => {
    try {
        self.postMessage({ id, result: await calls[call](args) });
    } catch (error) {
        self.postMessage({ id, error: { message: String(error?.message ?? error), kind: error?.kind } });
    }
};
