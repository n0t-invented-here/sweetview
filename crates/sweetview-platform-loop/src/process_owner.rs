//! Which Sweetview binding owns this process (D50). Two bindings of the same crates exist, the
//! native package's and `@n1h/sweetview`'s; a process runs one Sweetview runtime, whichever thread
//! or package loads a binding. The first claim in a process records the file of the binding that
//! made it, as the OS names that module, in a process-wide named file mapping; every later claim,
//! by either binding, on any thread, reads that file there. The name holds the process id and its
//! creation time, so no other process, now or later with the same id, shares the record.

/// The file of the binding this code is linked into, as the OS names the loaded module: the path on
/// disk, or the file a `bun build --compile` executable extracted it to.
pub fn binding_file() -> Result<String, String> {
  imp::module_file()
}

/// The file of the binding that owns this process: this binding's own on the process's first claim,
/// else the file the first claim recorded. An error when ownership cannot be established.
pub fn claim() -> Result<String, String> {
  imp::claim()
}

/// Gives this binding's hold on the record back (the release at the end of the application); the
/// next claim opens it again.
pub fn release() {
  imp::release();
}

#[cfg(not(windows))]
mod imp {
  pub fn module_file() -> Result<String, String> {
    Ok(String::new())
  }

  pub fn claim() -> Result<String, String> {
    Ok(String::new())
  }

  pub fn release() {}
}

#[cfg(windows)]
mod imp {
  use std::sync::atomic::{AtomicU32, Ordering};
  use std::sync::{Mutex, PoisonError};
  use std::time::{Duration, Instant};

