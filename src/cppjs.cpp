// The cppjs runtime: a main module that owns clang's interpreter (CppInterOp)
// and the few functions interpreted code needs to talk to JavaScript
// (declared in cppjs.hpp). The JavaScript API on top is src/cppjs.js.
#include <CppInterOp/CppInterOp.h>

#include <emscripten.h>
#include <emscripten/threading.h>
#include <emscripten/val.h>

#include <stdexcept>
#include <string>
#include <vector>

using emscripten::EM_VAL;
using emscripten::val;

extern "C"
{
    // Two entries of the function table that cppjs.js fills on the thread of
    // the runtime (their indexes are the same in every thread, which adding
    // table entries at run time would not guarantee):
    // the constructors of the module clang made of the code of an exec
    EMSCRIPTEN_KEEPALIVE void cppjs_ctor_slot() {}
    // JSPI: suspends until a promise is settled, gives {value} or {error}
    EMSCRIPTEN_KEEPALIVE EM_VAL cppjs_await_slot(EM_VAL) { return nullptr; }

    EMSCRIPTEN_KEEPALIVE void* cppjs_ctor_slot_ptr() { return reinterpret_cast<void*>(&cppjs_ctor_slot); }
    EMSCRIPTEN_KEEPALIVE void* cppjs_await_slot_ptr() { return reinterpret_cast<void*>(&cppjs_await_slot); }
}

namespace
{
    // volatile: called through the table, whatever the compiler knows
    void (*volatile g_ctor)() = &cppjs_ctor_slot;
    EM_VAL (*volatile g_await)(EM_VAL) = &cppjs_await_slot;

    bool g_has_jspi = false;     // set by cppjs.js
    bool g_can_suspend = false;  // inside execAsync, not inside a JS callback

    struct suspendable
    {
        bool before = g_can_suspend;
        explicit suspendable(bool value) { g_can_suspend = value; }
        ~suspendable() { g_can_suspend = before; }
    };

    // JavaScript values live in the thread that started the runtime.
    void check_thread(const char* what)
    {
        if (!emscripten_is_main_runtime_thread())
        {
            throw std::runtime_error(
                std::string(what) + ": JavaScript can only be used from the thread that started cppjs"
            );
        }
    }
}

EM_JS_DEPS(cppjs_deps, "$Emval,$wasmTable,_emval_decref");

// clang-format off

// A JS function that calls fn(ctx, [arguments]) in wasm.
EM_JS(EM_VAL, cppjs_make_function_js, (void* fn, void* ctx), {
    return Emval.toHandle((...args) => {
        let handle;
        try {
            handle = Module._cppjs_invoke(fn, ctx, Emval.toHandle(args));
        } catch (e) {
            throw Module.cppjsError ? Module.cppjsError(e) : e;
        }
        const result = Emval.toValue(handle);
        __emval_decref(handle);
        return result;
    });
});

EM_JS(void, cppjs_set_result_js, (EM_VAL value), {
    Module.cppjsResult = Emval.toValue(value);
});

// The code of an exec is compiled and starts to run: what clang wrote to
// stderr until now were warnings, not errors.
EM_JS(void, cppjs_begin_js, (), {
    Module.cppjsBegin?.();
});

// Puts the next waiting constructor function (see build.sh: the loader does
// not run those of an exec itself) into the table. false: there is none.
EM_JS(bool, cppjs_next_ctor_js, (void* slot), {
    const ctor = Module.cppjsCtors.shift();
    if (ctor) {
        wasmTable.set(slot, ctor);
    }
    return !!ctor;
});

EM_JS(EM_VAL, cppjs_sleep_js, (double milliseconds), {
    return Emval.toHandle(new Promise((resolve) => setTimeout(resolve, milliseconds)));
});
// clang-format on

namespace
{
    // The code is compiled into a wasm module and loaded; then its
    // constructors (global initializers, top-level statements) run here,
    // called from wasm: their C++ exceptions reach the caller of the exec,
    // and they can suspend (JSPI), neither of which works through the
    // JavaScript of the loader. 0: compiled.
    int process(const char* code)
    {
        const int status = Cpp::Process(code);
        while (cppjs_next_ctor_js(reinterpret_cast<void*>(&cppjs_ctor_slot)))
        {
            g_ctor();
        }
        return status;
    }
}

namespace cppjs
{
    using callback_fn = EM_VAL (*)(void* ctx, EM_VAL args);

    EMSCRIPTEN_KEEPALIVE EM_VAL make_function(callback_fn fn, void* ctx)
    {
        check_thread("js::callback");
        return cppjs_make_function_js(reinterpret_cast<void*>(fn), ctx);
    }

    EMSCRIPTEN_KEEPALIVE void set_result(EM_VAL value)
    {
        val owner = val::take_ownership(value);
        cppjs_set_result_js(value);
    }

    EMSCRIPTEN_KEEPALIVE EM_VAL sleep(double milliseconds)
    {
        check_thread("js::sleep");
        return cppjs_sleep_js(milliseconds);
    }

    // Waits for a promise: suspends the wasm stack (JSPI) until it settles.
    EMSCRIPTEN_KEEPALIVE EM_VAL await(EM_VAL promise)
    {
        check_thread("js::await");
        if (!g_has_jspi)
        {
            throw std::runtime_error(
                "js::await: this browser has no JSPI (WebAssembly.Suspending); use promise.then(js::callback(...))"
            );
        }
        if (!g_can_suspend)
        {
            throw std::runtime_error(
                "js::await: cannot wait here, only in code started with execAsync (not with exec or eval, and "
                "not in a callback called by JavaScript); use promise.then(js::callback(...))"
            );
        }
        val settled = val::take_ownership(g_await(promise));
        if (settled.hasOwnProperty("error"))
        {
            throw std::runtime_error(val::global("String")(settled["error"]).as<std::string>());
        }
        return settled["value"].release_ownership();
    }
}

extern "C"
{
    // JavaScript calls into interpreted code (see cppjs_make_function_js).
    EMSCRIPTEN_KEEPALIVE EM_VAL cppjs_invoke(cppjs::callback_fn fn, void* ctx, EM_VAL args)
    {
        // a callback runs on the JavaScript stack: it cannot suspend
        suspendable guard(false);
        return fn(ctx, args);
    }

    // argv: clang arguments, a null-terminated array. 1 on success.
    EMSCRIPTEN_KEEPALIVE int cppjs_init(const char** argv, bool has_jspi)
    {
        g_has_jspi = has_jspi;
        std::vector<const char*> args;
        for (; *argv; ++argv)
        {
            args.push_back(*argv);
        }
        return Cpp::CreateInterpreter(args) ? 1 : 0;
    }

    // 0 on success, otherwise clang's diagnostics are on stderr. C++
    // exceptions of the code pass through to JavaScript.
    EMSCRIPTEN_KEEPALIVE int cppjs_process(const char* code)
    {
        suspendable guard(false);
        return process(code);
    }

    // The same, as the entry point of execAsync (called through
    // WebAssembly.promising, so js::await may suspend).
    EMSCRIPTEN_KEEPALIVE int cppjs_process_async(const char* code)
    {
        suspendable guard(true);
        return process(code);
    }

    EMSCRIPTEN_KEEPALIVE void* cppjs_process_async_ptr()
    {
        return reinterpret_cast<void*>(&cppjs_process_async);
    }

    // first statement of every exec (added by cppjs.js)
    EMSCRIPTEN_KEEPALIVE void cppjs_begin()
    {
        cppjs_begin_js();
    }
}
