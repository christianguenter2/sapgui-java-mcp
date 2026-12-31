# Changelog

All notable changes. Versions follow the bridge (`scripts/bridge.js`), the MCP server
(`mcp/package.json`) and this file in lockstep; CI checks that they match.

## [Unreleased]

### Added
- Bridge endpoint `/html` (`sgb html`): read, fill and click elements of the page in an HTML viewer, or
  send it a key. Fixed actions, no script from the request; everything but `read` needs `confirm` and
  `expect`, password fields are refused, field values are not logged. Main frame only.

## [0.15.0] – 2026-11-30

### Added
- Live test covers more tools: dynpro text field, checkbox and table control (`sap_read_table`) in
  the table display, classic list (`sap_read_list`, `SHOWCOLO`), radio buttons, `sap_user_formats` –
  13 steps.
- Hidden SAP GUI for the agent: `scripts/sapgui-headless start|stop|status` runs SAP GUI with the
  bridge on a virtual X display (Xvfb), optionally logged on with `--password-stdin`. The bridge reports
  `headless`; the MCP server opens the agent's sessions there (next to the first session, which keeps
  the logon) instead of in a window on the user's screen.

- `sapgui-headless start --multi-logon abort|continue`: SAP's "License Information for Multiple Logons"
  pop-up (user already logged on elsewhere) is answered right away – `abort` (default) terminates this
  logon and stops, `continue` continues without ending the other logons.
