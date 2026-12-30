/**
 * Shared UI primitives (pure React + CSS): icons, floating panels and menus, sheets, toasts, the in-app form
 * dialog that replaces `window.prompt`, and the theme context.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { DeviceAccess, ServerEvent } from "@elabox/protocol";
import { ICONS, type IconName } from "./icons.ts";
import { onServerEvent } from "./rpc.ts";
import { defaultLocale, setLocale, tr, trError, useLocale, type Locale } from "./i18n.ts";

/** What this window may do: everything on the host's own screen, or what the host granted a paired device. */
export const AccessCtx = createContext<DeviceAccess | "host">("host");
export const useAccess = () => useContext(AccessCtx);

export const Icon = ({ name }: { name: IconName }) => (
  <svg className="icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
    <path d={ICONS[name]} />
  </svg>
);

/** Whether eLabFTW's catalog gives a colour that can be drawn. */
export const isColor = (c: string | null | undefined): c is string => !!c && /^#?[0-9a-f]{6}$/i.test(c);
/** An eLabFTW status, by its colour in the catalog. */
export const Dot = ({ color }: { color?: string | null }) => (
  <i className="sd" style={isColor(color) ? { background: `#${color.replace("#", "")}` } : undefined} />
);

export const IS_APPLE = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);

/** A ⌘/Ctrl shortcut label: `keys` like "K", "Shift+\\" or "Enter" → ⌘K / ⌘⇧\ / ⌘↵ on Apple, Ctrl+K / Ctrl+Shift+\ / Ctrl+Enter elsewhere. */
export const shortcut = (keys: string, apple = IS_APPLE) =>
  apple ? `⌘${keys.replace("Shift+", "⇧").replace("Enter", "↵")}` : `Ctrl+${keys}`;

export function IconButton({
  icon,
  label,
  active,
  spin,
  disabled,
  onClick,
}: {
  icon: IconName;
  label: string;
  active?: boolean;
  spin?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`ib${active ? " on" : ""}${spin ? " spin" : ""}`}
      title={label}
      aria-label={label}
      aria-pressed={active}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      <Icon name={icon} />
    </button>
  );
}

