// The tests: the runtime in headless chromium.
//
//   node tests/run.mjs                    # all tests, every build in dist/
//   node tests/run.mjs --demo <url>       # only the demo page, at this URL
//   node tests/run.mjs --only <text>      # only the tests with this text in their name
//
// Run with `pixi run test` (playwright comes from the pixi environment).
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(join(process.env.CONDA_PREFIX ?? root, 'lib/node_modules/'));
const { chromium } = require('playwright');

const PORT = 8766;
const demoArg = process.argv.indexOf('--demo');
const demoUrl = demoArg > 0 ? process.argv[demoArg + 1] : null;
const onlyArg = process.argv.indexOf('--only');
const only = onlyArg > 0 ? process.argv[onlyArg + 1] : null;

// ---- API tests: functions that run in tests/page.html (window.cpp) ----
const apiTests = {
    'state persists between exec calls': async () => {
        cpp.exec('int counter = 40;');
        cpp.exec('counter += 2;');
        equal(cpp.eval('counter'), 42);
    },
    'eval gives numbers, booleans and strings': async () => {
        equal(cpp.eval('1.5 * 2'), 3);
        equal(cpp.eval('counter == 42'), true);
        equal(cpp.eval('std::string("abc") + "def"'), 'abcdef');
        equal(cpp.eval('"literal"'), 'literal');
        equal(cpp.eval('(void)0'), undefined);
    },
    'stdout reaches print': async () => {
        output.length = 0;
        cpp.exec('#include <iostream>\nstd::cout << "hello " << counter << std::endl;');
        equal(output.join('|'), 'hello 42');
    },
    'a C++ function is called from JavaScript': async () => {
        cpp.exec('double scale(double x, int n) { return x * n; }\nstd::string greet(std::string name) { return "hi " + name; }');
        equal(cpp.function('scale')(1.5, 4), 6);
        equal(cpp.function('greet')('js'), 'hi js');
    },
    'a compile error is a CppError with clang diagnostics': async () => {
        const e = await thrown(() => cpp.exec('int broken = ;\nint fine = 1;\nunknown_type x;'));
        assert(e instanceof CppError, 'CppError');
        equal(e.kind, 'compile');
        assert(e.message.includes('input:1:14: error: expected expression'), e.message);
        assert(e.message.includes('input:3:1: error: unknown type name'), e.message);
        equal(cpp.eval('counter'), 42);
    },
    'an uncaught C++ exception is a CppError': async () => {
        const e = await thrown(() => cpp.exec('#include <stdexcept>\ncounter = 43;\nthrow std::runtime_error("boom");\ncounter = 44;'));
        equal(e.kind, 'exception');
        equal(e.message, 'std::runtime_error: boom');
        equal(cpp.eval('counter'), 43);
        const other = await thrown(() => cpp.exec('throw 7;'));
        equal(other.message, 'int');
    },
    'C++ calls JavaScript': async () => {
        globalThis.fromCpp = [];
        cpp.exec(`
            auto list = js::global("fromCpp");
            list.call("push", 1, 2.5, "text", true);
            auto object = js::val::object();
            object.set("answer", counter);
            list.call("push", object);
            int length = list["length"].as<int>();
            std::string joined = js::global("JSON").call<std::string>("stringify", list);
        `);
        equal(JSON.stringify(fromCpp), '[1,2.5,"text",true,{"answer":43}]');
        equal(cpp.eval('length'), 5);
        equal(cpp.eval('joined'), '[1,2.5,"text",true,{"answer":43}]');
    },
    'js::callback: JavaScript calls C++ lambdas': async () => {
        cpp.exec(`
            int calls = 0;
            js::global().set("cppAdd", js::callback([](int a, int b) { ++calls; return a + b; }));
            js::global().set("cppEcho", js::callback([](js::val v) { return v; }));
            js::global().set("cppThrow", js::callback([] { throw std::runtime_error("in callback"); }));
        `);
        equal(cppAdd(2, 3), 5);
        const object = { a: 1 };
        equal(cppEcho(object), object);
        equal((await thrown(() => cppThrow())).message, 'std::runtime_error: in callback');
        equal(cpp.eval('calls'), 1);
    },
    'events and timers call back into C++': async () => {
        cpp.exec(`
            int clicks = 0, timeouts = 0;
            auto target = js::global("document").call("getElementById", "canvas");
            target.call("addEventListener", "click", js::callback([](js::val event) { clicks += event["detail"].as<int>(); }));
            js::global().call("setTimeout", js::callback([] { ++timeouts; }), 10);
        `);
        document.getElementById('canvas').dispatchEvent(new MouseEvent('click', { detail: 5 }));
        await new Promise((resolve) => setTimeout(resolve, 50));
        equal(cpp.eval('clicks'), 5);
        equal(cpp.eval('timeouts'), 1);
    },
    'C++ draws on a canvas': async () => {
        cpp.exec(`
            auto ctx = target.call("getContext", "2d");
            ctx.set("fillStyle", "rgb(255, 0, 0)");
            ctx.call("fillRect", 0, 0, 32, 64);
        `);
        const pixels = document.getElementById('canvas').getContext('2d').getImageData(0, 0, 64, 64).data;
        equal([...pixels.slice(0, 4)].join(), '255,0,0,255');
        equal([...pixels.slice(4 * 40, 4 * 40 + 4)].join(), '0,0,0,0');
    },
    'execAsync: js::await waits for a timer, the page stays responsive': async () => {
        assert(cpp.jspi, 'this browser has no JSPI');
        let ticks = 0;
        const timer = setInterval(() => ticks++, 5);
        const start = performance.now();
        await cpp.execAsync('js::await(js::sleep(60)); counter = 100;');
        clearInterval(timer);
        const elapsed = performance.now() - start;
        equal(cpp.eval('counter'), 100);
        assert(elapsed >= 60, `waited only ${elapsed} ms`);
        assert(ticks >= 3, `only ${ticks} other timers fired`);
    },
    'execAsync: js::await gets a fetched file': async () => {
        await cpp.execAsync(`
            auto response = js::await(js::global("fetch")("../demo/data.json"));
            auto data = js::await(response.call("json"));
            std::string title = data["title"].as<std::string>();
        `);
        equal(cpp.eval('title'), 'some numbers');
    },
    'execAsync: a rejected promise is a C++ exception': async () => {
        await cpp.execAsync(`
            std::string caught;
            try { js::await(js::global("Promise").call("reject", "nope")); }
            catch (const std::runtime_error& e) { caught = e.what(); }
        `);
        equal(cpp.eval('caught'), 'nope');
        const e = await thrown(() => cpp.execAsync('js::await(js::global("fetch")("http://localhost:1/nothing"));'));
        equal(e.kind, 'exception');
        assert(e.message.includes('TypeError'), e.message);
    },
    'js::await where it cannot wait is a clear error': async () => {
        const e = await thrown(() => cpp.exec('js::await(js::sleep(1));'));
        assert(e.message.includes('js::await: cannot wait here, only in code started with execAsync'), e.message);
        cpp.exec('js::global().set("awaitInCallback", js::callback([] { js::await(js::sleep(1)); }));');
        assert((await thrown(() => awaitInCallback())).message.includes('cannot wait here'), 'in a callback');
        // and the callback form always works
        cpp.exec('int later = 0; js::sleep(5).call("then", js::callback([] { later = 1; }));');
        await new Promise((resolve) => setTimeout(resolve, 40));
        equal(cpp.eval('later'), 1);
    },
    'interrupt ends a waiting execAsync': async () => {
        const run = cpp.execAsync('js::await(js::sleep(60000));');
        await new Promise((resolve) => setTimeout(resolve, 20));
        cpp.interrupt();
        equal((await thrown(() => run)).message, 'std::runtime_error: interrupted');
    },
};

