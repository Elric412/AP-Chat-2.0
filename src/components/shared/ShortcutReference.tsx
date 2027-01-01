import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { KEYBOARD_SHORTCUTS, type KeyboardShortcut } from "../../constants/keyboard-shortcuts";
import styles from "./ShortcutReference.module.css";

interface ShortcutReferenceProps {
  open: boolean;
  onClose: () => void;
}

const MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.userAgent);

const KEY_LABEL: Record<string, string> = MAC
  ? { Meta: "⌘", Shift: "⇧", Alt: "⌥" }
  : { Meta: "Ctrl", Shift: "Shift", Alt: "Alt" };

function keyParts(keys: string): string[] {
  return keys.split("+").map((part) => {
    const label = KEY_LABEL[part];
    if (label) return label;
    if (part === ".") return ".";
    return part.length === 1 ? part.toUpperCase() : part;
  });
}

/**
 * The shortcut reference. It is generated from the same table the global
 * handler reads, so a shortcut that works is listed and a listed shortcut
 * works.
 */
export function ShortcutReference({ open, onClose }: ShortcutReferenceProps): JSX.Element | null {
  const closeRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    restoreFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => closeRef.current?.focus({ preventScroll: true }));
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKeyDown);
      restoreFocusRef.current?.focus?.({ preventScroll: true });
    };
  }, [open, onClose]);

  if (!open) return null;

  const groups = new Map<string, KeyboardShortcut[]>();
  for (const shortcut of KEYBOARD_SHORTCUTS) {
    const list = groups.get(shortcut.category) ?? [];
    list.push(shortcut);
    groups.set(shortcut.category, list);
  }

  return (
    <div className={styles.overlay} role="presentation" onClick={onClose}>
      <div
        className={styles.panel}
        role="dialog"
        aria-modal="true"
        aria-label="Keyboard shortcuts"
        onClick={(event) => event.stopPropagation()}
      >
        <header className={styles.header}>
          <h2 className={styles.title}>Keyboard shortcuts</h2>
          <button
            ref={closeRef}
            type="button"
            className={`${styles.close} t-tap`}
            onClick={onClose}
            aria-label="Close keyboard shortcuts"
          >
            <X size={15} aria-hidden="true" />
          </button>
        </header>

        <div className={styles.groups}>
          {[...groups.entries()].map(([category, shortcuts]) => (
            <section key={category} className={styles.group} aria-label={category}>
              <h3 className={styles.groupTitle}>{category}</h3>
              <dl className={styles.list}>
                {shortcuts.map((shortcut) => (
                  <div key={shortcut.id} className={styles.row}>
                    <dt className={styles.label}>{shortcut.label}</dt>
                    <dd className={styles.keys}>
                      {keyParts(shortcut.keys).map((part, index) => (
                        <kbd key={`${shortcut.id}-${index}`} className={styles.kbd}>
                          {part}
                        </kbd>
                      ))}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>

        <p className={styles.footnote}>
          Shortcuts are ignored while you type in a text field. Press <kbd className={styles.kbd}>?</kbd> to
          open this panel.
        </p>
      </div>
    </div>
  );
}
