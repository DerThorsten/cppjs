"""Copy the headers interpreted code can include into one folder (the virtual
file system of the runtime): the emscripten sysroot, clang's resource
directory and cppjs.hpp. Left out: what a wasm page cannot use.

    stage_headers.py <sysroot>/include <prefix>/lib/clang/23 <cppjs.hpp> <out>
"""

import re
import shutil
import sys
from pathlib import Path

# top-level folders of the sysroot: other window systems, GL (not linked into
# the runtime), sanitizers, allocator internals
SYSROOT_SKIP = re.compile(r"^(SDL|fakesdl|X11|GL|GLES|GLES2|GLES3|GLFW|EGL|AL|KHR|sanitizer|mimalloc|webgpu|uuid)$")
# clang builtin headers of other targets
RESOURCE_SKIP = re.compile(
    r"^(arm|aarch64|altivec|amx|avx|hexagon|hvx|hlsl|opencl|ppc_wrappers|riscv|sifive|andes|lasx|lsx|larch|"
    r"vecintrin|s390|zos_wrappers|cuda_wrappers|openmp_wrappers|llvm_libc_wrappers|llvm_offload_wrappers|"
    r"velintrin)"
)


def copy(src: Path, dst: Path, skip: re.Pattern) -> None:
    dst.mkdir(parents=True)
    for entry in sorted(src.iterdir()):
        if skip.match(entry.name):
            continue
        if entry.is_dir():
            shutil.copytree(entry, dst / entry.name)
        else:
            shutil.copy2(entry, dst / entry.name)


def main() -> None:
    sysroot_include, resource_dir, header, out = map(Path, sys.argv[1:5])
    shutil.rmtree(out, ignore_errors=True)
    copy(sysroot_include, out / "include", SYSROOT_SKIP)
    copy(resource_dir / "include", out / "lib/clang/23/include", RESOURCE_SKIP)
    shutil.copy2(header, out / "include/cppjs.hpp")


if __name__ == "__main__":
    main()
