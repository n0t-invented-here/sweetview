//! What a person does to Sweetview's windows, done with real input on the shared desktop
//! (`SendInput`, never a posted message), and read back from the OS: the rows of
//! `rust-rewrite/PORT-STATUS.md` that a simulated message could not prove. Each test judges the
//! desktop itself within a few seconds (the foreground it needs, no button held, its window not
//! covered) and refuses to judge (`not run: ...`) when the desktop is not its own.

use std::cell::Cell;
use std::rc::Rc;
use std::time::{Duration, Instant};

use sweetview_platform_window::test_support as os;
use sweetview_platform_window::BorrowedWindow;

use crate::engine::{Engine, Host};
use crate::runtime::testing::on_ui_thread;
use crate::runtime::Runtime;
use crate::window::{Window, WindowInit};
use crate::Rect;

const WM_NCHITTEST: u32 = 0x0084;
const HTCLOSE: isize = 20;
const VK_MENU: u16 = 0x12;
const VK_F4: u16 = 0x73;

fn init(title: &str) -> WindowInit {
  WindowInit { title: title.into(), frame: true, resizable: true, ..Default::default() }
}

fn alive(handle: isize) -> bool {
  BorrowedWindow::with_handle_value(handle, |_| ()).is_some()
}

/// Pumps for `ms`, or until `done`.
fn pump_until(runtime: &Runtime, ms: u64, done: impl Fn() -> bool) -> bool {
  let deadline = Instant::now() + Duration::from_millis(ms);
  while !done() && Instant::now() < deadline {
    runtime.pump();
    std::thread::sleep(Duration::from_millis(5));
  }
  done()
}

/// Puts the cursor back, and lets go of every key and button the test pressed, when dropped.
struct InputBack {
  cursor: (i32, i32),
}

impl InputBack {
  fn here() -> Self {
    Self { cursor: os::cursor() }
  }
}

impl Drop for InputBack {
  fn drop(&mut self) {
    for key in [VK_F4, VK_MENU] {
      if os::key_is_down(key) {
        os::send_key(key, true);
      }
    }
    if os::buttons_down() {
      os::send_left_button(false);
    }
    os::set_cursor(self.cursor.0, self.cursor.1);
  }
}

/// A point of the window's close button (the X), as the window itself answers `WM_NCHITTEST`:
/// the middle of the points of its caption row that hit `HTCLOSE`.
fn close_button(handle: isize, bounds: Rect) -> Option<(i32, i32)> {
  let mut hits = Vec::new();
  for y in bounds.y + 1..bounds.y + 60 {
    for x in (bounds.x + bounds.width - 120..bounds.x + bounds.width).step_by(2) {
      let lparam = (((y as u32) & 0xffff) << 16 | ((x as u32) & 0xffff)) as isize;
      if os::send(handle, WM_NCHITTEST, 0, lparam) == HTCLOSE {
        hits.push((x, y));
      }
    }
  }
  let (sx, sy) = hits.iter().fold((0i64, 0i64), |(a, b), (x, y)| (a + *x as i64, b + *y as i64));
  (!hits.is_empty()).then(|| ((sx / hits.len() as i64) as i32, (sy / hits.len() as i64) as i32))
}

