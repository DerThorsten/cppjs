// The cppjs runtime: a main module that owns clang's interpreter (CppInterOp)
// and the few functions interpreted code needs to talk to JavaScript
// (declared in cppjs.hpp). The JavaScript API on top is src/cppjs.js.
#include <CppInterOp/CppInterOp.h>

#include <cxxabi.h>
#include <dlfcn.h>
#include <emscripten.h>
#include <emscripten/threading.h>
#include <emscripten/val.h>

#include <cstdlib>
#include <stdexcept>
#include <string>
#include <typeinfo>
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

EM_JS_DEPS(cppjs_deps, "$Emval,$wasmTable,$UTF8ToString,_emval_decref");

// clang-format off

// A JS function that calls fn(ctx, [arguments]) in wasm.
EM_JS(EM_VAL, cppjs_make_function_js, (void* fn, void* ctx), {
    return Emval.toHandle((...args) => {
        if (Module.cppjsTerminated) {
            return undefined;
        }
        const handle = Module._cppjs_invoke(fn, ctx, Emval.toHandle(args));
        if (!handle) {
            throw Module.cppjsTakeException();
        }
        const result = Emval.toValue(handle);
        __emval_decref(handle);
        return result;
    });
});

EM_JS(void, cppjs_set_result_js, (EM_VAL value), {
    Module.cppjsResult = Emval.toValue(value);
});

// An uncaught C++ exception of interpreted code, for cppjsTakeException.
EM_JS(void, cppjs_set_exception_js, (const char* type, const char* what), {
    Module.cppjsException = [UTF8ToString(type), UTF8ToString(what)];
});

// The code of an exec is compiled and starts to run: what clang wrote to
// stderr until now were warnings, not errors.
EM_JS(void, cppjs_begin_js, (), {
    Module.cppjsBegin?.();
});

// Puts the next waiting constructor function (see tools/defer_ctors.py: the
// loader does not run those of an exec itself) into the table. false: none.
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

// A promise: the shared library is loaded asynchronously (cppjs.js).
EM_JS(EM_VAL, cppjs_load_js, (const char* path), {
    return Emval.toHandle(Module.cppjsLoad(UTF8ToString(path)));
});
// clang-format on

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

    void report(const std::type_info& type, const char* what)
    {
        int status = 0;
        char* name = abi::__cxa_demangle(type.name(), nullptr, nullptr, &status);
        cppjs_set_exception_js(name ? name : type.name(), what);
        std::free(name);
    }

    // Runs interpreted code. A C++ exception ends here (caught, so the C++
    // runtime is in order again) and is handed to JavaScript as data: false.
    // A JavaScript error passes through.
    template <class F>
    bool guarded(F&& f)
    {
        try
        {
            f();
            return true;
        }
        catch (const std::exception& e)
        {
            report(typeid(e), e.what());
        }
        catch (...)
        {
            const std::type_info* type = abi::__cxa_current_exception_type();
            if (!type)
            {
                throw;
            }
            report(*type, "");
        }
        return false;
    }

    // The code is compiled into a wasm module and loaded; then its
    // constructors (global initializers, top-level statements) run here,
    // called from wasm and not by the loader's JavaScript: so their C++
    // exceptions can be caught here, and they can suspend (JSPI).
    // 0: fine, 1: not compiled (diagnostics on stderr), 2: C++ exception.
    int process(const char* code)
    {
        if (Cpp::Process(code) != 0)
        {
            return 1;
        }
        bool fine = true;
        while (fine && cppjs_next_ctor_js(reinterpret_cast<void*>(&cppjs_ctor_slot)))
        {
            fine = guarded([] { g_ctor(); });
        }
        return fine ? 0 : 2;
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

    // Loads a shared library for all code that follows (RTLD_GLOBAL). Where
    // the code can wait (execAsync, JSPI) it is loaded asynchronously, so it
    // may be of any size; elsewhere with dlopen, which a browser's main
    // thread only does for small libraries.
    // (dlopen itself cannot be made to wait: it calls one import, and an
    // import that suspends may only be called where the stack can suspend.)
    EMSCRIPTEN_KEEPALIVE void load(const char* library)
    {
        std::string path = std::string(library).find('/') == std::string::npos ? std::string("/lib/") + library : library;
        if (g_has_jspi && g_can_suspend && emscripten_is_main_runtime_thread())
        {
            val promise = val::take_ownership(cppjs_load_js(path.c_str()));
            val::take_ownership(await(promise.as_handle()));
        }
        else if (!dlopen(path.c_str(), RTLD_NOW | RTLD_GLOBAL))
        {
            throw std::runtime_error(std::string("js::load: ") + dlerror());
        }
    }
}

extern "C"
{
    // JavaScript calls into interpreted code (see cppjs_make_function_js).
    // null: a C++ exception.
    EMSCRIPTEN_KEEPALIVE EM_VAL cppjs_invoke(cppjs::callback_fn fn, void* ctx, EM_VAL args)
    {
        // a callback runs on the JavaScript stack: it cannot suspend
        suspendable guard(false);
        EM_VAL result = nullptr;
        guarded([&] { result = fn(ctx, args); });
        return result;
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
