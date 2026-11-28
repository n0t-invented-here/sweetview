//! A closed window is destroyed and what it held is given back (the owner's rule). For each way an
//! application closes a window with a page in it, as `createApp` and `WebView.attach` make one (a
//! Sweetview window filled by a webview made through `Engine::create`), 20 rounds of open, load,
//! close; after each round this process's top-level windows are those it had before, visible or
//! hidden, by number and by class; and over the rounds USER and GDI objects come back, and kernel
//! handles grow by no more than the same rounds of a bare webview grow (WebView2 keeps about one
//! per webview ever made in a process, D48).
//!
//! The baseline is taken after one round of a bare webview in a plain window: it pays what Windows
//! and WebView2 make once in a thread or process (the thread's IME windows, the environment), and
//! nothing of Sweetview's engine. A window Sweetview keeps for the thread's life must therefore
//! exist before it, made once, not with a window.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use sweetview_platform_loop::testing::settled_counts;
use sweetview_platform_webview::{test_support as webview_os, Layout, Webview};
use sweetview_platform_window::test_support as os;
use sweetview_platform_window::BorrowedWindow;

use crate::engine::{release_all, Bounds, Engine, Host};
use crate::runtime::testing::on_ui_thread;
use crate::runtime::Runtime;
use crate::window::{Window, WindowInit};
use crate::Rect;

const ROUNDS: usize = 20;
const WM_CLOSE: u32 = 0x0010;
const PAGE: &str = "<!doctype html><body>a page<script>report('ready')</script></body>";

/// The ways an application closes a window with a page in it.
#[derive(Debug, Clone, Copy)]
enum Close {
  /// The window is asked to close (its close button, Alt+F4) and has no listener: it is destroyed,
  /// and then its webview, as the facade's dispose hook does.
  RequestWithNoListener,
  /// `window.dispose()` with its webview alive, then the webview.
  DisposeTheWindow,
  /// The webview destroyed, then the window.
  WebviewThenWindow,
  /// A tabbed window's last tab closed: the tab's webview, a child of the frame, destroyed, then
  /// the frame.
  LastTab,
}

fn pump_until(runtime: &Runtime, timeout: Duration, mut done: impl FnMut() -> bool) -> bool {
  let deadline = Instant::now() + timeout;
  loop {
    runtime.pump();
    if done() {
      return true;
    }
    if Instant::now() >= deadline {
      return false;
    }
    std::thread::sleep(Duration::from_millis(10));
  }
}

fn settle(runtime: &Runtime, duration: Duration) {
  pump_until(runtime, duration, || false);
}

/// At the end of each test, on success or while a failed assertion unwinds: what the end of an
/// application does, a pump so every webview has gone, then the thread's WebView2 environment.
struct Finish<'a>(&'a Runtime);

impl Drop for Finish<'_> {
  fn drop(&mut self) {
    release_all();
    settle(self.0, Duration::from_millis(300));
    webview_os::release_environment();
  }
}

/// This process's top-level windows, visible or hidden, by class: how many of each.
fn top_level_windows() -> BTreeMap<String, usize> {
  let mut classes = BTreeMap::new();
  for window in os::own_top_level_windows() {
    *classes.entry(os::class_name(window)).or_insert(0) += 1;
  }
  classes
}

/// What differs between two sets of top-level windows, for a failure's message.
fn difference(before: &BTreeMap<String, usize>, after: &BTreeMap<String, usize>) -> Vec<String> {
  let mut classes: Vec<&String> = before.keys().chain(after.keys()).collect();
  classes.sort();
  classes.dedup();
  classes
    .into_iter()
    .filter_map(|class| {
      let (was, is) = (before.get(class).copied().unwrap_or(0), after.get(class).copied().unwrap_or(0));
      (was != is).then(|| format!("{class:?}: {was} -> {is}"))
    })
    .collect()
}

fn window(title: &str, tab_strip_height: Option<u32>) -> Window {
  let window = Window::create(WindowInit {
    title: title.into(),
    frame: true,
    resizable: true,
    bounds: Some(Rect::new(120, 120, 480, 360)),
    no_activate: true,
    tab_strip_height,
    ..Default::default()
  })
  .expect("a window");
  window.show().expect("shown");
  window
}

/// Loads the page in `engine` and waits until it has run.
fn load(runtime: &Runtime, engine: &Engine) {
  let ready = std::rc::Rc::new(std::cell::Cell::new(false));
  let seen = ready.clone();
  let _ = engine.bind("report", std::rc::Rc::new(move |_seq, _args| seen.set(true)));
  engine.set_html(PAGE);
  assert!(pump_until(runtime, Duration::from_secs(20), || ready.get()), "the page loaded");
}

