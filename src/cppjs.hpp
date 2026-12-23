// cppjs.hpp: JavaScript from interpreted C++ (included by the runtime).
//
//   auto canvas = js::global("document").call("getElementById", "canvas");
//   auto ctx = canvas.call("getContext", "2d");
//   ctx.set("fillStyle", "tomato");
//   ctx.call("fillRect", 10, 10, 100, 50);
//   double width = canvas["width"].as<double>();
//   canvas.call("addEventListener", "click", js::callback([](js::val event) { ... }));
//
// js::val is a JavaScript value: a thin layer over emscripten::val (raw())
// that also takes string literals and returns js::val by default.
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
    void load(const char* library);
}

namespace js
{
    class val;

    namespace detail
    {
        // an argument for emscripten::val: js::val -> emscripten::val,
        // string literal -> std::string, the rest as it is
        template <class T>
        decltype(auto) arg(T&& value);
    }

    class val
    {
    public:
        val() = default;  // undefined
        val(emscripten::val value) : m_value(std::move(value)) {}
        template <class T>
            requires(!std::is_same_v<std::decay_t<T>, val> && !std::is_same_v<std::decay_t<T>, emscripten::val>)
        explicit val(T&& value) : m_value(detail::arg(std::forward<T>(value))) {}

        static val global() { return emscripten::val::global(); }
        static val global(const char* name) { return emscripten::val::global(name); }
        static val object() { return emscripten::val::object(); }
        static val array() { return emscripten::val::array(); }
        static val null() { return emscripten::val::null(); }
        static val undefined() { return emscripten::val::undefined(); }

        const emscripten::val& raw() const { return m_value; }

        // property: v["name"], v[3]
        template <class K>
        val operator[](K&& key) const { return m_value[detail::arg(std::forward<K>(key))]; }

        // (const: it changes the JavaScript object, not this handle)
        template <class K, class V>
        void set(K&& key, V&& value) const
        {
            const_cast<emscripten::val&>(m_value).set(detail::arg(std::forward<K>(key)), detail::arg(std::forward<V>(value)));
        }

        // method: v.call("name", args...) gives a js::val, v.call<double>(...) a double
        template <class R = val, class... A>
        R call(const char* name, A&&... args) const
        {
            if constexpr (std::is_same_v<R, val>)
                return val(m_value.call<emscripten::val>(name, detail::arg(std::forward<A>(args))...));
            else
                return m_value.call<R>(name, detail::arg(std::forward<A>(args))...);
        }

        // function: v(args...)
        template <class... A>
        val operator()(A&&... args) const { return m_value(detail::arg(std::forward<A>(args))...); }

        // constructor: js::global("Date").new_()
        template <class... A>
        val new_(A&&... args) const { return m_value.new_(detail::arg(std::forward<A>(args))...); }

        // conversion: v.as<double>(), v.as<std::string>(), v.as<bool>()
        template <class T>
        T as() const { return m_value.as<T>(); }

        bool is_undefined() const { return m_value.isUndefined(); }
        bool is_null() const { return m_value.isNull(); }

    private:
        emscripten::val m_value;
    };

    // globalThis, or a property of it: js::global("document")
    inline val global() { return val::global(); }
    inline val global(const char* name) { return val::global(name); }

    namespace detail
    {
        template <class T>
        decltype(auto) arg(T&& value)
        {
            using D = std::decay_t<T>;
            if constexpr (std::is_same_v<D, val>)
                return (value.raw());
            else if constexpr (std::is_convertible_v<D, const char*>)
                return std::string(value);
            else
                return std::forward<T>(value);
        }

        template <class F>
        struct signature : signature<decltype(&F::operator())> {};
        template <class R, class... A>
        struct signature<R (*)(A...)>
        {
            using args = std::tuple<std::decay_t<A>...>;
        };
        template <class R, class... A>
        struct signature<R (*)(A...) noexcept> : signature<R (*)(A...)> {};
        template <class C, class R, class... A>
        struct signature<R (C::*)(A...)> : signature<R (*)(A...)> {};
        template <class C, class R, class... A>
        struct signature<R (C::*)(A...) const> : signature<R (*)(A...)> {};

        template <class T>
        T from_js(emscripten::val value)
        {
            if constexpr (std::is_same_v<T, val> || std::is_same_v<T, emscripten::val>)
                return value;
            else
                return value.as<T>();
        }

        template <class T>
        emscripten::val to_js(T&& value)
        {
            return emscripten::val(arg(std::forward<T>(value)));
        }

        // the result of f() as a JavaScript value (undefined for void)
        template <class F>
        emscripten::val call(F& f)
        {
            if constexpr (std::is_void_v<decltype(f())>)
            {
                f();
                return emscripten::val::undefined();
            }
            else
            {
                return to_js(f());
            }
        }

        template <class F, class... A, std::size_t... I>
        emscripten::val apply(F& f, const emscripten::val& args, std::tuple<A...>*, std::index_sequence<I...>)
        {
            auto bound = [&] { return f(from_js<A>(args[I])...); };
            return call(bound);
        }
    }

    // A JavaScript function that calls f (a lambda, a function, any object
    // with one operator()). The parameters of f say how the JavaScript
    // arguments are converted (js::val: as they are; numbers, bool,
    // std::string), its result goes back the same way. f is kept forever.
    template <class F>
    val callback(F&& f)
    {
        using Fn = std::decay_t<F>;
        using Args = typename detail::signature<Fn>::args;
        cppjs::callback_fn trampoline = [](void* ctx, emscripten::EM_VAL handle) -> emscripten::EM_VAL
        {
            emscripten::val args = emscripten::val::take_ownership(handle);
            return detail::apply(
                       *static_cast<Fn*>(ctx),
                       args,
                       static_cast<Args*>(nullptr),
                       std::make_index_sequence<std::tuple_size_v<Args>>()
            )
                .release_ownership();
        };
        return emscripten::val::take_ownership(cppjs::make_function(trampoline, new Fn(std::forward<F>(f))));
    }

    // Waits for a promise and returns its value; a rejected promise is
    // thrown as std::runtime_error. Only in code started with execAsync.
    // (static: a call of an inline function or a template goes through
    // JavaScript in the exec that uses it first, and JavaScript on the stack
    // cannot be suspended. The same holds for your own templates.)
    static inline val await(const val& promise)
    {
        return emscripten::val::take_ownership(cppjs::await(promise.raw().as_handle()));
    }

    // Loads a shared library for all code that follows: js::load("libz.so")
    // (a name is looked for in /lib, where conda packages have theirs).
    // In code started with execAsync it is loaded asynchronously and may be
    // of any size; elsewhere with dlopen (a browser's main thread only loads
    // small libraries that way). Throws std::runtime_error if it fails.
    // (static: as for await)
    static inline void load(const char* library)
    {
        cppjs::load(library);
    }

    // Installs conda packages with what they need (cpp.install of the
    // JavaScript API): js::install("xtensor nlohmann_json"). Waits as
    // js::await does, so only in code started with execAsync. The headers
    // can be included from the next exec on (this one is compiled already);
    // the shared libraries are loaded. Returns how many packages it installed.
    // (static: as for await)
    static inline int install(const char* specs)
    {
        emscripten::val promise = emscripten::val::module_property("cppjsInstall")(std::string(specs));
        return emscripten::val::take_ownership(cppjs::await(promise.as_handle())).as<int>();
    }

    // A promise that resolves after some milliseconds: js::await(js::sleep(16))
    inline val sleep(double milliseconds)
    {
        return emscripten::val::take_ownership(cppjs::sleep(milliseconds));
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
