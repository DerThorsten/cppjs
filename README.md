# cppjs

C++ in the browser, compiled by clang as you type it and run right away, with a two-way bridge to JavaScript: what [pyjs](https://github.com/emscripten-forge/pyjs) is for Python, without Jupyter.

**Live demo: https://derthorsten.github.io/cppjs/** (editor, canvas, examples; `?threads` for the build with threads)

![the demo page](docs/demo.png)

```html
<canvas id="canvas" width="480" height="360"></canvas>
<script type="module">
import { createCppJs } from './dist/cppjs.js';
const cpp = await createCppJs();
cpp.exec(`
    auto ctx = js::global("document").call("getElementById", "canvas").call("getContext", "2d");
    ctx.set("fillStyle", "tomato");
    ctx.call("fillRect", 20, 20, 200, 100);
    int clicks = 0;
    js::global("document").call("addEventListener", "click", js::callback([](js::val event) { ++clicks; }));
`);
console.log(cpp.eval('clicks'));
</script>
```

Status: a first version. Early, small, not published to npm or to a conda channel.

## How it works

A small emscripten main module (`src/cppjs.cpp`) is linked against [CppInterOp](https://github.com/compiler-research/CppInterOp) (clang-repl, LLVM 23) from [emscripten-forge](https://prefix.dev/channels/emscripten-forge). Every `exec` is compiled by clang inside the page into a small wasm module that is loaded into the same memory, so state stays. The bridge is `emscripten::val` behind a thin wrapper (`src/cppjs.hpp`, included automatically).

## JavaScript

| | |
|---|---|
| `await createCppJs(options)` | starts a runtime. Options: `threads`, `threadPoolSize` (4), `print`, `printErr`, `args` (more clang arguments), `locateFile` |
| `cpp.exec(code)` | compiles and runs code; declarations and variables stay |
| `await cpp.execAsync(code)` | the same, and the code may wait with `js::await` |
| `cpp.eval(expression)` | the value of an expression (numbers, bool, strings, `js::val`) |
| `cpp.function(name)` | a C++ function as a JavaScript function |
| `await cpp.install(specs, {channels, log})` | installs conda packages into the running runtime (see "Packages at run time"); `cpp.installed`: what was installed |
| `cpp.interrupt()` | ends a waiting `execAsync` |
| `cpp.terminate()` | callbacks of this runtime do nothing from now on |
| `cpp.FS`, `cpp.threads`, `cpp.jspi` | emscripten's file system; what this runtime can do |
| `CppError` | what all of these throw. `kind`: `compile` (message: clang's diagnostics, with `input:<line>:<column>`), `exception` (uncaught C++ exception: type and `what()`), `crash` (a trap; the runtime is gone) |

## C++

| | |
|---|---|
| `js::global()`, `js::global("document")` | `globalThis`, a property of it |
| `v["name"]`, `v.set("name", x)` | read and write a property |
| `v.call("method", args...)`, `v(args...)`, `v.new_(args...)` | call a method, a function, a constructor |
| `v.as<T>()`, `v.call<T>(...)` | to a C++ type (numbers, bool, `std::string`) |
| `js::val::object()`, `js::val::array()`, `null()`, `undefined()` | new values |
| `js::callback(lambda)` | a JavaScript function that calls the lambda (arguments and result are converted) |
| `js::await(promise)` | waits for a promise, gives its value; a rejected one is a `std::runtime_error` |
| `js::sleep(ms)` | a promise, for `js::await(js::sleep(100))` |

`std::cout` goes to `print`.

## Waiting for JavaScript

`js::await` uses JSPI (`WebAssembly.Suspending`; Chrome 137+, Firefox 139+, node 24+), not Asyncify. It works in code started with `execAsync`. Elsewhere (in `exec`, in a callback called by JavaScript, in a browser without JSPI) it throws an exception that says so; `promise.call("then", js::callback(...))` works everywhere.

One limit: a call cannot wait inside an inline function or a template in the same `exec` that first uses it (emscripten calls those through JavaScript). Lambdas and normal functions are fine.

## Packages at run time

```js
await cpp.install(['nlohmann_json', 'box2d'], { log: console.log });
cpp.exec('#include <nlohmann/json.hpp>\n#include <box2d/box2d.h>');
cpp.eval('b2GetVersion().major'); // 3
```

`cpp.install` gives the work to [mambajs](https://github.com/emscripten-forge/mambajs) (0.26.0, bundled into `dist/mambajs.js` + `dist/unpack.wasm` by `pixi run mambajs` and loaded on the first call): it solves the specs against the channels (default: `emscripten-forge/7x-experimental` and `conda-forge`), downloads the packages and unpacks them into the file system, whose root is the conda prefix: headers land in `/include`, where `#include` looks, libraries in `/lib`. `src/install.js` (the same file in rjs and luajs) adds what mambajs does not do: `emscripten-abi` is pinned to the flavor of the runtime (a runtime with threads gets packages built with threads), and the shared libraries of the new packages (`lib/*.so`) are loaded right away, with the C library's `dlopen`, so that their functions can be called (also from a `std::thread`) without a link step.

It returns the packages it installed (`[{name, version, build, size, seconds}]`) and rejects with the solver's message if the specs cannot be solved. In the demo: the field next to the Run button and the examples "Packages: JSON" (header-only) and "Packages: Box2D" (a shared library); `nlohmann_json` + `box2d` + `xtensor` + `libzlib` are 1.5 MB and take about a second.

Limits: nothing is removed or updated. A header that an `#include` did not find before the install is still not found after it (clang remembers the miss): install first, or start a new runtime. Packages that only have a static library (`.a`) cannot be used. The packages the runtime itself was built from (LLVM, cppinterop) are not known to the solver, so a package that needs another version of them is installed next to them and will not work.

## Threads

`createCppJs({threads: true})` loads a second build of the runtime (`pixi run build-threads`). Interpreted code can then use `std::thread`, `std::atomic`, `std::mutex`.

- The page has to be cross-origin isolated (`Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`), otherwise `createCppJs` throws an error that says so. `pixi run serve` sends the headers; for a static host, `coi-sw.js` is a service worker that adds them (the demo uses it, one reload).
- JavaScript values belong to the thread that started cppjs (the main thread). Using `js::` in another thread throws a `std::runtime_error`. Threads compute, the main thread talks to the page.
- Callbacks run on the main thread. The browser does not let the main thread wait for a new worker, so there is a pool of workers (`threadPoolSize`, default 4) made at startup: up to that many threads can be started and joined at once, also in one `exec`. More threads work as soon as the code returns to the event loop in between.
- Do not block the main thread for long (a `join` on a thread that runs for seconds freezes the page); let the thread set a `std::atomic` and look at it in an animation frame, as the "Threads" example of the demo does.

## Build, test, try

```
pixi run build            # dist/  (plain build)
pixi run build-threads    # dist/  (build with threads)
pixi run test             # headless chromium: API and demo page, every build in dist/; then node
pixi run serve            # http://localhost:8765/demo/
```

Packages come from `https://prefix.dev/emscripten-forge/7x-experimental` (emscripten 7.0.5) and conda-forge. Nothing from LLVM is built here.

`recipe/` is a draft of the emscripten-forge recipe (both flavors, from the compiler). `package.json` is the layout of the npm package (`npm pack --dry-run`).

## Sizes and timings

| file | size | gzip |
|---|---|---|
| `libclangCppInterOp.so` (clang, from the channel) | 92.9 MB | 28.8 MB |
| `cppjs-runtime.data` (C and C++ headers) | 16.7 MB | 2.1 MB |
| `cppjs-runtime.js` | 2.4 MB | 0.3 MB |
| `cppjs-runtime.wasm` | 1.2 MB | 0.5 MB |
| `cppjs.js` | 9 KB | |

Headless Chromium on an Apple M-series laptop, files from the local server: `createCppJs` 0.85 s, first `exec` 3 ms, an `exec` that includes `<vector> <string> <iostream>` 0.28 s, the first example of the demo 0.46 s, a 480x360 Mandelbrot image 0.28 s.

## What is missing

- Redefinition is an error, as in clang-repl; the demo starts a fresh runtime for every Run.
- A running `exec` cannot be interrupted (only a waiting `execAsync`); an endless loop freezes the page. Running in a web worker is not done.
- A trap (out of bounds, `abort`) ends the runtime: `CppError` of kind `crash`, make a new one.
- A statement of the form `a::b(x)(lambda)` at the top level can crash clang (`js::global("setTimeout")(js::callback(...))`); write `js::global().call("setTimeout", js::callback(...), 10)`.
- Callbacks made with `js::callback` are never freed.
- No conversion of containers (`std::vector` to an array), no classes exposed to JavaScript, no typed arrays without a copy.
- wasm64, Safari (no JSPI: `js::await` is not there, the rest should work; not tested), Firefox (not tested).
- The 93 MB side module is too big for some CDNs.

## License

MIT