/// One window with a page, opened and closed the way `close` says.
fn round(runtime: &Runtime, close: Close) {
  match close {
    Close::LastTab => {
      let frame = window("reclaim: tabbed", Some(40));
      let tab = Engine::create(false, Host::Child(frame.handle(), Bounds { x: 0, y: 40, width: 480, height: 320 }), None).expect("a tab's webview");
      load(runtime, &tab);
      tab.destroy();
      frame.dispose();
    }
    _ => {
      let window = window("reclaim: a page", None);
      let handle = window.handle();
      let engine = Engine::create(false, Host::Fill(handle), None).expect("a webview filling the window");
      load(runtime, &engine);
      match close {
        Close::RequestWithNoListener => {
          assert!(os::post(handle, WM_CLOSE, 0, 0), "the close request was posted");
          assert!(pump_until(runtime, Duration::from_secs(5), || BorrowedWindow::with_handle_value(handle, |_| ()).is_none()), "a close request with no listener destroys the window");
          engine.destroy();
        }
        Close::DisposeTheWindow => {
          window.dispose();
          engine.destroy();
        }
        Close::WebviewThenWindow => {
          engine.destroy();
          window.dispose();
        }
        Close::LastTab => unreachable!(),
      }
    }
  }
  settle(runtime, Duration::from_millis(300));
}

/// The same window with a bare webview (this crate's engine left out): the baseline of WebView2's
/// own growth.
fn bare_round(runtime: &Runtime) {
  let window = window("reclaim: a bare webview", None);
  let webview = BorrowedWindow::with_handle_value(window.handle(), |parent| Webview::create(parent, Layout::Fill, false, None)).expect("a window").expect("a bare webview");
  let _navigated = webview.navigate_to_string(PAGE);
  settle(runtime, Duration::from_millis(600));
  drop(webview);
  window.dispose();
  settle(runtime, Duration::from_millis(300));
}

fn kernel_growth_of(mut rounds: impl FnMut()) -> (i64, i64, i64) {
  let before = settled_counts();
  for _ in 0..ROUNDS {
    rounds();
  }
  let after = settled_counts();
  (
    i64::from(after.user_objects) - i64::from(before.user_objects),
    i64::from(after.gdi_objects) - i64::from(before.gdi_objects),
    i64::from(after.kernel_handles) - i64::from(before.kernel_handles),
  )
}

fn closed_windows_are_reclaimed(close: Close) {
  on_ui_thread(|runtime| {
    let _finish = Finish(&runtime);
    let start = top_level_windows();
    bare_round(&runtime);
    let baseline = top_level_windows();
    eprintln!("-- {close:?}: at the start {start:?}; after one bare webview (the baseline) {baseline:?}");
    let bare = kernel_growth_of(|| bare_round(&runtime));
    let mut first = true;
    let (windows_at_start, bytes_at_start, counts_at_start) = (os::own_top_level_windows().len(), os::private_bytes(), settled_counts());
    let growth = kernel_growth_of(|| {
      round(&runtime, close);
      let now = top_level_windows();
      if first || now != baseline {
        eprintln!("-- {close:?}: after a round {now:?}");
      }
      first = false;
      assert!(now == baseline, "{close:?}: this process's top-level windows are back at the baseline after each round: {:?}", difference(&baseline, &now));
    });
    eprintln!("-- {close:?}: over {ROUNDS} rounds (USER, GDI, kernel) {growth:?}; a bare webview {bare:?}");
    let counts_at_end = settled_counts();
    eprintln!(
      "== {close:?}: windows {} -> {}, USER {} -> {}, GDI {} -> {}, kernel {} -> {} (bare webview +{}), private bytes {} -> {}",
      windows_at_start,
      os::own_top_level_windows().len(),
      counts_at_start.user_objects,
      counts_at_end.user_objects,
      counts_at_start.gdi_objects,
      counts_at_end.gdi_objects,
      counts_at_start.kernel_handles,
      counts_at_end.kernel_handles,
      bare.2,
      bytes_at_start,
      os::private_bytes()
    );
    assert!(growth.0 <= 0 && growth.1 <= 0, "{close:?}: every USER and GDI object comes back: {growth:?}");
    assert!(growth.2 <= bare.2.max(0), "{close:?}: kernel handles grow no more than a bare webview's: {growth:?} against {bare:?}");
  });
}

#[test]
fn a_window_closed_by_a_request_with_no_listener_is_reclaimed() {
  closed_windows_are_reclaimed(Close::RequestWithNoListener);
}

#[test]
fn a_disposed_window_is_reclaimed() {
  closed_windows_are_reclaimed(Close::DisposeTheWindow);
}

#[test]
fn a_window_whose_webview_was_destroyed_first_is_reclaimed() {
  closed_windows_are_reclaimed(Close::WebviewThenWindow);
}

#[test]
fn a_tabbed_window_whose_last_tab_closed_is_reclaimed() {
  closed_windows_are_reclaimed(Close::LastTab);
}
