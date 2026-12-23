// Part of the runtime with threads (--pre-js, so every thread worker has it).
//
// clang's interpreter links the module of an exec (incr_module_N.wasm) for a
// memory that is not shared, which a runtime with threads cannot load
// ("mismatch in shared state of memory"). The loader passes the bytes of a
// library through this function first (tools/patch_runtime.py). For such a
// module it
// - rewrites the memory import to a shared one, and
// - in a thread worker takes the data and the start function out: linked
//   like this, a module writes the initial values of its global variables
//   into the (shared) memory whenever it is instantiated, and every worker
//   instantiates it again; that must only happen once, on the main thread.
Module['cppjsPatchModule'] = (binary, name) => {
    if (binary instanceof WebAssembly.Module || !/incr_module_\d+\.wasm$/.test(name)) {
        return binary;
    }
    const bytes = new Uint8Array(binary.buffer ?? binary, binary.byteOffset ?? 0, binary.byteLength);
    let pos = 8;
    const leb = () => {
        let value = 0, shift = 0, byte;
        do {
            byte = bytes[pos++];
            value |= (byte & 0x7f) << shift;
            shift += 7;
        } while (byte & 0x80);
        return value >>> 0;
    };
    const encode = (value) => {
        const out = [];
        do {
            out.push((value & 0x7f) | (value > 0x7f ? 0x80 : 0));
            value >>>= 7;
        } while (value);
        return out;
    };

    // the import section with a shared memory, as parts of the new file
    const shareMemory = (start, end) => {
        for (let n = leb(); n > 0; --n) {
            for (let names = 0; names < 2; ++names) {  // module, field
                const length = leb();
                pos += length;
            }
            const kind = bytes[pos++];
            if (kind === 0) {  // function: type
                leb();
            } else if (kind === 1) {  // table: element type, flags, min, max
                pos++;
                if (bytes[pos++] & 1) leb();
                leb();
            } else if (kind === 3) {  // global: type, mutable
                pos += 2;
            } else if (kind === 4) {  // tag: attribute, type
                pos++;
                leb();
            } else {  // memory: flags, min, max
                const limitsStart = pos;
                const flags = bytes[pos++];
                const min = leb();
                const max = flags & 1 ? leb() : 65536;
                const limits = [3, ...encode(min), ...encode(max)];
                const size = end - start - (pos - limitsStart) + limits.length;
                return [[2, ...encode(size)], bytes.subarray(start, limitsStart), limits, bytes.subarray(pos, end)];
            }
        }
        return null;
    };

    const parts = [bytes.subarray(0, 8)];
    while (pos < bytes.length) {
        const sectionStart = pos;
        const id = bytes[pos++];
        const size = leb();
        const start = pos;
        const end = start + size;
        if (id === 2) {
            parts.push(...(shareMemory(start, end) ?? [bytes.subarray(sectionStart, end)]));
        } else if (!(ENVIRONMENT_IS_PTHREAD && (id === 8 || id === 11 || id === 12))) {
            // (not in a worker: start function (it clears .bss), data, data count)
            parts.push(bytes.subarray(sectionStart, end));
        }
        pos = end;
    }
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
};