// cpp.install: conda packages from the channel (they are downloaded from prefix.dev)
const installTests = {
    'install: header-only packages are found by #include': async () => {
        const start = performance.now();
        const added = await cpp.install(['nlohmann_json', 'xtensor']);
        const seconds = ((performance.now() - start) / 1000).toFixed(1);
        const names = added.map((p) => p.name);
        assert(names.includes('nlohmann_json') && names.includes('xtensor') && names.includes('xtl'), names.join());
        cpp.exec('#include <nlohmann/json.hpp>\nstd::string dumped = nlohmann::json::parse("{\\"a\\": [1, 2]}").dump();');
        equal(cpp.eval('dumped'), '{"a":[1,2]}');
        cpp.exec('#include <xtensor/containers/xarray.hpp>\n#include <xtensor/core/xmath.hpp>\nxt::xarray<double> grid = {{1.0, 2.0}, {3.0, 4.0}};\ndouble total = xt::sum(grid * 2.0)();');
        equal(cpp.eval('total'), 20);
        return `${names.join(', ')}: ${(added.reduce((sum, p) => sum + p.size, 0) / 1e6).toFixed(1)} MB in ${seconds} s`;
    },
    'install: shared libraries are loaded and called': async () => {
        await cpp.install(['box2d', 'libzlib']);
        assert(cpp.Module.LDSO.loadedLibsByName['libbox2d.so'], 'libbox2d.so is not loaded');
        cpp.exec(`
            #include <box2d/box2d.h>
            #include <zlib.h>
            b2WorldDef world_def = b2DefaultWorldDef();
            world_def.gravity = b2Vec2{0.0f, -10.0f};
            b2WorldId world = b2CreateWorld(&world_def);
            b2BodyDef body_def = b2DefaultBodyDef();
            body_def.type = b2_dynamicBody;
            body_def.position = b2Vec2{0.0f, 4.0f};
            b2BodyId body = b2CreateBody(world, &body_def);
            b2Polygon box = b2MakeBox(1.0f, 1.0f);
            b2ShapeDef shape_def = b2DefaultShapeDef();
            b2CreatePolygonShape(body, &shape_def, &box);
            for (int i = 0; i < 60; ++i) b2World_Step(world, 1.0f / 60.0f, 4);
            double fallen = 4.0 - b2Body_GetPosition(body).y;
            double crc = crc32(0L, (const unsigned char*)"hello", 5);
        `);
        const fallen = cpp.eval('fallen');  // 1 s of free fall with g = 10
        assert(fallen > 4.9 && fallen < 5.2, `the box fell ${fallen} m`);
        equal(cpp.eval('crc'), 907060870);
    },
    'install without loading; js::load loads asynchronously in execAsync': async () => {
        await cpp.install(['libqdldl'], { load: false });
        const loaded = () => Object.keys(cpp.Module.LDSO.loadedLibsByName).filter((name) => name.includes('qdldl'));
        assert(loaded().length === 0, `loaded already: ${loaded()}`);
        // the library is used in the exec that loads it, and in the next one
        const use = 'QDLDL_int Ap[] = {0, 1}; QDLDL_int Ai[] = {0}; QDLDL_int work[1], Lnz[1], etree[1];';
        await cpp.execAsync(`#include <qdldl/qdldl.h>\njs::load("libqdldl.so");\n${use}\nint columns = (int)QDLDL_etree(1, Ap, Ai, work, Lnz, etree);`);
        assert(loaded().length > 0, 'libqdldl.so is not loaded');
        equal(cpp.eval('columns'), 0);  // a 1x1 matrix: L has no entries below the diagonal
        equal(cpp.eval('(int)QDLDL_etree(1, Ap, Ai, work, Lnz, etree)'), 0);
        // a library that is not there: a C++ exception with the reason
        const e = await thrown(() => cpp.execAsync('js::load("libnothere.so");'));
        assert(e.message.includes('libnothere.so'), e.message);
        // in exec (cannot wait): the synchronous dlopen, fine for a library that is loaded or small
        cpp.exec('js::load("libqdldl.so");');
        return `cpp.jspi: ${cpp.jspi}, ${loaded().join(', ')}`;
    },
    'js::install: C++ code installs a package, the next exec includes it': async () => {
        if (!cpp.jspi) return 'no JSPI: not run';
        const before = cpp.installed.length;
        await cpp.execAsync('int added = js::install("eigen");');
        assert(cpp.eval('added') >= 1 && cpp.installed.length === before + cpp.eval('added'), `${cpp.eval('added')} added`);
        cpp.exec('#include <eigen3/Eigen/Core>\nEigen::Vector3d v(1, 2, 3);');
        equal(cpp.eval('v.sum()'), 6);
        // where the code cannot wait: an exception that says so
        const e = await thrown(() => cpp.exec('js::install("libzlib");'));
        assert(e.message.includes('only in code started with execAsync'), e.message);
        const unknown = await thrown(() => cpp.execAsync('js::install("this-package-does-not-exist");'));
        assert(unknown.message.includes('No candidates were found'), unknown.message);
        return `eigen and ${cpp.eval('added') - 1} more`;
    },
    'install: the flavor of the runtime, nothing twice, an unknown package': async () => {
        const abi = cpp.installed.find((p) => p.name === 'emscripten-abi');
        assert(abi.build.startsWith(cpp.threads ? 'pthreads' : 'nothreads'), abi.build);
        equal((await cpp.install(['box2d'])).length, 0);
        const e = await thrown(() => cpp.install(['this-package-does-not-exist']));
        assert(e.message.includes('No candidates were found'), e.message);
    },
};

