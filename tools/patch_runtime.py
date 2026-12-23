"""Change some places of the JavaScript emscripten wrote for the runtime, all
in its loader of dynamic libraries, all for the modules clang's interpreter
makes of the code of an exec (incr_module_N.wasm).

1. The loader runs the constructors of a library when it has loaded it
   (`init()`); those of an exec are its top-level statements. The runtime
   wants to run them itself, from wasm, after the load: called from the
   loader's JavaScript, a C++ exception of the code is swallowed by dlopen
   and the code cannot suspend (JSPI). So they are put into Module.cppjsCtors
   and not called (see src/cppjs.cpp: process).

2. The loader passes the bytes of a library through Module.cppjsPatchModule
   first, if there is one (src/share-memory.js, in the build with threads).

3. With threads: such a module has no thread-local storage to set up (clang
   links it without the start file that would export `_emscripten_tls_init`).

4. With threads: the compiled module is not kept for thread workers started
   later; they read the file, so it goes through 2. for them too.

    patch_runtime.py <cppjs-runtime.js>
"""

import sys
from pathlib import Path

CHANGES = [
    (
        "if(runtimeInitialized)init();else addOnPostCtor(init)",
        'if(runtimeInitialized){if(Module["cppjsCtors"]&&/incr_module_\\d+\\.wasm$/.test(libName))'
        'Module["cppjsCtors"].push(init);else init()}else addOnPostCtor(init)',
    ),
    (
        "var loadWebAssemblyModule=(binary,flags,libName,localScope,handle)=>{",
        "var loadWebAssemblyModule=(binary,flags,libName,localScope,handle)=>{"
        'if(Module["cppjsPatchModule"])binary=Module["cppjsPatchModule"](binary,libName);',
    ),
]
# only in the build with threads
THREADS_CHANGES = [
    (
        'registerTLSInit(moduleExports["_emscripten_tls_init"],',
        'registerTLSInit(moduleExports["_emscripten_tls_init"]||(()=>0),',
    ),
    (
        "if(!ENVIRONMENT_IS_PTHREAD&&libName)sharedModules[libName]=module;",
        "if(!ENVIRONMENT_IS_PTHREAD&&libName&&!/incr_module_\\d+\\.wasm$/.test(libName))sharedModules[libName]=module;",
    ),
]

path = Path(sys.argv[1])
text = path.read_text()
for old, new in CHANGES + (THREADS_CHANGES if "registerTLSInit" in text else []):
    if text.count(old) != 1:
        sys.exit(f"{path}: the loader code to change was not found (another emscripten version?): {old}")
    text = text.replace(old, new)
path.write_text(text)
