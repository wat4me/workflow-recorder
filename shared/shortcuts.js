/**
 * Customizable recording shortcuts shared across extension pages and
 * programmatically injected content scripts.
 *
 * Kept as a plain script because chrome.scripting.executeScript cannot inject
 * ES modules.
 */
(function () {
  if (globalThis.RecorderShortcuts) return;

  const SHORTCUTS_KEY = "recordingShortcuts";
  const DEFAULT_SHORTCUTS = Object.freeze({
    hover: "Alt+H",
    assert: "Alt+A"
  });

  const STANDALONE_MODIFIERS = new Set([
    "Control", "Shift", "Alt", "Meta", "OS", "Dead", "Process", "Unidentified"
  ]);

  const MODIFIER_ALIASES = Object.freeze({
    ctrl: "Ctrl",
    control: "Ctrl",
    meta: "Meta",
    cmd: "Meta",
    command: "Meta",
    alt: "Alt",
    option: "Alt",
    shift: "Shift"
  });

  const SPECIAL_KEY_NAMES = Object.freeze({
    " ": "Space",
    space: "Space",
    spacebar: "Space",
    enter: "Enter",
    tab: "Tab",
    escape: "Escape",
    esc: "Escape",
    backspace: "Backspace",
    delete: "Delete",
    arrowup: "ArrowUp",
    arrowdown: "ArrowDown",
    arrowleft: "ArrowLeft",
    arrowright: "ArrowRight",
    home: "Home",
    end: "End",
    pageup: "PageUp",
    pagedown: "PageDown"
  });

  function normalizeKeyToken(raw) {
    if (typeof raw !== "string") return "";
    const trimmed = raw === " " ? " " : raw.trim();
    if (!trimmed || STANDALONE_MODIFIERS.has(trimmed)) return "";
    const lower = trimmed.toLowerCase();
    if (SPECIAL_KEY_NAMES[lower]) return SPECIAL_KEY_NAMES[lower];
    if (/^f([1-9]|1[0-2])$/i.test(trimmed)) return trimmed.toUpperCase();
    if (trimmed.length === 1) return /^[a-z]$/i.test(trimmed) ? trimmed.toUpperCase() : trimmed;
    return "";
  }

  /**
   * Resolves the physical/logical key from a KeyboardEvent.
   * On macOS, Alt+letter emits symbols like "å" or "˙", so `event.code`
   * (KeyA..KeyZ, Digit0..Digit9) is used as a stable fallback.
   */
  function keyTokenFromEvent(event) {
    const code = typeof event?.code === "string" ? event.code : "";
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    return normalizeKeyToken(event?.key || "");
  }

  /**
   * Normalizes a shortcut string into canonical order `Ctrl+Meta+Alt+Shift+Key`.
   * Requires at least one of Ctrl / Meta / Alt so plain typing is never hijacked.
   * Empty string means explicitly disabled.
   */
  function normalizeShortcut(raw, fallback = "") {
    if (raw === "") return "";
    if (typeof raw !== "string") return fallback;
    const trimmed = raw.trim();
    if (!trimmed) return "";

    const tokens = trimmed.split("+").map(part => part.trim()).filter(Boolean);
    const modifiers = new Set();
    let key = "";
    for (const token of tokens) {
      const mod = MODIFIER_ALIASES[token.toLowerCase()];
      if (mod) {
        modifiers.add(mod);
      } else {
        if (key) return fallback;
        key = normalizeKeyToken(token);
        if (!key) return fallback;
      }
    }
    const hasPrimary = modifiers.has("Ctrl") || modifiers.has("Meta") || modifiers.has("Alt");
    if (!key || !hasPrimary) return fallback;

    const ordered = ["Ctrl", "Meta", "Alt", "Shift"].filter(mod => modifiers.has(mod));
    return `${ordered.join("+")}+${key}`;
  }

  function normalizeShortcuts(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    return {
      hover: normalizeShortcut(source.hover, DEFAULT_SHORTCUTS.hover),
      assert: normalizeShortcut(source.assert, DEFAULT_SHORTCUTS.assert)
    };
  }

  function shortcutFromEvent(event) {
    if (!event) return { valid: false, shortcut: "", reason: "invalid" };
    if (STANDALONE_MODIFIERS.has(event.key)) {
      return { valid: false, shortcut: "", reason: "modifier-only" };
    }
    const key = keyTokenFromEvent(event);
    if (!key) return { valid: false, shortcut: "", reason: "unsupported-key" };
    const modifiers = [];
    if (event.ctrlKey) modifiers.push("Ctrl");
    if (event.metaKey) modifiers.push("Meta");
    if (event.altKey) modifiers.push("Alt");
    if (event.shiftKey) modifiers.push("Shift");
    if (!event.ctrlKey && !event.metaKey && !event.altKey) {
      return { valid: false, shortcut: "", reason: "modifier-required" };
    }
    if (key === "F12") return { valid: false, shortcut: "", reason: "reserved" };
    return { valid: true, shortcut: `${modifiers.join("+")}+${key}` };
  }

  function parseShortcut(shortcut) {
    const normalized = normalizeShortcut(shortcut, "");
    if (!normalized) return null;
    const parts = normalized.split("+");
    const key = parts.pop();
    const mods = new Set(parts);
    return {
      ctrlKey: mods.has("Ctrl"),
      metaKey: mods.has("Meta"),
      altKey: mods.has("Alt"),
      shiftKey: mods.has("Shift"),
      key
    };
  }

  function matchesShortcut(event, shortcut) {
    const parsed = parseShortcut(shortcut);
    if (!parsed || !event) return false;
    if (!!event.ctrlKey !== parsed.ctrlKey) return false;
    if (!!event.metaKey !== parsed.metaKey) return false;
    if (!!event.altKey !== parsed.altKey) return false;
    if (!!event.shiftKey !== parsed.shiftKey) return false;
    const eventKey = keyTokenFromEvent(event);
    return !!eventKey && eventKey === parsed.key;
  }

  globalThis.RecorderShortcuts = Object.freeze({
    SHORTCUTS_KEY,
    DEFAULT_SHORTCUTS,
    normalizeShortcut,
    normalizeShortcuts,
    shortcutFromEvent,
    matchesShortcut
  });
})();
