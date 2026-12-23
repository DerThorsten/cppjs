#!/bin/bash
set -euxo pipefail

# EM_FORGE_THREADS: set by the activation of the emscripten-mt compiler
CPPJS_NO_COPY=1 bash "${SRC_DIR}/build.sh" "${PREFIX}" "${PREFIX}/lib_js/cppjs" ${EM_FORGE_THREADS:+threads}

# the header of interpreted code (also inside the runtime's data file)
mkdir -p "${PREFIX}/include"
cp "${SRC_DIR}/src/cppjs.hpp" "${PREFIX}/include/cppjs.hpp"