  use windows::core::{HSTRING, PCWSTR};
  use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, FILETIME, HANDLE, HMODULE, INVALID_HANDLE_VALUE};
  use windows::Win32::System::LibraryLoader::{GetModuleFileNameW, GetModuleHandleExW, GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS, GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT};
  use windows::Win32::System::Memory::{CreateFileMappingW, MapViewOfFile, UnmapViewOfFile, FILE_MAP_ALL_ACCESS, MEMORY_MAPPED_VIEW_ADDRESS, PAGE_READWRITE};
  use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};

  /// The record: a `u32` count of UTF-16 units, published last, then the units.
  const UNITS: usize = 2048;
  const BYTES: usize = 4 + UNITS * 2;

  /// This binding's hold on the record: the mapping and its view, released by `Drop`.
  struct Record {
    handle: HANDLE,
    view: MEMORY_MAPPED_VIEW_ADDRESS,
  }

  // SAFETY: the handle and the view name process-wide kernel objects, usable from any thread; this
  // binding reaches them only through the `Mutex` below.
  unsafe impl Send for Record {}

  impl Drop for Record {
    fn drop(&mut self) {
      // SAFETY: `view` was returned by `MapViewOfFile` for this record and is unmapped once, here.
      let _unmapped = unsafe { UnmapViewOfFile(self.view) };
      // SAFETY: `handle` was returned by `CreateFileMappingW` for this record and is closed once, here.
      let _closed = unsafe { CloseHandle(self.handle) };
    }
  }

  static RECORD: Mutex<Option<Record>> = Mutex::new(None);

  pub fn module_file() -> Result<String, String> {
    let mut module = HMODULE::default();
    let address = PCWSTR(module_file as *const () as *const u16);
    // SAFETY: `address` is an address inside this module's code, which the flag says it is; the
    // reference count is left as it is, so nothing is to be freed.
    unsafe { GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT, address, &mut module) }
      .map_err(|e| format!("sweetview: the binding could not find its own module: {e}"))?;
    let mut name = vec![0u16; 32_768];
    // SAFETY: `module` is this module's handle, alive while this code runs; `name` is a writable buffer of its length.
    let length = unsafe { GetModuleFileNameW(Some(module), &mut name) } as usize;
    if length == 0 || length >= name.len() {
      return Err("sweetview: the binding could not read its own file name".into());
    }
    String::from_utf16(&name[..length]).map_err(|_| "sweetview: the binding's file name is not UTF-16".into())
  }

  pub fn claim() -> Result<String, String> {
    let mut slot = RECORD.lock().unwrap_or_else(PoisonError::into_inner);
    if slot.is_none() {
      *slot = Some(open()?);
    }
    let view = slot.as_ref().map_or(std::ptr::null_mut(), |r| r.view.Value.cast::<u8>());
    read(view)
  }

  pub fn release() {
    RECORD.lock().unwrap_or_else(PoisonError::into_inner).take();
  }

  /// `Local\sweetview-binding-owner-<pid>-<creation time>`.
  fn record_name() -> Result<HSTRING, String> {
    let (mut created, mut exited, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
    // SAFETY: `GetCurrentProcess` takes nothing and returns a pseudo-handle that needs no closing.
    let process = unsafe { GetCurrentProcess() };
    // SAFETY: `process` is this process; the four out-pointers are locals that outlive the call.
    unsafe { GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user) }.map_err(|e| format!("sweetview: GetProcessTimes failed: {e}"))?;
    Ok(HSTRING::from(format!("Local\\sweetview-binding-owner-{}-{:08x}{:08x}", std::process::id(), created.dwHighDateTime, created.dwLowDateTime)))
  }

  /// Opens the process's record; the call that makes it writes this binding's file into it.
  fn open() -> Result<Record, String> {
    // Checked before a record exists, so no record is ever made with nothing to publish.
    let units: Vec<u16> = module_file()?.encode_utf16().collect();
    if units.is_empty() || units.len() > UNITS {
      return Err(format!("sweetview: the binding's file name ({} UTF-16 units) does not fit the owner record", units.len()));
    }
    let name = record_name()?;
    // SAFETY: a mapping of the paging file (no file handle), of `BYTES` bytes, named by a string that
    // outlives the call.
    let handle = unsafe { CreateFileMappingW(INVALID_HANDLE_VALUE, None, PAGE_READWRITE, 0, BYTES as u32, &name) }
      .map_err(|e| format!("sweetview: CreateFileMappingW failed for the binding owner record: {e}"))?;
    // SAFETY: reads this thread's last error, which the call above set.
    let existed = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
    // SAFETY: `handle` is the mapping just opened; all `BYTES` of it are mapped.
    let view = unsafe { MapViewOfFile(handle, FILE_MAP_ALL_ACCESS, 0, 0, BYTES) };
    if view.Value.is_null() {
      // SAFETY: the handle opened above, closed once, here.
      let _closed = unsafe { CloseHandle(handle) };
      return Err("sweetview: MapViewOfFile failed for the binding owner record".into());
    }
    let record = Record { handle, view };
    if !existed {
      let base = view.Value.cast::<u8>();
      let payload = base.wrapping_add(4).cast::<u16>();
      // SAFETY: this call made the mapping, so it alone writes it, and nothing reads the units before
      // the count below is published; they fit, `units.len() <= UNITS`, after the four count bytes.
      unsafe { std::ptr::copy_nonoverlapping(units.as_ptr(), payload, units.len()) };
      count_of(base).store(units.len() as u32, Ordering::Release);
    }
    Ok(record)
  }

  /// The count at the start of the view at `base`.
  fn count_of<'a>(base: *mut u8) -> &'a AtomicU32 {
    // SAFETY: `base` is a page-aligned view of `BYTES` bytes, mapped while `RECORD` holds it, whose
    // first four bytes are the count and are only ever accessed through this atomic.
    unsafe { &*base.cast::<AtomicU32>() }
  }

  /// The file the record names: the count is loaded first, and the units copied only once it says
  /// they are published. Waits up to a second for the creating claim to publish.
  fn read(base: *mut u8) -> Result<String, String> {
    if base.is_null() {
      return Err("sweetview: the binding owner record is not open".into());
    }
    let until = Instant::now() + Duration::from_secs(1);
    let count = loop {
      let count = count_of(base).load(Ordering::Acquire) as usize;
      if count > 0 {
        break count;
      }
      if Instant::now() > until {
        return Err("sweetview: the binding owner record was never written; which binding owns this process cannot be established".into());
      }
      std::thread::yield_now();
    };
    if count > UNITS {
      return Err("sweetview: the binding owner record is damaged".into());
    }
    let mut units = vec![0u16; count];
    let payload = base.wrapping_add(4).cast::<u16>().cast_const();
    // SAFETY: the count was published with release order after the units were written, and this
    // thread loaded it with acquire order, so the `count <= UNITS` units after it are written and no
    // longer change; they are copied out, never borrowed.
    unsafe { std::ptr::copy_nonoverlapping(payload, units.as_mut_ptr(), count) };
    String::from_utf16(&units).map_err(|_| "sweetview: the binding owner record is not UTF-16".into())
  }

  #[cfg(test)]
  mod tests {
    #[test]
    fn the_first_claim_records_this_binding_later_ones_read_it_and_the_release_gives_the_handles_back() {
      let _serial = crate::TEST_SERIAL.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
      super::release();
      let before = crate::resource_counts();
      let own = super::module_file().expect("module");
      assert!(own.to_ascii_lowercase().ends_with(".exe") || own.to_ascii_lowercase().ends_with(".dll"), "{own}");
      assert_eq!(super::claim().expect("claim"), own);
      assert_eq!(super::claim().expect("claim"), own);
      let other = std::thread::spawn(super::claim).join().expect("thread").expect("claim");
      assert_eq!(other, own);
      super::release();
      assert_eq!(crate::resource_counts().kernel_handles, before.kernel_handles, "the record's handle is given back");
    }
  }
}