- Hidden SAP GUI logged off (auto logout after the idle time, logoff, server restart): the MCP server
  refuses with the reason (SAP GUI's own "Connection closed" dialog text, read by the bridge) instead of
  opening the agent session in a window of the user's SAP GUI; `sapgui-headless status` reports it.

- A logged-off hidden SAP GUI ends itself: after a minute without connection the bridge writes
  `~/.sapgui-java-mcp/headless-loggedoff/<pid>.json` (systems, SAP GUI's dialog text) and exits the JVM;
  Xvfb runs with `-terminate` and follows. The MCP server keeps refusing for those systems until
  `sapgui-headless start` (logged on again) or `stop` (removes the record); `status` shows it.

### Fixed
- `sapgui-headless stop` only kills processes that are still its own (Xauthority of the state in the
  environment, headless marker / Xvfb display) – a reused pid in a stale `gui.pid` could hit another
  program.
- The bridge refuses "Continue with this logon and end any other logons" in the multiple-logon pop-up
  (`sap_set_fields` and `sap_press`) – it would end the user's own sessions.
- Agent sessions are never opened next to a session that is not logged on yet (logon screen or its
  pop-ups) – it already reports system and client, so a stuck hidden GUI broke the routing.
- `sapgui-headless`: a second instance took the first one's JVM for its own (found by the marker), so
  `stop` of the second ended the first; now found by the launcher's pid. The password is read before
  Xvfb starts (a missing password left Xvfb running).
- `sap_screenshot` could delete the screenshot it had just taken: the "keep the newest 20" cleanup
  sorted by file name, which starts with the session (`con_0_ses_0…` before `con_0_ses_3…`). Now by
  modification time. The bridge also waits up to 5 s for the file HardCopy reports.

## [0.14.0] – 2026-11-05

### Added
- Toolbar controls (`SapToolBarWrapper` – SE80, editors, newer transactions): the screen lists their
  buttons (id = function code, text, menu/disabled/checked); `sap_press` with `button` presses one,
  with `menuItem` picks an entry of a menu button (validated against the menu); a menu button
  without `menuItem` returns its entries. Buttons and menu entries that save/delete/post are gated.
- Input fields and combo boxes inside controls (`SapInputFieldWrapper`, `SapComboBoxWrapper` – e.g.
  SE80 object type and name): `sap_set_fields` sets them (combo by key or `by: "value"`, unknown
  entries refused with the list), `submit: true` submits an input field and returns the screen.
- Live test: SE80 step (object type + name, object list, toolbar buttons and menu, gate).

### Fixed
- Context and toolbar menus: the open menu is found among all candidate fields by visibility. The
  fields keep the last menu after it closed, and a stale one hid the open menu now and then ("no
  context menu appeared" in the grid; in SE80 the real menu stayed open and an entry got selected).

## [0.13.0] – 2026-11-05

### Changed
- Write gate: every virtual key is checked for what it triggers on the current screen – the toolbar
  button `btn[<vkey>]` and the menu entries whose accelerator is that key – so a program's F5 =
  "Post" or Shift+F2 = "Delete…" needs `confirm` + `expect` like Save (Enter: toolbar button only).
- Write gate: buttons and menu entries bound to Ctrl+S count as Save whatever their text (logon
  languages other than English/German).
- `sap_send_key` names Shift+F1…F12, Ctrl+F1…F12, Ctrl+Shift+F1…F12 (vkeys 13–48).
- Live test: Shift+F2 (Delete…) on SE38, menu Program > Save in change mode.

## [0.12.0] – 2026-11-05

### Added
- `sap_read_text` / `sap_set_text` for text editors (`SapTextEditWrapper`) and the ABAP editor
  (`SapAbapEditorWrapper`): numbered lines by range; replace the whole text, a line range, or insert
  before a line. Refused when the editor is read-only (display mode) – the ABAP editor would
  otherwise take the text locally. Saving stays a separate, gated step.

### Changed
- Screen summaries show editors as `lines=N` (+ ro / editable / modified) instead of the whole text.
- An action that ends the session (e.g. Exit from a transaction, `/i`) reports that clearly instead
  of a Java exception; the MCP server forgets that agent session, and a call that hit an already
  closed agent session is retried once in a new one (it went to the stale session before). The bridge
  drops ids of closed agent sessions, so a new user session that gets the same id is not taken for
  the agent's.
- `npm run test:live` – live regression test against a logged-on SAP GUI (see README → Tests).
- `mcp/package-lock.json` carries the package version again.

## [0.11.0] – 2026-11-05

### Added
- Context menus in ALV grids and trees: `sap_grid_action` `contextMenu` (on row + column or the
  current cell) and `sap_tree_action` `nodeContextMenu` / `itemContextMenu` / `headerContextMenu` /
  `defaultContextMenu` list the entries (function code, text, submenus, disabled/checked);
  `selectContextMenuItem` picks one by `menuItem` (code) or `menuText` (text or `"Submenu > Entry"`);
  an opener with `menuItem`/`menuText` opens and picks in one call; `closeContextMenu`.
- Write gate: context menu entries that save/delete/post/release need `confirm` + `expect`.

### Changed
- ALV codes that only change the view (`&DELETE_FILTER`, `&DELETE_SORT`) no longer trip the write gate.

## [0.10.0] – 2026-11-05

First public, **experimental** release. Tested on SAP GUI for Java 8.10 (Linux) against an
S/4HANA development system and the ABAP Cloud Developer Trial 2025.

### Reading
- `sap_screen` with views `compact` (default), `changed` (default after actions), `status`, `full`
  – about −70 % / −90 % tokens on large entry screens.
- Pop-ups: a POPUP block with the question (incl. the HTML text of SPO1 confirmations) and the answer
  buttons.
- `sap_read_table` – dynpro table controls, scrolling, correct column titles for reordered layouts.
- `sap_read_grid` – ALV grids incl. toolbar ids, selection, lazy-loaded rows.
- `sap_read_tree` – simple, list and column trees; texts the scripting API misses are read from the
  tree model.
- `sap_read_list` – classic list output (SE16, WRITE lists, report output) as a table.
- `sap_screenshot` – PNG of a window as image content.
- `sap_user_formats` – the user's date/number/time formats (SU3), in a separate session.

### Acting
- `sap_set_fields` (with `then`), `sap_press` (also double-click on list lines), `sap_send_key`,
  `sap_send_command`, `sap_start_transaction`.
- `sap_grid_action`, `sap_tree_action`.

### Safety
- The agent works in its **own session** per system; user sessions are never closed by it.
- Screen guard `expect`; actions behind an open pop-up are refused; errors name the current screen.
- Write gate `confirm`: Save/Post, committing buttons, Yes/Enter in confirmation pop-ups and ALV
  toolbar writes need `confirm` + `expect`. Heuristic – see the README.
- Mandatory `allowedSystems`, loopback + token, no eval endpoint, audit log.

### Operations
- Bridge auto-start with SAP GUI (Java agent + `PLATIN_JAVA` wrapper), no Scripting menu, no dialog.
- Several SAP GUI processes: one bridge per JVM, routed by the MCP server (`system`, session refs).
- `sap_reload_bridge` reloads every bridge in place.