// last: the runtime is unusable afterwards
const crashTest = {
    'a trap is a CppError, the runtime refuses to go on': async () => {
        const e = await thrown(() => cpp.exec('__builtin_trap();'));
        equal(e.kind, 'crash');
        assert(e.message.includes('create a new one'), e.message);
        equal((await thrown(() => cpp.eval('1'))).kind, 'crash');
    },
};

const threadTests = {
    'a std::thread computes, the main thread gets the result': async () => {
        cpp.exec(`
            #include <atomic>
            #include <thread>
            std::atomic<long long> sum{0};
            void start() {
                std::thread([] { long long s = 0; for (int i = 1; i <= 1000000; ++i) s += i; sum = s; }).detach();
            }
        `);
        cpp.function('start')();
        for (let i = 0; i < 100 && cpp.eval('sum.load() == 0'); ++i) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        equal(cpp.eval('(double)sum.load()'), 500000500000);
    },
    'threads started and joined by top-level statements': async () => {
        cpp.exec(`
            #include <vector>
            std::atomic<int> top{0};
            std::vector<std::thread> pool;
            for (int i = 0; i < 3; ++i) pool.emplace_back([] { ++top; });
            for (auto& t : pool) t.join();
        `);
        equal(cpp.eval('top.load()'), 3);
    },
    'a thread is joined in a callback': async () => {
        cpp.exec(`
            int join_thread() { int value = 0; std::thread t([&] { value = 7; }); t.join(); return value; }
        `);
        equal(cpp.function('join_thread')(), 7);
    },
    'a thread calls an installed shared library': async () => {
        cpp.exec(`
            std::atomic<int> thread_crc{0};
            void crc_in_thread() {
                std::thread t([] { thread_crc = (int)crc32(0L, (const unsigned char*)"hello", 5); });
                t.join();
            }
        `);
        cpp.function('crc_in_thread')();
        equal(cpp.eval('thread_crc.load()'), 907060870);
    },
    'JavaScript in a thread is an error, not a crash': async () => {
        cpp.exec(`
            std::string thread_error;
            std::atomic<bool> thread_done{false};
            void use_js_in_thread() {
                std::thread([] {
                    try { js::sleep(1); } catch (const std::exception& e) { thread_error = e.what(); }
                    thread_done = true;
                }).detach();
            }
        `);
        cpp.function('use_js_in_thread')();
        for (let i = 0; i < 100 && !cpp.eval('thread_done.load()'); ++i) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert(cpp.eval('thread_error').includes('only be used from the thread that started cppjs'), cpp.eval('thread_error'));
    },
};

