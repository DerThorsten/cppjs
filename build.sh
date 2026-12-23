#!/bin/bash
# Build the cppjs runtime.
#
#   build.sh <host prefix> <out dir> [threads]
#
# <host prefix>: an emscripten-wasm32 environment with cppinterop and
# clangdev-static, in the flavor to build (threads: the emscripten-mt
# packages). Writes cppjs.js and cppjs-runtime[.mt].{js,wasm,data} and
# libclangCppInterOp[.mt].so into <out dir>.
set -euo pipefail

HOST_PREFIX="$1"
OUT="$2"
THREADS="${3:-}"
HERE="$(cd "$(dirname "$0")" && pwd)"

SUFFIX=""
FLAGS=()
if [ "${THREADS}" = "threads" ]; then
    SUFFIX=".mt"
    # workers are started with the runtime: a thread created later in a
    # synchronous call cannot wait for a new worker. The page may set
    # Module.pthreadPoolSize (createCppJs({threadPoolSize})).
    FLAGS+=(-pthread "-sPTHREAD_POOL_SIZE=Module.pthreadPoolSize||4" --pre-js "${HERE}/src/share-memory.js")
fi

SYSROOT="$(em-config CACHE)/sysroot"
STAGE="${OUT}/.stage${SUFFIX}"
mkdir -p "${OUT}"
python3 "${HERE}/tools/stage_headers.py" "${SYSROOT}/include" "${HOST_PREFIX}/lib/clang/23" "${HERE}/src/cppjs.hpp" "${STAGE}"

# The interpreter, a side module the runtime loads when it starts (by the name
# of the file linked here): a copy next to the runtime, or with
# CPPJS_NO_COPY=1 (the conda package) the one in the prefix.
LIB="${HOST_PREFIX}/lib/libclangCppInterOp.so"
if [ -z "${CPPJS_NO_COPY:-}" ]; then
    cp "${LIB}" "${OUT}/libclangCppInterOp${SUFFIX}.so"
    LIB="${OUT}/libclangCppInterOp${SUFFIX}.so"
fi

em++ "${HERE}/src/cppjs.cpp" -o "${OUT}/cppjs-runtime${SUFFIX}.js" \
    -std=c++20 -O2 -fwasm-exceptions -msimd128 \
    -I"${HOST_PREFIX}/include" \
    "${LIB}" \
    -lembind \
    -sMAIN_MODULE=1 \
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createCppJsRuntime \
    -sENVIRONMENT=web,worker,node \
    -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=128MB -sMAXIMUM_MEMORY=4GB -sSTACK_SIZE=32MB \
    -sFORCE_FILESYSTEM=1 \
    -sSUPPORT_LONGJMP=wasm \
    -sEXPORTED_RUNTIME_METHODS=FS,ENV,Emval,wasmTable,convertJsFunctionToWasm,stringToNewUTF8,HEAPU8,stackSave,stackRestore,LDSO,promiseMap,wasmExports,addRunDependency,removeRunDependency \
    -sEXPORTED_FUNCTIONS=_malloc,_free \
    --preload-file "${STAGE}/include@/include" \
    --preload-file "${STAGE}/lib@/lib" \
    "${FLAGS[@]+"${FLAGS[@]}"}"

python3 "${HERE}/tools/patch_runtime.py" "${OUT}/cppjs-runtime${SUFFIX}.js"
rm -rf "${STAGE}"
cp "${HERE}/src/cppjs.js" "${HERE}/src/install.js" "${OUT}/"
ls -l "${OUT}"
