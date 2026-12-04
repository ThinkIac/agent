import assert from "node:assert/strict";
import test from "node:test";

import { desktopShortcutGroups, desktopShortcutAction } from "../../shell/views/lib/desktop_shortcuts.js";


test("desktop shortcut documentation covers every registered shell action", () => {
  const documentedActions = new Set(
    desktopShortcutGroups.flatMap((group) => group.shortcuts.map((shortcut) => shortcut.action).filter(Boolean)),
  );
  const events = [
    { key: "b", ctrlKey: true },
    { key: "w", ctrlKey: true },
    { key: "w", ctrlKey: true, shiftKey: true },
    { key: "Tab", ctrlKey: true },
    { key: "Tab", ctrlKey: true, shiftKey: true },
    { key: "1", ctrlKey: true },
    { key: "r", ctrlKey: true },
    { key: "r", ctrlKey: true, shiftKey: true },
    { key: "r", ctrlKey: true, altKey: true },
    { key: "r", ctrlKey: true, shiftKey: true, altKey: true },
  ];

  for (const event of events) {
    const action = desktopShortcutAction(event);
    assert.ok(action, `expected a registered action for ${event.key}`);
    assert.ok(documentedActions.has(action.type), `${action.type} must appear in the shortcut help`);
  }
});

test("desktop shortcut documentation includes writing, search, tabs and recovery", () => {
  assert.deepEqual(
    desktopShortcutGroups.map((group) => group.id),
    ["writing", "navigation", "tabs", "tabs-legacy", "recovery"],
  );
  const shortcuts = desktopShortcutGroups.flatMap((group) => group.shortcuts);
  assert.ok(shortcuts.some((shortcut) => shortcut.keys.join("+") === "Enter"));
  assert.equal(
    shortcuts.find((shortcut) => shortcut.keys.join("+") === "Mod+Shift+W")?.label,
    "Close all tabs (browser may close the window)",
  );
  assert.ok(shortcuts.some((shortcut) => shortcut.keys.join("+") === "Shift+Enter"));
  assert.ok(shortcuts.some((shortcut) => shortcut.keys.join("+") === "Mod+K"));
  assert.ok(shortcuts.some((shortcut) => shortcut.action === "recover-runtime"));
});