// ---- the runner ----
let passed = 0;
const failed = [];
async function test(name, f) {
    if (only && !name.includes('startup') && !name.includes('starts the runtime') && !name.includes(only)) return;
    try {
        let timer;
        const timeout = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('no result after 120 s')), 120000)));
        const note = await Promise.race([f(), timeout]).finally(() => clearTimeout(timer));
        passed++;
        console.log(`ok    ${name}${note ? `  (${note})` : ''}`);
    } catch (e) {
        failed.push(name);
        console.log(`FAIL  ${name}\n      ${String(e.message ?? e).split('\n').slice(0, 12).join('\n      ')}`);
    }
}

const canvasSum = (page) =>
    page.evaluate(() => {
        const canvas = document.getElementById('canvas');
        return canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.reduce((a, b) => a + b, 0);
    });
const outputText = (page) => page.evaluate(() => document.getElementById('output').innerText);
async function until(what, f, timeout = 30000) {
    const start = Date.now();
    for (;;) {
        const value = await f();
        if (value) return value;
        if (Date.now() - start > timeout) throw new Error(`timeout waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}

async function apiSuite(browser, base, threads) {
    const label = threads ? 'threads' : 'plain';
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(`${base}/tests/page.html`);
    await page.waitForFunction(() => window.loaded);
    await test(`[${label}] startup and first exec`, async () => {
        const times = await page.evaluate(async (threads) => {
            const start = performance.now();
            await create({ threads });
            const created = performance.now();
            cpp.exec('int first = 1;');
            const first = performance.now();
            cpp.exec('#include <vector>\n#include <string>\n#include <iostream>\nstd::vector<std::string> names{"a", "b"};');
            return [created - start, first - created, performance.now() - first].map(Math.round);
        }, threads);
        return `createCppJs ${times[0]} ms, first exec ${times[1]} ms, exec with <vector> <string> <iostream> ${times[2]} ms`;
    });
    for (const [name, f] of Object.entries({ ...apiTests, ...installTests, ...(threads ? threadTests : {}), ...crashTest })) {
        await test(`[${label}] ${name}`, () => page.evaluate(f));
    }
    await test(`[${label}] no uncaught errors in the page`, async () => {
        if (errors.length) throw new Error(errors.join('\n'));
    });
    await page.close();
}

async function demoSuite(browser, url, threads, label = threads ? 'threads demo' : 'demo') {
    const page = await browser.newPage();
    await page.goto(threads ? `${url}?threads` : url);
    const click = async (code) => {
        if (code !== undefined) await page.evaluate((code) => demo.setCode(code), code);
        await page.click('#run');
    };
    const choose = async (name) => {
        await page.selectOption('#examples', { label: name });
        await page.click('#run');
    };
    await test(`[${label}] the page starts the runtime`, async () => {
        await page.waitForFunction(() => window.demo, null, { timeout: 60000 });
        await page.evaluate(() => demo.ready);
        const status = await page.evaluate(() => document.getElementById('status').textContent);
        if (!status.includes(`threads: ${threads ? 'yes' : 'no'}`)) throw new Error(status);
        const editor = await page.evaluate(() => (document.querySelector('.cm-editor') ? 'CodeMirror' : 'textarea'));
        return `${status}; editor: ${editor}`;
    });
    await test(`[${label}] Run draws on the canvas and prints`, async () => {
        const before = await canvasSum(page);
        await click();
        await until('the print', async () => (await outputText(page)).includes('drew 24 circles'));
        if ((await canvasSum(page)) === before) throw new Error('the canvas did not change');
        return await page.evaluate(() => document.getElementById('status').textContent.split(' · ')[0]);
    });
    await test(`[${label}] Run again, with changed code`, async () => {
        await click((await page.evaluate(() => demo.getCode())).replace('int n = 24;', 'int n = 12;'));
        await until('the print', async () => (await outputText(page)).includes('drew 12 circles'));
    });
    await test(`[${label}] the animation moves, Stop ends it`, async () => {
        await choose('Animation');
        await until('the print', async () => (await outputText(page)).includes('balls are bouncing'));
        const first = await canvasSum(page);
        await until('another frame', async () => (await canvasSum(page)) !== first);
        await page.click('#stop');
        await page.waitForTimeout(100);
        const stopped = await canvasSum(page);
        await page.waitForTimeout(200);
        if ((await canvasSum(page)) !== stopped) throw new Error('the canvas still changes after Stop');
    });
    await test(`[${label}] mouse events reach C++`, async () => {
        await choose('Mouse');
        await until('the print', async () => (await outputText(page)).includes('move the mouse'));
        const box = await page.locator('#canvas').boundingBox();
        const before = await canvasSum(page);
        for (let i = 0; i < 10; ++i) {
            await page.mouse.move(box.x + 50 + 20 * i, box.y + 100 + 5 * i);
        }
        await until('sparks', async () => (await canvasSum(page)) !== before);
        await page.mouse.click(box.x + 100, box.y + 100);
        await until('the click', async () => (await outputText(page)).includes('click 1'));
    });
    await test(`[${label}] Mandelbrot: an image computed in C++`, async () => {
        await choose('Mandelbrot');
        const text = await until('the print', async () => /pixels in .* ms/.exec(await outputText(page)));
        return text[0];
    });
    await test(`[${label}] js::await: fetch and an animation loop`, async () => {
        await choose('Await (async)');
        await until('the fetch', async () => (await outputText(page)).includes('fetched some numbers: 12 values'));
        await until('the end of the loop', async () => (await outputText(page)).includes('done'));
    });
    await test(`[${label}] a compile error is shown with its line`, async () => {
        await click('#include <iostream>\nint main_value = 1;\nstd::cout << not_declared << std::endl;\n');
        await until('the error', async () => (await outputText(page)).includes("input:3:14: error: use of undeclared identifier 'not_declared'"));
        const status = await page.evaluate(() => document.getElementById('status').textContent);
        if (!status.startsWith('compile error')) throw new Error(status);
    });
    await test(`[${label}] an exception is shown`, async () => {
        await click('#include <vector>\nstd::vector<int> v(3);\nv.at(10) = 1;\n');
        await until('the error', async () => (await outputText(page)).includes('std::out_of_range'));
    });
    if (threads) {
        await test(`[${label}] threads compute while the canvas animates`, async () => {
            await choose('Threads');
            const first = await canvasSum(page);
            await until('a frame', async () => (await canvasSum(page)) !== first);
            try {
                await until('the end', async () => (await outputText(page)).includes('all threads are done'), 60000);
            } catch (e) {
                throw new Error(`${e.message}; output:\n${await outputText(page)}`);
            }
        });
    }
    // conda packages, installed by the page before the code runs (cpp.install)
    const installLog = (log) => `${/solved in .*/.exec(log)?.[0]}; ${/done in .*/.exec(log)?.[0]}`;
    await test(`[${label}] packages: a header-only library is installed and included`, async () => {
        await choose('Packages: JSON');
        await until('the print', async () => (await outputText(page)).includes('"title": "bars from JSON"'), 120000);
        const log = await outputText(page);
        if (!log.includes('nlohmann_json 3.')) throw new Error(log);
        return installLog(log);
    });
    await test(`[${label}] packages: C++ installs one itself (js::install), the next cell includes it; no long computation on the page`, async () => {
        const names = await page.evaluate(() => demo.examples.map((example) => example.name));
        if (names.includes('Long computation')) throw new Error(names.join(', '));
        await choose('Packages: installed from C++');
        await until('the print', async () => (await outputText(page)).includes('sum of squares, computed by xtensor: 91'), 120000);
        return installLog(await outputText(page));
    });
    await test(`[${label}] packages: a shared library is installed, loaded and called`, async () => {
        await choose('Packages: Box2D');
        await until('the print', async () => (await outputText(page)).includes('after 90 steps'), 120000);
        const first = await canvasSum(page);
        await until('another frame', async () => (await canvasSum(page)) !== first);
        const log = await outputText(page);
        await page.click('#stop');
        return `${installLog(log)}; ${/\d+ boxes fall.*/.exec(log)?.[0]}`;
    });
    await page.close();
}

// The demo with C++ in a web worker (?worker): it draws on an OffscreenCanvas,
// the page sends the input events of its canvas.
async function workerSuite(browser, url, threads, label = threads ? 'threads worker demo' : 'worker demo') {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(`${url}?worker${threads ? '&threads' : ''}`);
    const click = async (code) => {
        if (code !== undefined) await page.evaluate((code) => demo.setCode(code), code);
        await page.click('#run');
    };
    const choose = async (name) => {
        await page.selectOption('#examples', { label: name });
        await page.click('#run');
    };
    const printed = async (text, timeout) => {
        try {
            await until(`"${text}"`, async () => (await outputText(page)).includes(text), timeout);
        } catch (e) {
            throw new Error(`${e.message}; output:\n${await outputText(page)}`);
        }
    };
    const pixel = (x, y) => page.evaluate(([x, y]) => demo.pixel(x, y), [x, y]);  // asked from the worker
    const canvas = 'auto canvas = js::global("document").call("getElementById", "canvas");\nauto ctx = canvas.call("getContext", "2d");\n';
    const fill = (color) => `ctx.set("fillStyle", "${color}");\nctx.call("fillRect", 0, 0, 480, 360);\n`;

    await test(`[${label}] the page starts the runtime in a worker`, async () => {
        await page.waitForFunction(() => window.demo, null, { timeout: 60000 });
        await page.evaluate(() => demo.ready);
        const status = await page.evaluate(() => document.getElementById('status').textContent);
        if (!status.includes(`threads: ${threads ? 'yes' : 'no'}`) || !status.includes('in a worker')) throw new Error(status);
        return status;
    });
    await test(`[${label}] code draws on the OffscreenCanvas and prints`, async () => {
        await click(`#include <iostream>\n${canvas}${fill('rgb(255, 0, 0)')}std::cout << "drawn in a worker" << std::endl;\n`);
        await printed('drawn in a worker');
        const color = await pixel(10, 10);
        if (color.join() !== '255,0,0,255') throw new Error(`pixel: ${color}`);
    });
    await test(`[${label}] mouse events of the page reach C++`, async () => {
        await click(`#include <iostream>\n${canvas}${fill('rgb(0, 0, 0)')}
canvas.call("addEventListener", "mousemove", js::callback([](js::val event) {
    ${fill('rgb(0, 255, 0)').replaceAll('\n', ' ')}
    std::cout << "moved to " << event["offsetX"].as<int>() << std::endl;
}));
canvas.call("addEventListener", "click", js::callback([](js::val event) { std::cout << "clicked, button " << event["button"].as<int>() << std::endl; }));
std::cout << "listening" << std::endl;\n`);
        await printed('listening');
        const box = await page.locator('#canvas').boundingBox();
        await page.mouse.move(box.x + 40, box.y + 40);
        await page.mouse.move(box.x + 60, box.y + 50);
        await printed('moved to ');
        await until('the pixel', async () => (await pixel(10, 10)).join() === '0,255,0,255');
        await page.mouse.click(box.x + 60, box.y + 50);
        await printed('clicked, button 0');
    });
    await test(`[${label}] the page stays responsive while C++ computes`, async () => {
        await choose('Long computation');
        await page.waitForTimeout(500);
        const frames = await page.evaluate(() => new Promise((resolve) => {
            let n = 0;
            const frame = () => (n++, requestAnimationFrame(frame));
            frame();
            setTimeout(() => resolve(n), 1500);
        }));
        if (frames < 20) throw new Error(`${frames} frames of the page in 1.5 s`);
        await printed('worked for 3 seconds');
        return `${frames} frames of the page in 1.5 s`;
    });
    await test(`[${label}] js::await and fetch`, async () => {
        await choose('Await (async)');
        await printed('fetched some numbers: 12 values');
    });
    if (threads) {
        await test(`[${label}] threads started from the worker`, async () => {
            await choose('Threads');
            await printed('all threads are done', 60000);
        });
    }
    await test(`[${label}] packages are installed in the worker`, async () => {
        await choose('Packages: Box2D');
        await printed('after 90 steps', 120000);
    });
    await test(`[${label}] C++ installs a package itself (js::install), the next cell includes it`, async () => {
        await choose('Packages: installed from C++');
        await printed('sum of squares, computed by xtensor: 91', 120000);
        return /done in .*/.exec(await outputText(page))?.[0];
    });
    await test(`[${label}] Stop ends an endless loop, the next run works`, async () => {
        await click('for (;;) {}\n');
        await page.waitForTimeout(1000);
        await page.click('#stop');
        await click(`#include <iostream>\n${canvas}${fill('rgb(0, 0, 255)')}std::cout << "alive again" << std::endl;\n`);
        await printed('alive again');
        const color = await pixel(10, 10);
        if (color.join() !== '0,0,255,255') throw new Error(`pixel: ${color}`);
    });
    await test(`[${label}] no uncaught errors in the page`, async () => {
        if (errors.length) throw new Error(errors.join('\n'));
    });
    await page.close();
}