/// Section 3 row "A person closing a window (the X, Alt+F4)": a real click on the title bar's
/// close button and a real Alt+F4 close a framed window with no `onClose` listener, and with one
/// they reach the listener once and the window stays.
#[test]
fn a_person_closes_a_framed_window_with_its_close_button_and_with_alt_f4() {
  on_ui_thread(|runtime| {
    let _back = InputBack::here();
    for (by_key, listening) in [(false, false), (false, true), (true, false), (true, true)] {
      let how = if by_key { "Alt+F4" } else { "the close button" };
      let bounds = Rect::new(320, 260, 420, 300);
      let window = Window::create(WindowInit { topmost: true, bounds: Some(bounds), ..init("rt person close") }).expect("window");
      let handle = window.handle();
      let heard = Rc::new(Cell::new(0u32));
      if listening {
        let count = heard.clone();
        window.on_close_request(Some(Rc::new(move || count.set(count.get() + 1)))).expect("listener");
      }
      window.show().expect("show");
      pump_until(runtime.as_ref(), 300, || false);
      if by_key {
        // The foreground, asked for again for up to three seconds (another session may hold it).
        if !pump_until(runtime.as_ref(), 3000, || os::take_foreground(handle)) {
          panic!("not run: {how}: the test's window could not take the foreground (it is with {:#x})", os::foreground());
        }
        os::send_key(VK_MENU, false);
        os::send_key(VK_F4, false);
        os::send_key(VK_F4, true);
        os::send_key(VK_MENU, true);
      } else {
        let outer = window.bounds();
        let Some((x, y)) = close_button(handle, outer) else { panic!("the window answers HTCLOSE nowhere on its caption: {outer:?}") };
        if !pump_until(runtime.as_ref(), 3000, || !os::buttons_down() && os::window_at(x, y) == handle) {
          panic!("not run: {how}: a button is held, or another window ({:#x}) is over the test's at {x},{y}", os::window_at(x, y));
        }
        os::set_cursor(x, y);
        pump_until(runtime.as_ref(), 50, || false);
        // Down and up as one click, as a person's is: the press on the close button starts the
        // window's own tracking loop, which waits for the release.
        os::send_left_button(true);
        os::send_left_button(false);
      }
      pump_until(runtime.as_ref(), 2000, || !alive(handle) || heard.get() > 0);
      if listening {
        pump_until(runtime.as_ref(), 200, || false);
        assert_eq!((heard.get(), alive(handle)), (1, true), "{how}, with a listener: told once, the window stays");
      } else {
        assert!(!alive(handle), "{how}, no listener: the window is closed");
      }
      window.dispose();
    }
  });
}

/// Section 3 row "Per-pixel transparency of a `transparent` window": the screen through a
/// frameless `transparent` window whose webview has a transparent background, as `WebView.attach`
/// gives one (alpha 0), over a window of a known colour: the page's opaque square shows its own
/// colour at its four corners and its centre, and the window behind shows through just outside
/// each of its sides and far from it.
#[test]
fn a_transparent_window_shows_its_pages_opaque_shape_and_the_window_behind_everywhere_else() {
  on_ui_thread(|runtime| {
    let at = Rect::new(400, 300, 360, 260);
    let behind = Window::create(WindowInit {
      frame: false,
      topmost: true,
      no_activate: true,
      background_color: Some("#20a040".into()),
      bounds: Some(Rect::new(at.x - 40, at.y - 40, at.width + 80, at.height + 80)),
      ..init("rt person behind")
    })
    .expect("behind");
    behind.show().expect("show");
    let glass = Window::create(WindowInit { frame: false, transparent: true, topmost: true, no_activate: true, bounds: Some(at), ..init("rt person transparent") }).expect("glass");
    let engine = Engine::create(false, Host::Fill(glass.handle()), None).expect("webview");
    engine.set_background_color(0, 0, 0, 0);
    let page = "<style>html,body{background:transparent;margin:0}#box{position:absolute;left:0;top:0;width:120px;height:120px;background:#ff00ff}</style><div id=box></div>";
    engine.navigate(&format!("data:text/html,{}", page.replace('#', "%23")));
    glass.show().expect("show");
    // The square is 120 CSS pixels at the window's top-left corner: in physical pixels, `side`.
    let side = (120.0 * glass.scale()).round() as i32;
    let (x0, y0, x1, y1) = (at.x, at.y, at.x + side - 1, at.y + side - 1);
    // Inside the square: its four corners (two pixels in) and its centre.
    let inside = [(x0 + 2, y0 + 2), (x1 - 2, y0 + 2), (x0 + 2, y1 - 2), (x1 - 2, y1 - 2), ((x0 + x1) / 2, (y0 + y1) / 2)];
    // Just outside each side of it (its left and top sides are the window's edges, so the window
    // behind shows there too), and far from it inside the transparent window.
    let mid = ((x0 + x1) / 2, (y0 + y1) / 2);
    let outside = [(x0 - 4, mid.1), (mid.0, y0 - 4), (x1 + 4, mid.1), (mid.0, y1 + 4), (at.x + at.width - 20, at.y + at.height - 20)];
    let pixel = |(x, y): (i32, i32)| os::screen_pixel(x, y);
    pump_until(runtime.as_ref(), 8000, || inside.iter().all(|&p| pixel(p) == Some(0xff_00_ff)));
    for point in inside.iter().chain(outside.iter()) {
      let over = os::window_at(point.0, point.1);
      if over != glass.handle() && over != behind.handle() {
        panic!("not run: another window ({over:#x}) is over the test's at {point:?}");
      }
    }
    pump_until(runtime.as_ref(), 3000, || outside.iter().all(|&p| pixel(p) == Some(0x20_a0_40)));
    let read = |points: &[(i32, i32)]| points.iter().map(|&p| pixel(p)).collect::<Vec<_>>();
    assert_eq!(read(&inside), vec![Some(0xff_00_ff); inside.len()], "the page's square at its corners and centre {inside:?}");
    assert_eq!(read(&outside), vec![Some(0x20_a0_40); outside.len()], "the window behind just outside each side of the square, and far from it {outside:?}");
    engine.destroy();
    glass.dispose();
    behind.dispose();
    // As the end of an application: every webview released, a pump so each has gone, then the
    // thread's WebView2 environment (as `engine_tests`' `Finish`).
    crate::engine::release_all();
    pump_until(runtime.as_ref(), 300, || false);
    sweetview_platform_webview::test_support::release_environment();
  });
}

