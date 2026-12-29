import { useEffect, useRef, type RefObject } from 'react';

/**
 * Closes a popup on an outside click without a full-screen backdrop, so the wheel
 * still scrolls the page. The click that dismisses the popup is swallowed, so it
 * does not also activate whatever sits underneath.
 */
export function useDismissOnOutside(
  open: boolean,
  refs: Array<RefObject<HTMLElement | null>>,
  close: () => void,
) {
  const latest = useRef({ refs, close });
  latest.current = { refs, close };

  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      const { refs, close } = latest.current;
      if (refs.some(r => r.current?.contains(e.target as Node))) return;
      close();
      if (e.button !== 0) return;

      const swallow = (ev: MouseEvent) => { ev.preventDefault(); ev.stopPropagation(); };
      window.addEventListener('click', swallow, { capture: true, once: true });
      // No click follows a drag, so drop the listener once the button is released.
      window.addEventListener(
        'mouseup',
        () => setTimeout(() => window.removeEventListener('click', swallow, true), 0),
        { capture: true, once: true },
      );
    }
    document.addEventListener('mousedown', onDown, true);
    return () => document.removeEventListener('mousedown', onDown, true);
  }, [open]);
}
