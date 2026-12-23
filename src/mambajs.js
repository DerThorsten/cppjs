// What dist/mambajs.js is bundled from (`pixi run mambajs`): mambajs, and the
// function of its archive reader that mambajs does not export (it is needed to
// say where the reader's wasm file is: here it is inside the bundle).
export * from "@emscripten-forge/mambajs";
export { initUntarJS } from "@emscripten-forge/untarjs";
