// cppjs: interpreted C++ (clang-repl compiled to wasm) with a JavaScript bridge.
//
//   import { createCppJs } from './cppjs.js';
//   const cpp = await createCppJs();
//   cpp.exec('int add(int a, int b) { return a + b; }');
//   cpp.eval('add(1, 2)');          // 3
//   cpp.function('add')(1, 2);      // 3
//
// C++ calls JavaScript with the header cppjs.hpp (js::val, js::callback,
// js::await), which every runtime has included.

import { createInstall, loadLibraries } from './install.js';

// kind: 'compile' (message: clang's diagnostics), 'exception' (an uncaught
// C++ exception, message: its type and what()) or 'crash' (a trap in wasm;
// the runtime is unusable afterwards)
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
//   threads        load the build with threads (needs a cross-origin isolated page)
//   threadPoolSize  workers started with the runtime (threads only, default 4)
//   print, printErr functions that get a line of stdout / stderr
//   args            more clang arguments
//   locateFile      (name) => URL or path of a file of the runtime, if it is not next to cppjs.js
export async function createCppJs(options = {}) {
    const threads = !!options.threads;
    if (threads && typeof SharedArrayBuffer === 'undefined') {
        throw new Error(
            'cppjs: threads need SharedArrayBuffer, which a page only has when it is cross-origin isolated ' +
            '(served with the headers "Cross-Origin-Opener-Policy: same-origin" and ' +
            '"Cross-Origin-Embedder-Policy: require-corp"). Send these headers or use createCppJs({threads: false}).'
        );
    }
    const print = options.print ?? ((line) => console.log(line));
    const printErr = options.printErr ?? ((line) => console.error(line));

    // stderr of clang while it compiles an exec: the message of a compile error
    let diagnostics = null;

    // the files next to this one (in node: as paths)
    const locateFile = (file) => {
        const url = new URL(options.locateFile?.(file) ?? file, import.meta.url);
        return url.protocol === 'file:' ? decodeURIComponent(url.pathname) : url.href;
    };
    const runtimeUrl = new URL(threads ? './cppjs-runtime.mt.js' : './cppjs-runtime.js', import.meta.url);
    const { default: createRuntime } = await import(/* @vite-ignore */ /* webpackIgnore: true */ runtimeUrl.href);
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

    // the C++ exception the runtime caught last
    Module.cppjsTakeException = () => {
        const [type, what] = Module.cppjsException;
        Module.cppjsException = null;
        return new CppError('exception', what ? `${type}: ${what}` : type);
    };
    Module.cppjsBegin = () => {
        diagnostics?.forEach(printErr);
        diagnostics = null;
    };
    // js::load in code that can wait: the library is loaded asynchronously
    Module.cppjsLoad = async (path) => {
        const problems = [];
        await loadLibraries(Module, [path], (line) => problems.push(line)).catch((e) => problems.push(`${path}: ${e.errno ? 'no such file' : e.message ?? e}`));
        if (problems.length) {
            throw new Error(`js::load: ${problems.join('\n')}`);
        }
    };
    // constructors of the modules clang makes, run by the runtime (tools/defer_ctors.py)
    Module.cppjsCtors = [];

    // interrupt(): every js::await that waits now throws
    let interrupted, rejectInterrupted;
    const armInterrupt = () => {
        interrupted = new Promise((_, reject) => (rejectInterrupted = reject));
        interrupted.catch(() => {});
    };
    armInterrupt();
    const interrupt = (message = 'interrupted') => {
        rejectInterrupted(message);
        armInterrupt();
    };

    // JSPI: js::await in C++ calls `settle`, which suspends the wasm stack;
    // execAsync enters wasm through `processAsync`, which returns a promise
    const jspi = typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function';
    let processAsync = null;
    if (jspi) {
        const settle = new WebAssembly.Suspending(async (promise) => {
            try {
                return Emval.toHandle({ value: await Promise.race([Emval.toValue(promise), interrupted]) });
            } catch (error) {
                return Emval.toHandle({ error });
            }
        });
        Module.wasmTable.set(Module._cppjs_await_slot_ptr(), Module.convertJsFunctionToWasm(settle, 'pp'));
        processAsync = WebAssembly.promising(Module.wasmTable.get(Module._cppjs_process_async_ptr()));
    }

    const argv = [...CLANG_ARGS, ...(threads ? ['-pthread'] : []), ...(options.args ?? [])];
    const argvPtr = Module._malloc(4 * (argv.length + 1));
    new Uint32Array(Module.HEAPU8.buffer, argvPtr, argv.length + 1).set([...argv.map((arg) => Module.stringToNewUTF8(arg)), 0]);
    if (!Module._cppjs_init(argvPtr, jspi)) {
        throw new Error('cppjs: could not create the C++ interpreter');
    }

    // `cppjs_begin()` runs when the code is compiled; `#line` keeps the line
    // numbers of the diagnostics those of `code`
    const wrap = (code) => `extern "C" void cppjs_begin(); cppjs_begin();\n#line 1 "input"\n${code}\n`;

    // a trap in wasm (clang crashed, or the code did): nothing can be trusted any more
    let crashed = null;
    function start(code) {
        if (crashed) {
            throw new CppError('crash', `this C++ runtime crashed before (${crashed}); create a new one`);
        }
        Module.cppjsCtors.length = 0;
        diagnostics = [];
        return Module.stringToNewUTF8(wrap(code));
    }

    // status: what cppjs_process returned, or undefined and a JavaScript error
    function finish(ptr, status, error) {
        Module._free(ptr);
        const lines = diagnostics ?? [];
        diagnostics = null;
        if (status === 1) {
            throw new CppError('compile', lines.join('\n'));
        }
        lines.forEach(printErr);
        if (status === 2) {
            throw Module.cppjsTakeException();
        }
        if (error instanceof WebAssembly.RuntimeError) {
            crashed = error.message;
            throw new CppError('crash', `the C++ runtime crashed (${crashed}); it cannot be used any more, create a new one`);
        }
        if (status !== 0) {
            throw error;
        }
    }

    function exec(code) {
        const ptr = start(code);
        const stack = Module.stackSave();
        let status, error;
        try {
            status = Module._cppjs_process(ptr);
        } catch (e) {
            Module.stackRestore(stack);
            error = e;
        }
        finish(ptr, status, error);
    }

    // one at a time: suspended stacks cannot be interleaved
    let queue = Promise.resolve();
    function execAsync(code) {
        const run = queue.then(async () => {
            if (!processAsync) {
                return exec(code);
            }
            const ptr = start(code);
            let status, error;
            try {
                status = await processAsync(ptr);
            } catch (e) {
                error = e;
            }
            finish(ptr, status, error);
        });
        queue = run.catch(() => {});
        return run;
    }

    // (a named function, not a lambda: clang's interpreter can crash on a
    // lambda in a statement of the form `a::b(...)(...)` or `a::b(...)`)
    let evals = 0;
    function evaluate(expression) {
        const name = `cppjs_eval_${evals++}`;
        exec(`static auto ${name}() { return (${expression}); }\ncppjs::eval(${name});`);
        const value = Module.cppjsResult;
        Module.cppjsResult = undefined;
        return value;
    }

    exec('#include <cppjs.hpp>');
    const installed = [];
    const install = createInstall({ module: Module, threads, installed, mambajs: new URL('./mambajs.js', import.meta.url).href });
    // js::install of C++ (cppjs.hpp): the progress goes where stdout goes
    Module.cppjsInstall = async (specs) => (await install(specs.split(/[\s,]+/).filter(Boolean), { log: print })).length;

    return {
        // runs C++ code: declarations and statements; what it declares stays
        exec,
        // the same as a promise; the code may wait for promises with js::await
        execAsync,
        // the value of a C++ expression (number, bool, string, js::val)
        eval: evaluate,
        // a C++ function as a JavaScript function (compiled once)
        function: (name) => evaluate(`js::callback(${name})`),
        interrupt,
        // the end of this runtime: waiting code is interrupted, and the
        // functions made with js::callback do nothing from now on
        terminate: () => {
            Module.cppjsTerminated = true;
            interrupt('terminated');
        },
        // installs conda packages (['xtensor']) with what they need into the
        // file system: their headers can be included, their shared libraries
        // are loaded. Options: channels, log (a function that gets lines of
        // progress). See install.js.
        install,
        // the conda packages that were installed
        installed,
        FS: Module.FS,
        Module,
        threads,
        jspi,
    };
}

export default createCppJs;
