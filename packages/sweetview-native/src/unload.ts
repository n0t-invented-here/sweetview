// `unload()`: what it releases registers itself here. On Windows that is `@n1h/sweetview`'s webviews
// (D50); on macOS, until its goal, the native package's own seam closes the webview library, as at
// the tag, whether or not `@n1h/sweetview` is imported.

const unloaders = new Set<() => void>();

/** Internal: a release `unload()` runs, registered by `@n1h/sweetview` for its webviews. */
export function onUnload(release: () => void): void {
  unloaders.add(release);
}

/**
 * Destroys every webview this process created through `RawWebview` of
 * `@n1h/sweetview` that is still alive. Installed mouse or keyboard hooks are
 * not removed; dispose them first.
 */
export function unload(): void {
  for (const release of [...unloaders]) release();
}
