// A smoke test in node (no browser): what the conda recipe runs.
//
//   node tests/node.mjs <folder with cppjs.js> [threads] [folder with libclangCppInterOp.so]
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [folder, mode, libFolder] = process.argv.slice(2);
const threads = mode === 'threads';
const { createCppJs } = await import(pathToFileURL(resolve(folder, 'cppjs.js')).href);

const output = [];
const start = performance.now();
const cpp = await createCppJs({
    threads,
    print: (line) => output.push(line),
    locateFile: (file) => (libFolder && file.endsWith('.so') ? join(resolve(libFolder), file) : file),
});
console.log(`createCppJs: ${Math.round(performance.now() - start)} ms (threads: ${cpp.threads}, JSPI: ${cpp.jspi})`);

cpp.exec('#include <iostream>\nint counter = 40;\nint add(int a, int b) { return a + b; }');
cpp.exec('counter += 2; std::cout << "counter is " << counter << std::endl;');
assert.equal(cpp.eval('counter'), 42);
assert.deepEqual(output, ['counter is 42']);
assert.equal(cpp.function('add')(2, 3), 5);

assert.throws(() => cpp.exec('int broken = ;'), { kind: 'compile', message: /input:1:14: error: expected expression/ });
assert.throws(() => cpp.exec('#include <stdexcept>\nthrow std::runtime_error("boom");'), { message: 'std::runtime_error: boom' });

globalThis.fromCpp = [];
cpp.exec('js::global("fromCpp").call("push", "text", 1.5);\njs::global().set("twice", js::callback([](int x) { return 2 * x; }));');
assert.deepEqual(globalThis.fromCpp, ['text', 1.5]);
assert.equal(globalThis.twice(21), 42);

if (cpp.jspi) {
    await cpp.execAsync('js::await(js::sleep(20)); counter = 100;');
    assert.equal(cpp.eval('counter'), 100);
}
if (threads) {
    cpp.exec('#include <thread>\n#include <atomic>\nstd::atomic<int> sum{0};\nstd::thread worker([] { for (int i = 1; i <= 100; ++i) sum += i; });\nworker.join();');
    assert.equal(cpp.eval('sum.load()'), 5050);
}
// cpp.install, where the bundle of mambajs is there (not in the conda package):
// a header-only library and a shared library from the channel (downloads)
if (existsSync(resolve(folder, 'mambajs.js'))) {
    const added = await cpp.install(['nlohmann_json', 'libzlib']);
    cpp.exec('#include <nlohmann/json.hpp>\n#include <zlib.h>\nint size = nlohmann::json::parse("[1, 2, 3]").size();\ndouble crc = crc32(0L, (const unsigned char*)"hello", 5);');
    assert.equal(cpp.eval('size'), 3);
    assert.equal(cpp.eval('crc'), 907060870);
    if (threads) {
        cpp.exec('std::atomic<int> thread_crc{0};\nstd::thread caller([] { thread_crc = (int)crc32(0L, (const unsigned char*)"hello", 5); });\ncaller.join();');
        assert.equal(cpp.eval('thread_crc.load()'), 907060870);
    }
    console.log(`install: ${added.map((p) => `${p.name} ${p.version}`).join(', ')}`);
}
console.log('ok');
process.exit(0);
