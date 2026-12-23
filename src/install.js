// Conda packages at run time: mambajs (https://github.com/emscripten-forge/mambajs)
// solves, downloads and unpacks them into the file system of an emscripten
// main module and loads their shared libraries. The logic is mambajs's; this
// only says what the module is. The same file in rjs, cppjs and luajs.
//
// The module must be a main module (-sMAIN_MODULE=1) that exports the runtime
// methods FS, LDSO, promiseMap, stringToNewUTF8, wasmExports, addRunDependency
// and removeRunDependency, and the root of its file system is the conda prefix.

export const CHANNELS = ["https://prefix.dev/emscripten-forge/7x-experimental", "https://prefix.dev/conda-forge"];

// Loads shared libraries (paths in the file system) now, asynchronously, with
// the C library's dlopen (so threads get them too): when the language loads
// one later (dlopen, synchronous) it is there already. A browser's main thread
// cannot compile a large library synchronously.
// (Not mambajs's loadSharedLibs: it loads a library by its file name with the
// flag `fs`, which emscripten 7 no longer has, and needs getDylinkMetadata,
// which emscripten 7 does not export.)
// Libraries in /lib are loaded globally and are also known by their file name,
// as a library that needs them asks for them.
export async function loadLibraries(module, paths, log = () => {}) {
  const { FS, LDSO, wasmExports } = module;
  const RTLD_NOW = 2, RTLD_GLOBAL = 256;
  const shared = (path) => /^\/lib\/[^/]+$/.test(path);
  let count = 0;
  for (const path of paths.sort((a, b) => shared(b) - shared(a))) {
    const real = FS.lookupPath(path, { follow: true }).path; // libx.so -> libx.so.1: one library
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (!LDSO.loadedLibsByName[real] && !(shared(path) && LDSO.loadedLibsByName[name])) {
      const file = module.stringToNewUTF8(real);
      const promise = wasmExports.emscripten_dlopen_promise(file, RTLD_NOW | (shared(path) ? RTLD_GLOBAL : 0));
      try {
        await module.promiseMap.get(promise).promise;
        count++;
      } catch (error) {
        log(`${path} could not be loaded${error ? ": " + error : ""}`);
      }
      module.promiseMap.free(promise);
      wasmExports.free(file);
    }
    const dso = LDSO.loadedLibsByName[real] ?? LDSO.loadedLibsByName[name];
    if (dso) LDSO.loadedLibsByName[path] ??= dso;
    if (dso && shared(path)) LDSO.loadedLibsByName[name] ??= dso;
  }
  return count;
}

/**
 * - module: the emscripten module
 * - threads: its ABI flavor (packages of the other flavor cannot be loaded)
 * - installed: [{name, version, build}], the packages the module has
 *   already. They stay as they are (their libraries are loaded) and are not
 *   downloaded; what gets installed is added.
 * - mambajs: the URL of the bundle (dist/mambajs.js, next to it unpack.wasm)
 *
 * Returns `install(specs, {channels, log, load})`: a promise of the packages
 * it installed, [{name, version, build, size, seconds}]. `load: false`: their
 * shared libraries are not loaded now (the language loads them when asked).
 */
export function createInstall({ module, threads = false, installed = [], mambajs }) {
  let untar;
  const install = async (specs, { channels = CHANNELS, log = () => {}, load = true } = {}) => {
    const t0 = performance.now();
    const seconds = () => ((performance.now() - t0) / 1000).toFixed(1);
    // in node the archive reader needs `require` (it is bundled as an ES module)
    if (typeof process === "object" && process.versions?.node) globalThis.require ??= (await import("node:module")).createRequire(import.meta.url);
    // Installed packages are pinned: for the solver they would only be a
    // preference (it would replace R by a newer R).
    const pins = [`emscripten-abi=*=${threads ? "pthreads" : "nothreads"}_*`, ...installed.map((p) => `${p.name}==${p.version}=${p.build}`)];
    // The solver (rattler, wasm) fails on a channel whose server compresses
    // repodata.json ("Content-Encoding: gzip": GitHub Pages, most static
    // hosts): "time not implemented on this platform". The body is unpacked
    // by fetch already; the solver does not get to see the header.
    const fetch = globalThis.fetch;
    globalThis.fetch = async (...args) => {
      const response = await fetch(...args);
      if (!response.headers.has("content-encoding")) return response;
      const copy = new Response(response.body, response);
      copy.headers.delete("content-encoding");
      return Object.defineProperty(copy, "url", { value: response.url });
    };
    let mamba, lock;
    try {
      mamba = await import(/* @vite-ignore */ /* webpackIgnore: true */ mambajs);
      const empty = { lockVersion: mamba.MAMBAJS_LOCK_VERSION, platform: "emscripten-wasm32", specs: [], packages: {}, pipPackages: {} };
      lock = await mamba.solve({ ymlOrSpecs: [...specs, ...pins], currentLock: { ...empty, ...mamba.formatChannels(channels) } });
    } finally {
      globalThis.fetch = fetch;
    }
    const have = new Set(installed.map((p) => p.name));
    const packages = Object.entries(lock.packages).filter(([, p]) => !have.has(p.name));
    const megabytes = packages.reduce((sum, [, p]) => sum + (p.size ?? 0), 0) / 1e6;
    log(`solved in ${seconds()} s: ${packages.length} packages to install, ${megabytes.toFixed(1)} MB`);

    untar ??= await mamba.initUntarJS(() => new URL("unpack.wasm", mambajs).href);
    const libs = {};
    // one call per package: mambajs reports nothing while it works
    await Promise.all(
      packages.map(async ([file, p]) => {
        const result = await mamba.installPackagesToEmscriptenFS({
          packages: { packages: { [file]: p }, pipPackages: {} },
          channels: lock.channelInfo,
          Module: module,
          untarjs: untar,
        });
        Object.assign(libs, result.sharedLibs);
        p.seconds = Number(seconds());
        log(`${seconds()} s  ${p.name} ${p.version} ${p.build} (${((p.size ?? 0) / 1e6).toFixed(2)} MB)`);
      })
    );
    const count = load ? await loadLibraries(module, Object.values(libs).flat(), log) : 0;
    log(`done in ${seconds()} s${count ? `, ${count} shared libraries loaded` : ""}`);
    const added = packages.map(([, p]) => ({ name: p.name, version: p.version, build: p.build, size: p.size, seconds: p.seconds }));
    installed.push(...added);
    return added;
  };
  // one at a time
  let queue = Promise.resolve();
  return (specs, options) => (queue = queue.catch(() => {}).then(() => install([specs].flat(), options)));
}
