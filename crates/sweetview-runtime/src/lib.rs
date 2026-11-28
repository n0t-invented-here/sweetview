//! Everything that lives on Sweetview's UI thread, with no JavaScript in sight.
//!
//! The binding crate is the only caller. It hands this crate plain closures
//! and gets plain values back.
#![forbid(unsafe_code)]

pub mod activation;
#[cfg(feature = "webview")]
pub mod bridge;
pub mod clipboard;
#[cfg(feature = "webview")]
pub mod engine;
mod error;
pub mod input;
pub mod lifetime;
pub mod notify;
pub mod app;
pub mod dialogs;
pub mod icon;
pub mod menu;
pub mod runtime;
pub mod shell;
pub mod screen;
pub mod threads;
pub mod window;
pub mod tray;

#[cfg(all(test, windows))]
mod loop_tests;
#[cfg(all(test, windows))]
mod window_os_tests;
#[cfg(all(test, windows))]
mod menu_tray_os_tests;
#[cfg(all(test, windows))]
mod reentry_tests;
#[cfg(all(test, windows, feature = "webview"))]
mod person_tests;
#[cfg(all(test, windows, feature = "webview"))]
mod reclaim_tests;

pub use error::{Error, Result};
/// Which binding owns this process, and this binding's own file (D50).
pub use sweetview_platform_loop::process_owner::{binding_file, claim as claim_process};

/// Webviews made through the public API, read back from the OS and the screen, with real keys.
#[cfg(all(test, windows, feature = "webview"))]
#[path = "engine_os_tests.rs"]
mod engine_os_tests;
pub use sweetview_window_logic::{Point, Rect, ResizeEdge};
pub use runtime::{wake, Runtime, TimeoutId};
