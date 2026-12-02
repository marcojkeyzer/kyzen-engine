/**
 * Guards against browser/OS shortcuts firing while the game has focus.
 *
 * Ctrl/Meta+S (save), Ctrl/Meta+D (bookmark), Ctrl/Meta+P (print) and similar
 * are intercepted with preventDefault() so they can't trigger browser chrome.
 * Ctrl/Meta+W/T/N (close/new tab) are browser-reserved and can't always be
 * blocked from the page, so we additionally install a beforeunload handler that
 * turns an accidental close into a confirm prompt.
 *
 * Note: the only fully reliable way to suppress ALL browser hotkeys is requesting
 * fullscreen (hides the browser chrome); see `goFullscreen` export.
 */
const BLOCKED = new Set([
  'KeyS', 'KeyD', 'KeyP', 'KeyF', 'KeyJ', 'KeyK', 'KeyO', 'KeyU', // save/bookmark/print/find...
  'KeyW', 'KeyT', 'KeyN', // tab-close / new-tab (best-effort; beforeunload is the backstop)
]);

export function initShortcutGuard(): () => void {
  const onKey = (e: KeyboardEvent) => {
    if (!e.ctrlKey && !e.metaKey) return;
    const blocked = BLOCKED.has(e.code) || (e.altKey && BLOCKED.has(e.code));
    if (blocked) e.preventDefault();
  };
  // Backstop so Ctrl+W (etc.) can't kill the tab silently.
  const onBeforeUnload = (e: BeforeUnloadEvent) => {
    e.preventDefault();
    e.returnValue = '';
  };

  window.addEventListener('keydown', onKey, { capture: true });
  window.addEventListener('beforeunload', onBeforeUnload);

  return () => {
    window.removeEventListener('keydown', onKey, { capture: true });
    window.removeEventListener('beforeunload', onBeforeUnload);
  };
}

/** Attempt to enter fullscreen (clears browser chrome/referrer hotkeys). */
export function goFullscreen(): void {
  document.documentElement.requestFullscreen?.().catch(() => {});
}