export const StorageCtx = createContext<{ prefix: string; memory: boolean }>({ prefix: "", memory: false });

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  disabled,
  label,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  disabled?: boolean;
  label?: string;
}) {
  const activeIdx = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  );
  return (
    <div
      className="segmented"
      role="radiogroup"
      aria-label={label}
      onKeyDown={(e) => {
        if (disabled || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
        e.preventDefault();
        const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : -1;
        const next = options[(activeIdx + step + options.length) % options.length]!;
        if (next.value !== value) onChange(next.value);
        const btns = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]');
        btns[(activeIdx + step + options.length) % options.length]?.focus();
      }}
    >
      {options.map((o, i) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          tabIndex={i === activeIdx ? 0 : -1}
          aria-checked={o.value === value}
          className={o.value === value ? "on" : ""}
          disabled={disabled}
          onClick={() => o.value !== value && onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** A key press that belongs to an IME composition (Japanese candidate selection): never a shortcut. */
export const isIme = (e: KeyboardEvent | ReactKeyboardEvent) =>
  ("nativeEvent" in e ? e.nativeEvent : e).isComposing || e.keyCode === 229;
/** Enter that is a decision, not the confirmation of an IME composition. */
export const isEnter = (e: KeyboardEvent | ReactKeyboardEvent) => e.key === "Enter" && !isIme(e);

export const isTyping = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

// ---------- state helpers ----------

export function usePersisted<T>(key: string, initial: T): [T, (v: T | ((p: T) => T)) => void] {
  const { prefix, memory } = useContext(StorageCtx);
  const fullKey = prefix ? `${prefix}:${key}` : key;
  const read = () => {
    if (memory) return initial;
    try {
      const s = localStorage.getItem(fullKey);
      return s === null ? initial : (JSON.parse(s) as T);
    } catch {
      return initial;
    }
  };
  const [v, setV] = useState<T>(read);
  useEffect(() => {
    if (memory) return;
    try {
      localStorage.setItem(fullKey, JSON.stringify(v));
    } catch {
      /* private mode */
    }
  }, [fullKey, memory, v]);
  return [v, setV];
}

/**
 * Load a value now, on `deps` changes and (coalesced) whenever the server reports a change — only the
 * changes `accept` admits, when given (read through a ref, so a fresh closure never resubscribes).
 */
export function useRefresh<T>(
  load: () => Promise<T>,
  deps: unknown[],
  accept?: (ev: ServerEvent) => boolean,
): [T | null, () => void, string | null] {
  const [v, setV] = useState<T | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const seq = useRef(0);
  const applied = useRef(0);
  const acceptRef = useRef(accept);
  acceptRef.current = accept;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(() => {
    const id = ++seq.current;
    load().then(
      (x) => {
        if (id < applied.current) return;
        applied.current = id;
        setV(x);
        setErr(null);
      },
      (e: Error) => {
        if (id < applied.current) return;
        applied.current = id;
        setErr(e.message);
      },
    );
  }, deps);
  useEffect(() => {
    applied.current = seq.current + 1;
    run();
    let t: ReturnType<typeof setTimeout> | undefined;
    const off = onServerEvent((ev) => {
      if (ev.type !== "resync" && acceptRef.current && !acceptRef.current(ev)) return;
      t ??= setTimeout(() => {
        t = undefined;
        run();
      }, 60);
    });
    return () => {
      clearTimeout(t);
      off();
    };
  }, [run]);
  return [v, run, err];
}

// ---------- theme ----------

export type ThemeChoice = "system" | "light" | "dark";
export type Theme = "light" | "dark";
export const ThemeCtx = createContext<Theme>("dark");
export const useTheme = () => useContext(ThemeCtx);

/** The user's choice (persisted) resolved against the OS setting; mirrored on `<html data-theme>`. */
export function useThemeChoice(): [Theme, ThemeChoice, (c: ThemeChoice) => void] {
  const [choice, setChoice] = usePersisted<ThemeChoice>("elabox.theme", "system");
  const [osDark, setOsDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);
  useEffect(() => {
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const on = () => setOsDark(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  const theme: Theme = choice === "system" ? (osDark ? "dark" : "light") : choice;
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  return [theme, choice, setChoice];
}

/** The language chosen on this device, or else the one of its system; everything under the caller is drawn in it. */
export function useLocaleChoice(): [Locale, (l: Locale) => void] {
  const [choice, setChoice] = usePersisted<Locale | null>("elabox.locale", null);
  const wanted = choice ?? defaultLocale();
  useLayoutEffect(() => setLocale(wanted), [wanted]);
  return [useLocale(), setChoice];
}

// ---------- floating panels, menus, sheets ----------

export interface Anchor {
  left: number;
  top: number;
  bottom: number;
  right?: number;
}

/**
 * A fixed panel next to `anchor` (viewport coordinates), kept inside the window. `above` prefers the
 * space over the anchor and flips below when there is none. `onClose` fires on outside press or Escape.
 */
export function Floating({
  anchor,
  above,
  center,
  className,
  triggerRef,
  onClose,
  children,
}: {
  anchor: Anchor;
  above?: boolean;
  center?: boolean;
  className?: string;
  triggerRef?: RefObject<HTMLElement | null>;
  onClose?: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    const r = el.getBoundingClientRect();
    const mid = (anchor.left + (anchor.right ?? anchor.left)) / 2;
    const left = Math.max(8, Math.min(center ? mid - r.width / 2 : anchor.left, innerWidth - r.width - 8));
    const over = anchor.top - r.height - 8;
    const under = anchor.bottom + 5;
    const top = above ? (over >= 8 ? over : under) : under + r.height <= innerHeight - 8 || over < 8 ? under : over;
    el.style.left = `${left}px`;
    el.style.top = `${Math.max(8, Math.min(top, innerHeight - r.height - 8))}px`;
  });
  useEffect(() => {
    if (!onClose) return;
    const down = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!ref.current?.contains(t) && !triggerRef?.current?.contains(t)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isIme(e)) {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("mousedown", down, true);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("mousedown", down, true);
      document.removeEventListener("keydown", key, true);
    };
  }, [onClose]);
  // positioned in the layout effect, i.e. before the first paint (never hidden: `autoFocus` inside must work)
  return createPortal(
    <div ref={ref} className={`floating ${className ?? ""}`}>
      {children}
    </div>,
    document.body,
  );
}

/** A button that opens a small panel under itself. */
export function PopButton({
  className,
  label,
  title,
  panel,
  disabled,
  children,
  content,
}: {
  className?: string;
  /** Accessible name, for buttons without readable text. */
  label?: string;
  title?: string;
  /** Extra class of the panel. */
  panel?: string;
  disabled?: boolean;
  children: ReactNode;
  content: (close: () => void) => ReactNode;
}) {
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const ref = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setAnchor(null), []);
  return (
    <>
      <button
        ref={ref}
        type="button"
        className={className}
        aria-label={label}
        title={title ?? label}
        aria-haspopup="true"
        aria-expanded={anchor !== null}
        disabled={disabled}
        onClick={() => setAnchor(anchor ? null : ref.current!.getBoundingClientRect())}
      >
        {children}
      </button>
      {anchor && (
        <Floating anchor={anchor} triggerRef={ref} className={`popv ${panel ?? ""}`} onClose={close}>
          {content(close)}
        </Floating>
      )}
    </>
  );
}

export function MenuItem({
  icon,
  on,
  aside,
  disabled,
  onClick,
  children,
}: {
  icon?: IconName;
  on?: boolean;
  aside?: ReactNode;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button type="button" className="mi" disabled={disabled} onClick={onClick}>
      {icon && <Icon name={icon} />}
      <span className="el">{children}</span>
      {aside && <span className="aside num">{aside}</span>}
      {on && (
        <span className="tick">
          <Icon name="check" />
        </span>
      )}
    </button>
  );
}

/** Open sheets, innermost last: Escape closes only that one. */
const sheets: object[] = [];
const sheetListeners = new Set<() => void>();
export const onSheetOpen = (f: () => void): (() => void) => {
  sheetListeners.add(f);
  return () => {
    sheetListeners.delete(f);
  };
};

/** A sheet over the window. Escape in a filled field only leaves the field, so typed text is never thrown away. */
export function Sheet({
  className,
  label,
  onClose,
  children,
}: {
  className?: string;
  label?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const me = {};
    sheets.push(me);
    for (const f of sheetListeners) f();
    const back = document.activeElement as HTMLElement | null;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isIme(e) || e.defaultPrevented || sheets.at(-1) !== me) return;
      e.preventDefault();
      const t = e.target;
      if (isTyping(t) && (t as HTMLInputElement).value) (t as HTMLElement).blur();
      else close.current();
    };
    document.addEventListener("keydown", key);
    return () => {
      sheets.splice(sheets.indexOf(me), 1);
      document.removeEventListener("keydown", key);
      // after the page behind is interactive again
      setTimeout(() => back?.isConnected && back.focus({ preventScroll: true }));
    };
  }, []);
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${className ?? ""}`} role="dialog" aria-modal="true" aria-label={label}>
        {children}
      </div>
    </div>
  );
}

export function Modal({
  title,
  className,
  onClose,
  footer,
  children,
}: {
  title: ReactNode;
  className?: string;
  onClose: () => void;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Sheet className={className} label={typeof title === "string" ? title : undefined} onClose={onClose}>
      <header>
        <h2>{title}</h2>
        <span className="sp" />
        <IconButton icon="x" label={tr("閉じる", "Close")} onClick={onClose} />
      </header>
      <div className="body">{children}</div>
      {footer && <footer>{footer}</footer>}
    </Sheet>
  );
}

// ---------- toast ----------

/** One value with subscribers, for UI that is opened from anywhere. */
export function store<T>() {
  let value: T | null = null;
  const watchers = new Set<() => void>();
  return {
    set(v: T | null) {
      value = v;
      watchers.forEach((w) => w());
    },
    use: () =>
      useSyncExternalStore(
        (w) => {
          watchers.add(w);
          return () => watchers.delete(w);
        },
        () => value,
      ),
  };
}

const TOAST_MS = 4000;
const toasts = store<{ text: string; action?: { label: string; run: () => void } }>();
let toastTimer: ReturnType<typeof setTimeout> | undefined;
/** Say briefly what just happened, optionally with the way to undo or follow it. */
export function toast(text: string, action?: { label: string; run: () => void }) {
  clearTimeout(toastTimer);
  toasts.set({ text, action });
  toastTimer = setTimeout(() => toasts.set(null), TOAST_MS);
}
export function ToastHost() {
  const t = toasts.use();
  return (
    t && (
      <div className="toast" role="status">
        <span className="el">{trError(t.text)}</span>
        {t.action && (
          <button
            type="button"
            onClick={() => {
              toasts.set(null);
              t.action!.run();
            }}
          >
            {t.action.label}
          </button>
        )}
      </div>
    )
  );
}

// ---------- in-app form dialog (no window.prompt) ----------

export interface FormField {
  name: string;
  label: string;
  value: string;
  placeholder?: string;
  options?: { value: string; label: string }[];
}
export interface FormSpec {
  title: string;
  submit: string;
  fields: FormField[];
  /** Live line under the fields, e.g. the path that will be created. */
  hint?: (values: Record<string, string>) => string;
  /** Do the work; a thrown error is shown in the dialog, which stays open. */
  run: (values: Record<string, string>) => Promise<void>;
}

const forms = store<FormSpec>();
export const openForm = (spec: FormSpec) => forms.set(spec);

function FormDialog({ spec }: { spec: FormSpec }) {
  const [values, setValues] = useState(() => Object.fromEntries(spec.fields.map((f) => [f.name, f.value])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = () => forms.set(null);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await spec.run(values);
      close();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  const set = (name: string, v: string) => setValues((p) => ({ ...p, [name]: v }));
  return (
    <Modal
      title={spec.title}
      onClose={close}
      footer={
        <>
          <span className="sp" />
          <button type="button" className="tb" onClick={close}>
            {tr("キャンセル", "Cancel")}
          </button>
          <button type="button" className="ink" disabled={busy} onClick={() => void submit()}>
            {spec.submit}
          </button>
        </>
      }
    >
      {spec.fields.map((f, i) => (
        <label key={f.name} className="field">
          <span>{f.label}</span>
          {f.options ? (
            <Segmented value={values[f.name]!} options={f.options} onChange={(v) => set(f.name, v)} />
          ) : (
            <input
              autoFocus={i === 0}
              value={values[f.name]}
              placeholder={f.placeholder}
              spellCheck={false}
              onChange={(e) => set(f.name, e.target.value)}
              onKeyDown={(e) => {
                if (isEnter(e)) void submit();
              }}
            />
          )}
        </label>
      ))}
      {spec.hint && <p className="hint mono">{spec.hint(values)}</p>}
      {error && <p className="error">{trError(error)}</p>}
    </Modal>
  );
}

export function DialogHost() {
  const spec = forms.use();
  return spec && <FormDialog key={spec.title} spec={spec} />;
}

export const Empty = ({ icon, children }: { icon: IconName; children: ReactNode }) => (
  <div className="empty">
    <Icon name={icon} />
    <div>{children}</div>
  </div>
);
