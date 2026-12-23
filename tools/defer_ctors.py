"""Change one line of the JavaScript emscripten wrote for the runtime.

emscripten's loader runs the constructors of a library when it has loaded it
(`init()`). For the modules clang's interpreter makes (incr_module_N.wasm:
the code of one exec; its "constructors" are the top-level statements) the
runtime wants to do that itself, from wasm, after the load: called from the
loader's JavaScript, a C++ exception of the code is swallowed by dlopen and
the code cannot suspend (JSPI). So such constructors are put into
Module.cppjsCtors (see src/cppjs.cpp: process) and not called.

    defer_ctors.py <cppjs-runtime.js>
"""

import sys
from pathlib import Path

OLD = "if(runtimeInitialized)init();else addOnPostCtor(init)"
NEW = (
    'if(runtimeInitialized){if(Module["cppjsCtors"]&&/incr_module_\\d+\\.wasm$/.test(libName))'
    'Module["cppjsCtors"].push(init);else init()}else addOnPostCtor(init)'
)

path = Path(sys.argv[1])
text = path.read_text()
if text.count(OLD) != 1 or "libName" not in text:
    sys.exit(f"{path}: the loader code to change was not found (another emscripten version?)")
path.write_text(text.replace(OLD, NEW))