/// Section 3 row "No click-through flip while a mouse button is down": the real left button
/// pressed over a hit region's solid part and held while the cursor crosses its edge: the window
/// stays solid while the button is down, and lets clicks through once it is let go, as the poll's
/// rule says.
#[test]
fn a_held_button_freezes_click_through_across_a_hit_regions_edge_until_it_is_let_go() {
  on_ui_thread(|runtime| {
    let _back = InputBack::here();
    let bounds = Rect::new(360, 300, 300, 200);
    let window = Window::create(WindowInit { frame: false, topmost: true, no_activate: true, bounds: Some(bounds), ..init("rt person held button") }).expect("window");
    let handle = window.handle();
    let passing = || BorrowedWindow::with_handle_value(handle, |w| sweetview_platform_window::ex_style(w)).unwrap_or(0) & 0x20 != 0; // WS_EX_TRANSPARENT
    window.show().expect("show");
    // The left half takes clicks, packed as `packRegions` packs it: count, bounds, then the points.
    window.set_hit_regions(Some(vec![4, 0, 0, 150, 200, 0, 0, 150, 0, 150, 200, 0, 200]), None).expect("regions");
    let (inside, outside) = ((bounds.x + 60, bounds.y + 100), (bounds.x + 240, bounds.y + 100));
    os::set_cursor(inside.0, inside.1);
    if !pump_until(runtime.as_ref(), 3000, || !os::buttons_down() && os::window_at(inside.0, inside.1) == handle && !passing()) {
      panic!("not run: a button is held, or another window ({:#x}) is over the test's at {inside:?}", os::window_at(inside.0, inside.1));
    }
    os::send_left_button(true);
    pump_until(runtime.as_ref(), 100, || false);
    assert!(os::buttons_down() && !passing(), "pressed over the solid part");
    // A sample counts only when the real cursor is where the test put it and the real left button
    // is down, read together with the window's state: another session moving the pointer back, or
    // letting go of the button, makes the crossing not a valid one.
    let held_at = |x: i32, y: i32| {
      let (cursor, down, solid) = (os::cursor(), os::key_is_down(0x01), !passing()); // VK_LBUTTON
      if cursor != (x, y) || !down {
        panic!("not run: the crossing was not a valid one at {x},{y}: the cursor read {cursor:?}, the left button {}", if down { "down" } else { "up" });
      }
      solid
    };
    // Across the edge, the button still down: no flip.
    for x in (inside.0..=outside.0).step_by(20) {
      os::set_cursor(x, inside.1);
      pump_until(runtime.as_ref(), 30, || false);
      assert!(held_at(x, inside.1), "the button is down at x {x}: the window stays solid");
    }
    pump_until(runtime.as_ref(), 200, || false);
    assert!(held_at(outside.0, outside.1), "held outside the region: still solid");
    // Let go: the next poll lets clicks through where there is no region.
    os::send_left_button(false);
    assert!(pump_until(runtime.as_ref(), 1000, passing), "let go outside the region: clicks fall through");
    window.dispose();
  });
}

