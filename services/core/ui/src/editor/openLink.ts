let handler: (href: string) => void = () => {};

/** The document view decides what a Ctrl/Cmd+click on a link does; returns the unregister function. */
export function setLinkHandler(next: (href: string) => void): () => void {
  handler = next;
  return () => {
    if (handler === next) handler = () => {};
  };
}

/** Ctrl/Cmd+click on a link. */
export function openLink(href: string): void {
  handler(href);
}
