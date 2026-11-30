// Keyboard focus for a modal dialog: it takes focus when it opens, Tab and Shift+Tab stay inside it, and focus goes back to the control that
// opened it when it closes. Escape stays with each dialog (they already close on it).
//   const ref = useDialogFocus();  <div role="dialog" aria-modal="true" tabIndex={-1} ref={ref}>
import { useEffect, useRef } from "react";

const FOCUSABLE = 'a[href],button,input,select,textarea,summary,[tabindex],[contenteditable="true"]';

/** The tabbable controls inside `root`, in DOM order (disabled, hidden and tabindex -1 ones left out). */
export function tabbables(root) {
  return [...root.querySelectorAll(FOCUSABLE)].filter((e) => {
    if (e.disabled || e.getAttribute("tabindex") === "-1" || e.type === "hidden") return false;
    if (e.type === "radio" && e.name && !e.checked && root.querySelector(`input[type=radio][name="${e.name}"]:checked`)) return false;
    return !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
  });
}

export function useDialogFocus() {
  const ref = useRef(null);
  useEffect(() => {
    const root = ref.current;
    if (!root) return undefined;
    const opener = document.activeElement;
    if (!root.contains(document.activeElement)) root.focus({ preventScroll: true });
    const onKey = (e) => {
      if (e.key !== "Tab" || e.defaultPrevented) return;
      const f = tabbables(root);
      if (!f.length) { e.preventDefault(); root.focus(); return; }
      const first = f[0], last = f[f.length - 1], at = document.activeElement;
      if (e.shiftKey && (at === first || at === root || !root.contains(at))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (at === last || !root.contains(at))) { e.preventDefault(); first.focus(); }
    };
    root.addEventListener("keydown", onKey);
    return () => {
      root.removeEventListener("keydown", onKey);
      try { if (opener && opener !== document.body && opener.focus && document.contains(opener)) opener.focus({ preventScroll: true }); } catch { /* noop */ }
    };
  }, []);
  return ref;
}
