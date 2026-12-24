// Leaving the page with unsaved changes asks first, through the browser's own beforeunload prompt.

/** Asks before the page unloads while `isDirty()` is true. Returns an unregister function. */
export function guardClose(isDirty: () => boolean): () => void {
  const onBeforeUnload = (e: BeforeUnloadEvent) => {
    if (!isDirty()) return;
    e.preventDefault();
    e.returnValue = '';
  };
  window.addEventListener('beforeunload', onBeforeUnload);
  return () => window.removeEventListener('beforeunload', onBeforeUnload);
}
