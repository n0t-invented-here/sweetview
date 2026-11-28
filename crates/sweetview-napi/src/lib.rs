//! The binding: where JavaScript values and functions are converted and handed to the runtime.
//!
//! Every function JavaScript can call is an ordinary safe function here. The
//! export table that makes them visible to JavaScript is the crate
//! `sweetview-platform-node`, because the `#[napi]` attribute expands to
//! `unsafe extern "C"` code and this crate forbids `unsafe`.
#![forbid(unsafe_code)]

mod callback;
pub mod diagnostics;
#[cfg(feature = "webview")]
pub mod engine;

/// The file of the binding that owns this process: this binding's own for the first claim, else the
/// file the first claim recorded (D50).
pub fn claim_process() -> napi::Result<String> {
  sweetview_runtime::claim_process().map_err(napi::Error::from_reason)
}

/// This binding's own file, as the OS names the loaded module (D50).
pub fn binding_file() -> napi::Result<String> {
  sweetview_runtime::binding_file().map_err(napi::Error::from_reason)
}
mod errors;
pub mod event_loop;
pub mod input;
pub mod notify;
pub mod objects;
pub mod shell;
pub mod tab_frame;
pub mod screen;
pub mod window;

pub use sweetview_runtime::screen::ScreenInfo;
pub use sweetview_runtime::window::{Appearance, Chrome, WindowInit};
pub use sweetview_runtime::{Point, Rect};
pub mod menus;

/// Runs when the binding is loaded, once per JavaScript thread that loads it. The UI thread is
/// Bun's main thread, whichever thread loads the binding first: a `Worker` that loads it before
/// the main thread claims nothing, and its UI-thread calls are refused.
pub fn on_load(main_thread: bool) {
  if main_thread {
    sweetview_runtime::threads::claim_ui_thread();
  }
}

/// Whether `env` is Bun's main JavaScript thread (`Bun.isMainThread`); true where Bun does not say.
pub fn is_main_js_thread(env: &napi::Env) -> bool {
  use napi::bindgen_prelude::JsObjectValue;
  let said = || -> napi::Result<Option<bool>> {
    let global = env.get_global()?;
    let Some(bun) = global.get_named_property::<Option<napi::bindgen_prelude::Object>>("Bun")? else { return Ok(None) };
    bun.get_named_property::<Option<bool>>("isMainThread")
  };
  said().ok().flatten().unwrap_or(true)
}

/// Also when the binding is loaded, with that thread's environment: makes the guard every callback
/// is held through (`callback.rs`), so what it captures of the global object (`Reflect.apply`,
/// `Object.create`, `String`) is what the environment had when the binding loaded, not what an
/// application left there by the time it makes its first callback.
pub fn prepare_environment(env: napi::Env) -> napi::Result<()> {
  callback::prepare_guard(&env)
}

/// True on the thread that loaded the binding first.
pub fn is_ui_thread() -> bool {
  sweetview_runtime::threads::is_ui_thread()
}

/// The end of the application: releases everything the binding made on the UI thread that
/// is still alive (hooks, webviews, trays, notifiers, single-instance locks, menus, windows,
/// then timers and callbacks), in that order. Does nothing on another thread. The callback error
/// sink is not released here: an `onCallbackError` listener still hears of what happens after,
/// and the environment's cleanup hook releases the sink when the environment ends.
pub fn release_all() {
  sweetview_runtime::lifetime::release_all();
}
