// cppjs: interpreted C++ (clang-repl compiled to wasm) with a JavaScript bridge.
//
//   import { createCppJs } from './cppjs.js';
//   const cpp = await createCppJs();
//   cpp.exec('int add(int a, int b) { return a + b; }');
//   cpp.eval('add(1, 2)');          // 3
//   cpp.function('add')(1, 2);      // 3

// kind: 'compile' (message: clang's diagnostics) or 'exception' (an uncaught
// C++ exception, message: its type and what())
export class CppError extends Error {
    constructor(kind, message) {
        super(message);
        this.name = 'CppError';
        this.kind = kind;
    }
}

// clang arguments of the interpreter (as the xeus-cpp kernel)
const CLANG_ARGS = [
    '-resource-dir', '/lib/clang/23',
    '-Xclang', '-iwithsysroot/include/compat',
    '-std=c++23',
    '-fwasm-exceptions', '-mllvm', '-wasm-enable-sjlj',
    '-msimd128',
    '-fno-color-diagnostics',
];

// what clang-repl adds around its diagnostics
const NOISE = /^(In file included from <<< inputs >>>|Failed to (parse|execute) via ::process)/;

// options:
//   threads         load the build with threads (needs a cross-origin isolated page)
//   threadPoolSize  workers started with the runtime (threads only, default 4)
//   print, printErr functions that get a line of stdout / stderr
//   args            more clang arguments
export async function createCppJs(options = {}) {
    const threads = !!options.threads;
    if (threads && typeof SharedArrayBuffer === 'undefined') {
        throw new Error(
            'cppjs: threads need SharedArrayBuffer, which a page only has when it is cross-origin isolated ' +
            '(served with "Cross-Origin-Opener-Policy: same-origin" and "Cross-Origin-Embedder-Policy: require-corp"). ' +
            'Use createCppJs({threads: false}) or send these headers.'
        );
    }
    const print = options.print ?? ((line) => console.log(line));
    const printErr = options.printErr ?? ((line) => console.error(line));

    // stderr of clang while it compiles an exec: the message of a compile error
    let diagnostics = null;

    const runtimeUrl = new URL(threads ? './cppjs-runtime.mt.js' : './cppjs-runtime.js', import.meta.url);
    const { default: createRuntime } = await import(/* @vite-ignore */ /* webpackIgnore: true */ runtimeUrl.href);
    // the files next to this one (in node: as paths)
    const locateFile = (file) => {
        const url = new URL(file, import.meta.url);
        return url.protocol === 'file:' ? decodeURIComponent(url.pathname) : url.href;
    };
    const Module = await createRuntime({
        locateFile,
        print,
        printErr: (line) => {
            if (!diagnostics) {
                printErr(line);
            } else if (!NOISE.test(line)) {
                diagnostics.push(line);
            }
        },
        pthreadPoolSize: options.threadPoolSize ?? 4,
    });
    const { Emval } = Module;

    function toError(e) {
        if (e instanceof WebAssembly.Exception) {
            try {
                const [type, message] = Module.getExceptionMessage(e);
                Module.decrementExceptionRefcount(e);
                return new CppError('exception', message ? `${type}: ${message}` : type);
            } catch {
                // not a C++ exception
            }
        }
        return e;
    }
    Module.cppjsError = toError;
    Module.cppjsBegin = () => {
        diagnostics?.forEach(printErr);
        diagnostics = null;
    };

    // JSPI: js::await in C++ calls this import, which suspends the wasm stack
    const jspi = typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function';
    let processAsync = null;
    if (jspi) {
        const settle = new WebAssembly.Suspending(async (promise) => {
            try {
                return Emval.toHandle({ value: await Emval.toValue(promise) });
            } catch (error) {
                return Emval.toHandle({ error });
            }
        });
        Module.wasmTable.set(Module._cppjs_await_slot_ptr(), Module.convertJsFunctionToWasm(settle, 'pp'));
        processAsync = WebAssembly.promising(Module.wasmTable.get(Module._cppjs_process_async_ptr()));
    }
    // constructors of the modules clang makes, run by the runtime (see build.sh)
    Module.cppjsCtors = [];

    function withString(text, f) {
        const ptr = Module.stringToNewUTF8(text);
        try {
            return f(ptr);
        } finally {
            Module._free(ptr);
        }
    }

    const argv = [...CLANG_ARGS, ...(threads ? ['-pthread'] : []), ...(options.args ?? [])];
    const argvPtrs = argv.map((arg) => Module.stringToNewUTF8(arg));
    const argvPtr = Module._malloc(4 * (argv.length + 1));
    new Uint32Array(Module.HEAPU8.buffer, argvPtr, argv.length + 1).set([...argvPtrs, 0]);
    if (!Module._cppjs_init(argvPtr, jspi)) {
        throw new Error('cppjs: could not create the C++ interpreter');
    }

    // `cppjs_begin()` runs when the code is compiled; `#line` keeps the line
    // numbers of the diagnostics those of `code`
    const wrap = (code) => `extern "C" void cppjs_begin(); cppjs_begin();\n#line 1 "input"\n${code}\n`;

    function finish(status) {
        const lines = diagnostics ?? [];
        diagnostics = null;
        if (status !== 0) {
            throw new CppError('compile', lines.join('\n'));
        }
    }

    function fail(e) {
        diagnostics?.forEach(printErr);
        diagnostics = null;
        return toError(e);
    }

    function exec(code) {
        Module.cppjsCtors.length = 0;
        diagnostics = [];
        let status;
        try {
            status = withString(wrap(code), Module._cppjs_process);
        } catch (e) {
            throw fail(e);
        }
        finish(status);
    }

    // one at a time: suspended stacks cannot be interleaved
    let queue = Promise.resolve();
    function execAsync(code) {
        const run = queue.then(async () => {
            if (!processAsync) {
                return exec(code);
            }
            Module.cppjsCtors.length = 0;
            diagnostics = [];
            let status;
            const ptr = Module.stringToNewUTF8(wrap(code));
            try {
                status = await processAsync(ptr);
            } catch (e) {
                throw fail(e);
            } finally {
                Module._free(ptr);
            }
            finish(status);
        });
        queue = run.catch(() => {});
        return run;
    }

    function evaluate(expression) {
        exec(`cppjs::eval([] { return (${expression}); });`);
        const value = Module.cppjsResult;
        Module.cppjsResult = undefined;
        return value;
    }

    exec('#include <cppjs.hpp>');

    return {
        exec,
        execAsync,
        eval: evaluate,
        // a C++ function as a JavaScript function (compiled once)
        function: (name) => evaluate(`js::callback(${name})`),
        FS: Module.FS,
        Module,
        threads,
        jspi,
    };
}

export default createCppJs;