// What a visitor does, in a new profile (no cache, no service worker): every
// example, Run again, Stop. An error of an example, an uncaught error, a
// console error or a failed request fails.
async function visitSuite(browser, url, query) {
    const label = `visit ${query || '(default)'}`;
    const context = await browser.newContext();
    const page = await context.newPage();
    const problems = [];
    page.on('pageerror', (e) => problems.push(`uncaught: ${e}`));
    page.on('console', (message) => message.type() === 'error' && problems.push(`console: ${message.text()}`));
    page.on('requestfailed', (request) => problems.push(`request failed: ${request.url()} ${request.failure()?.errorText}`));
    page.on('response', (response) => response.status() >= 400 && problems.push(`${response.status()}: ${response.url()}`));
    await page.goto(url + query);
    await page.waitForFunction(() => window.demo, null, { timeout: 60000 });
    await page.evaluate(() => demo.ready);
    for (const name of await page.evaluate(() => demo.examples.map((example) => example.name))) {
        await test(`[${label}] example "${name}", and Run again`, async () => {
            await page.selectOption('#examples', { label: name });
            for (let i = 0; i < 2; ++i) {
                await page.click('#run');
                await page.waitForFunction(() => /^(compiled and ran|error|compile error|cppjs failed)/.test(document.getElementById('status').textContent), null, { timeout: 110000 });
                const status = await page.evaluate(() => document.getElementById('status').textContent);
                if (!status.startsWith('compiled and ran')) throw new Error(`${status}\n${await outputText(page)}`);
            }
            await page.evaluate(() => demo.stop());
        });
    }
    await test(`[${label}] no uncaught error, console error or failed request`, async () => {
        if (problems.length) throw new Error(problems.slice(0, 20).join('\n'));
    });
    await context.close();
}

