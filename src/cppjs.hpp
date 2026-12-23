// cppjs.hpp: JavaScript from interpreted C++.
//
//   #include <cppjs.hpp>
//   auto document = js::global("document");
//   auto canvas = document.call<js::val>("getElementById", std::string("canvas"));
//   canvas.call<void>("addEventListener", std::string("click"),
//                     js::callback([](js::val event) { ... }));
//
// js::val is emscripten::val (see <emscripten/val.h>): properties with
// v["name"] and v.set("name", x), methods with v.call<T>("name", args...),
// v(args...) to call a function, v.new_(args...), v.as<T>().
#pragma once

#include <emscripten/val.h>

#include <cstddef>
#include <string>
#include <tuple>
#include <type_traits>
#include <utility>

// implemented in the cppjs runtime
namespace cppjs
{
    using callback_fn = emscripten::EM_VAL (*)(void* ctx, emscripten::EM_VAL args);
    emscripten::EM_VAL make_function(callback_fn fn, void* ctx);
    void set_result(emscripten::EM_VAL value);
    emscripten::EM_VAL await(emscripten::EM_VAL promise);
    emscripten::EM_VAL sleep(double milliseconds);
}

namespace js
{
    using emscripten::val;

    // globalThis, or a property of it: js::global("document")
    inline val global() { return val::global(); }
    inline val global(const char* name) { return val::global(name); }

    namespace detail
    {
        template <class F>
        struct signature : signature<decltype(&F::operator())> {};
        template <class R, class... A>
        struct signature<R (*)(A...)>
        {
            using result = R;
            using args = std::tuple<std::decay_t<A>...>;
        };
        template <class R, class... A>
        struct signature<R (*)(A...) noexcept> : signature<R (*)(A...)> {};
        template <class C, class R, class... A>
        struct signature<R (C::*)(A...)> : signature<R (*)(A...)> {};
        template <class C, class R, class... A>
        struct signature<R (C::*)(A...) const> : signature<R (*)(A...)> {};

        template <class T>
        T from_val(val v)
        {
            if constexpr (std::is_same_v<T, val>)
                return v;
            else
                return v.template as<T>();
        }

        template <class T>
        val to_val(T&& value)
        {
            if constexpr (std::is_same_v<std::decay_t<T>, val>)
                return std::forward<T>(value);
            else
                return val(std::forward<T>(value));
        }

        template <class F>
        val call(F& f)
        {
            if constexpr (std::is_void_v<decltype(f())>)
            {
                f();
                return val::undefined();
            }
            else
            {
                return to_val(f());
            }
        }

        template <class F, class... A, std::size_t... I>
        val apply(F& f, const val& args, std::tuple<A...>*, std::index_sequence<I...>)
        {
            auto bound = [&] { return f(from_val<A>(args[I])...); };
            return call(bound);
        }
    }

    // A JavaScript function that calls f. The arguments of f say how the
    // JavaScript arguments are converted (js::val: as they are; numbers,
    // bool, std::string); so does its result. f is kept alive forever.
    template <class F>
    val callback(F&& f)
    {
        using Fn = std::decay_t<F>;
        using Args = typename detail::signature<Fn>::args;
        cppjs::callback_fn trampoline = [](void* ctx, emscripten::EM_VAL handle) -> emscripten::EM_VAL
        {
            val args = val::take_ownership(handle);
            return detail::apply(
                       *static_cast<Fn*>(ctx),
                       args,
                       static_cast<Args*>(nullptr),
                       std::make_index_sequence<std::tuple_size_v<Args>>()
            )
                .release_ownership();
        };
        return val::take_ownership(cppjs::make_function(trampoline, new Fn(std::forward<F>(f))));
    }

    // Waits for a promise and returns its value; a rejected promise is
    // thrown as std::runtime_error. Only in code started with execAsync.
    // (static: a call of an inline function or a template goes through
    // JavaScript in the exec that uses it first, and JavaScript on the stack
    // cannot be suspended. The same holds for your own templates.)
    static inline val await(const val& promise)
    {
        return val::take_ownership(cppjs::await(promise.as_handle()));
    }

    // A promise that resolves after some milliseconds: js::await(js::sleep(16))
    inline val sleep(double milliseconds)
    {
        return val::take_ownership(cppjs::sleep(milliseconds));
    }
}

namespace cppjs
{
    // what cpp.eval(expr) compiles: the value of the expression for JavaScript
    template <class F>
    void eval(F&& f)
    {
        set_result(js::detail::call(f).release_ownership());
    }
}