/// Section 3 row "Snap and shadow of the tabbed frame": a tabbed window's frame, given the
/// foreground, maximised by a real Win+Up and restored by Win+Down, then snapped by a real Win+Left
/// to the left half of its screen's work area (its visible frame, as the compositor draws it, fills
/// that half); and its visible frame sits inside its window rectangle, the invisible borders that
/// carry the frame's shadow around it.
#[test]
fn a_tab_frame_maximises_restores_and_snaps_with_win_and_the_arrows_and_has_its_shadow_borders() {
  const VK_LWIN: u16 = 0x5B;
  const VK_LEFT: u16 = 0x25;
  const VK_UP: u16 = 0x26;
  const VK_DOWN: u16 = 0x28;
  const VK_ESCAPE: u16 = 0x1B;
  on_ui_thread(|runtime| {
    let _back = InputBack::here();
    let area = crate::screen::primary().expect("primary").work_area;
    let start = Rect::new(area.x + 200, area.y + 120, 700, 480);
    if os::window_shadows_drawn() != Some(true) {
      panic!("not run: the system draws no window shadows (\"Show shadows under windows\" is off or unreadable)");
    }
    // A white window behind the frame, larger than it: what the shadow darkens.
    let behind = Window::create(WindowInit {
      frame: false,
      topmost: true,
      no_activate: true,
      background_color: Some("#ffffff".into()),
      bounds: Some(Rect::new(start.x - 60, start.y - 60, start.width + 120, start.height + 120)),
      ..init("rt person snap behind")
    })
    .expect("behind");
    behind.show().expect("show");
    let window = Window::create(WindowInit { tab_strip_height: Some(40), topmost: true, bounds: Some(start), ..init("rt person snap") }).expect("tab frame");
    let handle = window.handle();
    window.show().expect("show");
    pump_until(runtime.as_ref(), 500, || false);
    let visible = || os::visible_frame(handle).expect("the visible frame");
    let (left, top, right, bottom) = visible();
    let outer = window.bounds();
    // The shadow: just below and just right of the visible frame, the white behind it reads darker.
    let below = ((left + right) / 2, bottom + 3);
    let beside = (right + 3, (top + bottom) / 2);
    let mut shade = Vec::new();
    for (name, (x, y)) in [("below", below), ("beside", beside)] {
      let over = os::window_at(x, y);
      if over != handle && over != behind.handle() {
        panic!("not run: another window ({over:#x}) is over the test's {name} the frame at {x},{y}");
      }
      let Some(rgb) = os::screen_pixel(x, y) else { panic!("not run: no screen shows {x},{y}") };
      shade.push((name, rgb));
    }
    let sum = |rgb: u32| (rgb >> 16) + ((rgb >> 8) & 0xff) + (rgb & 0xff);
    assert!(shade.iter().all(|&(_, rgb)| sum(rgb) < 3 * 0xff), "the white behind reads darker just outside the visible frame (the shadow): {shade:x?}");
    behind.dispose();
    // Win plus an arrow, with the frame holding the foreground for each.
    let win_and = |arrow: u16| {
      if !pump_until(runtime.as_ref(), 3000, || os::take_foreground(handle)) {
        panic!("not run: the tab frame could not take the foreground (it is with {:#x})", os::foreground());
      }
      os::send_key(VK_LWIN, false);
      os::send_key(arrow, false);
      os::send_key(arrow, true);
      os::send_key(VK_LWIN, true);
      pump_until(runtime.as_ref(), 800, || false);
    };
    // From its own bounds: Win+Up maximises and Win+Down restores; then Win+Left snaps it to the left
    // half. (Windows 11 moves a window snapped to a half to a quarter on Win+Up or Win+Down, so the
    // snap comes last.)
    win_and(VK_UP);
    assert!(pump_until(runtime.as_ref(), 2000, || window.is_maximized()), "Win+Up maximises it");
    win_and(VK_DOWN);
    assert!(pump_until(runtime.as_ref(), 2000, || !window.is_maximized() && window.bounds() == outer), "Win+Down restores it: {:?}", window.bounds());
    win_and(VK_LEFT);
    // Snap assist may offer the other windows for the other half: let it go.
    os::send_key(VK_ESCAPE, false);
    os::send_key(VK_ESCAPE, true);
    let half = area.width / 2;
    let snapped = pump_until(runtime.as_ref(), 2000, || {
      let (l, t, r, b) = visible();
      (l - area.x).abs() <= 2 && (t - area.y).abs() <= 2 && (r - (area.x + half)).abs() <= 2 && (b - (area.y + area.height)).abs() <= 2
    });
    assert!(snapped, "Win+Left: the visible frame {:?} fills the left half of the work area {area:?}", visible());
    window.dispose();
  });
}