let server = null;
let staticServer = null;
let browser = null;
try {
    browser = await chromium.launch({ headless: true });
    console.log(`chromium ${browser.version()}`);
    if (demoUrl) {
        await demoSuite(browser, demoUrl, false);
        await workerSuite(browser, demoUrl, false);
        await demoSuite(browser, demoUrl, true);
        await workerSuite(browser, demoUrl, true);
        for (const query of ['', '?worker', '?threads', '?threads&worker']) {
            await visitSuite(browser, demoUrl, query);
        }
    } else {
        server = spawn('python3', [join(root, 'tools/serve.py'), String(PORT), root], { stdio: 'ignore' });
        const base = `http://localhost:${PORT}`;
        await until('the server', () => fetch(`${base}/tests/page.html`).then((r) => r.ok, () => false));
        const builds = [false, ...(existsSync(join(root, 'dist/cppjs-runtime.mt.js')) ? [true] : [])];
        for (const threads of builds) {
            await apiSuite(browser, base, threads);
            await demoSuite(browser, `${base}/demo/`, threads);
            await workerSuite(browser, `${base}/demo/`, threads);
            await visitSuite(browser, `${base}/demo/`, threads ? '?threads' : '');
            await visitSuite(browser, `${base}/demo/`, threads ? '?threads&worker' : '?worker');
        }
        if (builds.length === 1) {
            console.log('skip  [threads] no dist/cppjs-runtime.mt.js (pixi run build-threads)');
        } else {
            // as on GitHub Pages: no isolation headers, the page's service worker adds them
            staticServer = spawn('python3', [join(root, 'tools/serve.py'), String(PORT + 1), root, 'plain'], { stdio: 'ignore' });
            const staticBase = `http://localhost:${PORT + 1}`;
            await until('the server', () => fetch(`${staticBase}/tests/page.html`).then((r) => r.ok, () => false));
            await demoSuite(browser, `${staticBase}/demo/`, true, 'static host, threads demo');
            await workerSuite(browser, `${staticBase}/demo/`, true, 'static host, threads worker demo');
        }
    }
} finally {
    await browser?.close();
    server?.kill();
    staticServer?.kill();
}
console.log(`\n${passed} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
