// sapgui-java-mcp bridge – runs INSIDE SAP GUI for Java (Nashorn, ES5.1)
//
// Start: log on, then run this file from the Scripting menu (once per GUI start;
// running it again restarts the bridge). It starts a JDK HttpServer on
// 127.0.0.1:<random port> and writes ~/.sapgui-java-mcp/bridge.json
// ({port, token, ...}, mode 600). Every request needs
//   Authorization: Bearer <token>
// Requests are processed one at a time (single-thread executor).
//
// Endpoints (POST JSON body, GET allowed for status/screen):
//   /status                               bridge + connections + sessions
//   /screen   {session?, includeMenus?, maxNodes?}
//   /set      {session?, id, value, by?:"key"|"value"}   text/checkbox/radio/combo
//   /press    {session?, id}              button / tab / menu / radio
//   /vkey     {session?, vkey, window?}   0=Enter 3=F3 8=F8 11=Ctrl+S 12=Esc …
//   /tcode    {session?, tcode}           startTransaction
//   /command  {session?, command}         sendCommand (OK-code, e.g. "/nSE16N")
//   /grid     {session?, id, firstRow?, maxRows?, columns?}   ALV grid rows
//   /tree     {session?, id, maxNodes?}   tree nodes (key, parent, text, folder, expanded)
//   /grid_action {session?, id, action, row?, column?, rows?, button?, menuItem?, menuText?}  ALV grid actions
//   /tree_action {session?, id, action, node, item?, checked?, menuItem?, menuText?}           tree actions
//             (context menus: contextMenu / nodeContextMenu … list the entries; menuItem = code or
//             menuText selects one, also in the same call; context menu entries pass the write gate)
//   /table    {session?, id, firstRow?, maxRows?, columns?, skipEmpty?}   dynpro table control rows
//             (scrolls the table for rows outside the visible page)
//   /session_open  {session?}             open a new session (createSession) next to the given one; returns its id
//   /session_close {session}              close a session the bridge opened (user sessions are refused)
//   /list {session?, window?}             classic list output (lbl[col,row] …) grouped by row
//   /text {session?, id, firstLine?, maxLines?}   lines of a text editor / ABAP editor control (1-based)
//   /text_set {session?, id, text, fromLine?, toLine?, insertBefore?}   replace all text, lines
//             fromLine..toLine, or insert before a line; refused (409) when the editor is read-only
//   /html {session?, id, action, selector?, text?, nth?, hidden?, value?, checked?, key?}   page in an HTML viewer
//             read = list matching elements; set = field value / checkbox (no password fields);
//             everything but read needs confirm + expect (HTML does not tell what saves data, a
//             changed field may submit). Fixed actions only, no script from the request. Main
//             frame only; read reports the number of child frames
//   /screenshot {session?, window?}       PNG of the active (or given) window → ~/.sapgui-java-mcp/screenshots/
//   /reload                               re-load this bridge file (path from __FILE__ or config bridgeScript)
//   /stop                                 stop the bridge
// Action endpoints return the resulting screen summary unless {"returnScreen": false}.
// Any endpoint except /screen accepts {"expect": {program?, screen?, window?, transaction?}}: if the
// session is elsewhere the request fails with 409 and nothing is done (screen guard).
// Errors name the screen the session is on.
//
// Optional config ~/.sapgui-java-mcp/config.json:
//   {"allowedSystems": ["DEV/100"], "readOnly": false, "confirmWrites": true, "bridgeScript": "<repo>/scripts/bridge.js"}
//   confirmWrites (default true): Save/Post (vkey 11, btn[11], Save/Post/Buchen buttons, =BU/=SAVE …)
//   need {"confirm": true, "expect": …}, otherwise 428 and nothing is done
//   (bridgeScript is needed for /reload; "deniedTransactions" is read by the MCP server)
// No generic eval endpoint – by design.

(function () {
  var BRIDGE_VERSION = "0.15.0";

  var System = Java.type("java.lang.System");
  var Files = Java.type("java.nio.file.Files");
  var Paths = Java.type("java.nio.file.Paths");
  var JString = Java.type("java.lang.String");
  var HttpServer = Java.type("com.sun.net.httpserver.HttpServer");
  var HttpHandler = Java.type("com.sun.net.httpserver.HttpHandler");
  var InetSocketAddress = Java.type("java.net.InetSocketAddress");
  var InetAddress = Java.type("java.net.InetAddress");
  var Executors = Java.type("java.util.concurrent.Executors");
  var SecureRandom = Java.type("java.security.SecureRandom");
  var PosixFilePermissions = Java.type("java.nio.file.attribute.PosixFilePermissions");
  var StandardOpenOption = Java.type("java.nio.file.StandardOpenOption");

  var KEY = "sapgui-java-mcp.bridge";
  var KEY_LOADER = "sapgui-java-mcp.loader";       // GUI class loader, survives /reload
  var KEY_RELOADING = "sapgui-java-mcp.reloading"; // set while /reload runs → no start dialog
  var KEY_AGENT = "sapgui-java-mcp.agentSessions";  // ids of sessions the bridge opened (survives /reload)
  // started by scripts/sapgui-headless on a virtual display: nobody works in this GUI; its first session
  // only keeps the logon, the MCP server opens the agent's sessions next to it (reported in /status)
  var HEADLESS = System.getProperty("sapgui-java-mcp.headless") !== null;
  var KEY_SYSTEMS = "sapgui-java-mcp.seenSystems";  // "SID/client" logged on in this GUI so far (survives /reload)
  // path of this script (Nashorn __FILE__), needed for /reload; config.json "bridgeScript" overrides
  var SELF = (typeof __FILE__ !== "undefined" && /\.js$/.test(String(__FILE__))) ? String(__FILE__) : null;
  // started by agent/BridgeAgent (auto-start): the agent passes the path
  if (SELF === null && System.getProperty("sapgui-java-mcp.script") !== null) SELF = String(System.getProperty("sapgui-java-mcp.script"));
  var home = System.getProperty("user.home");
  var dir = Paths.get(home, ".sapgui-java-mcp");
  var infoFile = dir.resolve("bridge.json");          // the most recently started bridge (sgb)
  var MY_PID = Number(Java.type("java.lang.ProcessHandle").current().pid());
  // every running bridge registers here – one per SAP GUI JVM; the MCP server talks to all of them
  var regDir = dir.resolve("bridges");
  var regFile = regDir.resolve(MY_PID + ".json");
  var logFile = dir.resolve("bridge.log");
  var cfgFile = dir.resolve("config.json");

  // ---------------------------------------------------------------- helpers
  function readText(p) { return String(new JString(Files.readAllBytes(p), "UTF-8")); }
  function writeText(p, s, append) {
    var b = new JString(s).getBytes("UTF-8");
    if (append) Files.write(p, b, StandardOpenOption.CREATE, StandardOpenOption.APPEND);
    else Files.write(p, b);
  }
  function chmod600(p) {
    try { Files.setPosixFilePermissions(p, PosixFilePermissions.fromString("rw-------")); } catch (e) { }
  }
  function str(x) { return (x === null || x === undefined) ? "" : String(x); }
  function errText(e) {
    if (e && e.getMessage) { var m = e.getMessage(); return str(e.getClass().getSimpleName()) + (m ? ": " + m : ""); }
    return str(e);
  }
  function BridgeError(status, message) { this.status = status; this.message = message; }
  function fail(status, message) { throw new BridgeError(status, message); }

  function loadConfig() {
    var cfg = { allowedSystems: [], readOnly: false };   // allowedSystems must be configured
    try {
      if (Files.exists(cfgFile)) {
        var c = JSON.parse(readText(cfgFile));
        for (var k in c) cfg[k] = c[k];
      }
    } catch (e) { audit({ event: "config-error", error: errText(e) }); }
    return cfg;
  }

  function audit(rec) {
    try {
      rec.ts = new Date().toISOString();
      writeText(logFile, JSON.stringify(rec) + "\n", true);
      chmod600(logFile);
    } catch (e) { }
  }

  // iterate GuiCollection / java.util.List / Java array / JS array / "a,b" string
  function toList(x) {
    var r = [], i;
    if (x === null || x === undefined) return r;
    if (typeof x === "string") return x === "" ? r : x.split(",");
    if (Array.isArray(x)) return x;
    try { if (typeof x.getLength === "function") { var n = x.getLength(); for (i = 0; i < n; i++) r.push(x.elementAt(i)); return r; } } catch (e) { }
    try { if (typeof x.size === "function") { var s = x.size(); for (i = 0; i < s; i++) r.push(x.get(i)); return r; } } catch (e) { }
    try { if (Java.isJavaObject(x) && x.getClass().isArray()) { var a = Java.from(x); return a; } } catch (e) { }
    if (typeof x.length === "number") { for (i = 0; i < x.length; i++) r.push(x[i]); return r; }
    return [x];
  }

  function tryCall(fn, dflt) { try { return fn(); } catch (e) { return dflt; } }

  // ---------------------------------------------------------- SAP GUI access
  var presetApp = (typeof application !== "undefined") ? application : null;
  // remember the GUI class loader while the preset object is valid
  var sapLoader = presetApp !== null ? presetApp.getClass().getClassLoader() : null;
  // started via /reload: no preset 'application' → reuse the loader stored by the first start
  if (sapLoader === null) sapLoader = System.getProperties().get(KEY_LOADER);
  if (sapLoader !== null) System.getProperties().put(KEY_LOADER, sapLoader);

  function getApp() {
    if (presetApp !== null) {
      try { presetApp.getConnections(); return presetApp; } catch (e) { presetApp = null; }
    }
    // the script scope may have been cleaned up – build a fresh wrapper like the interpreter does
    // (GuiApplicationWrapper(GuiApplication.currentApplication(), null)), via reflection on the GUI loader
    if (sapLoader === null) fail(503, "bridge was not started from SAP GUI (no 'application' object)");
    try {
      var OBJ = Java.type("java.lang.Object").class;
      var appCls = sapLoader.loadClass("com.sap.platin.base.application.GuiApplication");
      var wrapCls = sapLoader.loadClass("com.sap.platin.base.api.scripting.GuiApplicationWrapper");
      var guiApp = appCls.getMethod("currentApplication").invoke(null);
      var ctor = wrapCls.getConstructor(OBJ, OBJ);
      presetApp = ctor.newInstance(Java.to([guiApp, null], "java.lang.Object[]"));
    } catch (e) {
      fail(503, "cannot obtain SAP GUI application object: " + errText(e));
    }
    return presetApp;
  }

  function sessionPath(body) {
    var s = str(body.session);
    if (s === "") return "/app/con[0]/ses[0]";
    if (s.indexOf("/app/") === 0) return s;
    return "/app/" + s.replace(/^\/+/, "");
  }

  function getSession(body) {
    var app = getApp();
    var p = sessionPath(body);
    var ses = tryCall(function () { return app.findById(p); }, null);
    if (ses === null) fail(404, "session not found: " + p + " (use /status to list sessions)");
    if (typeof ses === "string") fail(403, ses);
    return ses;
  }

  function sessionInfo(ses) {
    var i = ses.getInfo();
    var r = {
      id: str(ses.getId()),
      system: str(i.getSystemName()), client: str(i.getClient()), user: str(i.getUser()),
      language: str(i.getLanguage()), transaction: str(i.getTransaction()),
      program: str(i.getProgram()), screen: Number(i.getScreenNumber()),
      appServer: str(i.getApplicationServer()), readOnly: !!i.isScriptingModeReadOnly()
    };
    return r;
  }

  // "SE16H SAPLSE16N/120 wnd[0] \"General Table Display\"" – where the session is right now
  function whereText(ses) {
    return tryCall(function () {
      var i = sessionInfo(ses);
      var w = ses.getActiveWindow();
      return i.transaction + " " + i.program + "/" + i.screen + " " + relId(w.getId()) + " " + JSON.stringify(str(w.getText()));
    }, "(unknown)");
  }

  // Screen guard: body.expect = {program?, screen?, window?, transaction?}. Checked on the bridge's
  // single request thread right before the action, so nothing can change the screen in between.
  function checkExpect(ses, body) {
    var x = body.expect;
    if (!x) return;
    var i = sessionInfo(ses);
    var win = tryCall(function () { return relId(ses.getActiveWindow().getId()); }, "wnd[0]");
    var bad = [];
    if (x.program !== undefined && str(x.program).toUpperCase() !== i.program.toUpperCase()) bad.push("program " + x.program + " ≠ " + i.program);
    if (x.screen !== undefined && Number(x.screen) !== i.screen) bad.push("screen " + x.screen + " ≠ " + i.screen);
    if (x.window !== undefined && str(x.window) !== win) bad.push("window " + x.window + " ≠ " + win);
    if (x.transaction !== undefined && str(x.transaction).toUpperCase() !== i.transaction.toUpperCase()) bad.push("transaction " + x.transaction + " ≠ " + i.transaction);
    if (bad.length) fail(409, "screen guard: " + bad.join(", ") + " – nothing was done. Session is on " + whereText(ses));
  }

  // Write gate: actions that save/post data. Returns a label ("press btn[11] \"Post\"") or null.
  var SAVE_WORDS = /^\s*(save|post|buchen|sichern|speichern|enregistrer|comptabiliser)\b/i;
  var SAVE_CODES = /^(=|\/)?(BU|SAVE|SICH|SPEI|POST|UPDA|\/11|11)$/i;
  // buttons that commit immediately (a "Close" button plus Yes committed without any save step);
  // "Cancel" (F12) is navigation and deliberately not in the list
  var COMMIT_WORDS = /^\s*(close|release|reverse|delete|freigeben|l(ö|oe)schen|stornieren|schlie(ss|ß)en|abschlie(ss|ß)en)\b/i;
  // question of a confirmation pop-up that leads to a write when answered with Yes
  var COMMIT_QUESTION = /\b(save|post|close|delete|reverse|release|create|cancel the|speichern|sichern|buchen|schlie(ss|ß)en|l(ö|oe)schen|stornieren|freigeben|anlegen|erstellen)\b/i;
  var YES_BUTTON = /(SPOP-OPTION1|BUTTON_1|BUTTON_YES)$/;
  // ALV function codes that write: &DATA_SAVE, &SAVE, &DELETE, &LOCAL&DELETE_ROW, &POST …
  var ALV_WRITE_CODES = /(SAVE|DELETE|DELE|POST|BUCH|SICH|RELEASE|REVERSE|STORNO)/i;
  // … except codes that only change the view ("Delete Filter" removes the filter, not data)
  var ALV_VIEW_CODES = /^&(DELETE_FILTER|DELETE_SORT)$/;

  // texts of the active modal window, or null when wnd[0] is active
  function popupTexts(ses) {
    var act = tryCall(function () { return relId(ses.getActiveWindow().getId()); }, "wnd[0]");
    if (act === "wnd[0]") return null;
    var res = screen(ses, { maxNodes: 200 });
    var p = res.popup || { title: "", texts: [] };
    return { window: act, title: p.title, text: (p.title + "\n" + p.texts.join("\n")).replace(/\s+/g, " ").trim() };
  }

  function isWriteLabel(t) { return SAVE_WORDS.test(t) || COMMIT_WORDS.test(t); }

  function writeIntent(ses, path, body) {
    if (path === "/vkey") {
      if (Number(body.vkey) === 11) return "vkey 11 (Ctrl+S)";
      // any other key: what it triggers on this screen (programs map e.g. F5 or Shift+F2 to Post);
      // Enter (sent all the time) only through its toolbar button, not the whole menu bar
      var vk = Number(body.vkey) | 0;
      var vwid = body.window ? str(body.window) : tryCall(function () { return relId(ses.getActiveWindow().getId()); }, "wnd[0]");
      var bound = vk === 0
        ? vkeyLabels(ses, vwid, 0, true)
        : vkeyLabels(ses, vwid, vk, false);
      for (var bi = 0; bi < bound.length; bi++)
        if (isWriteLabel(bound[bi].text) || isWriteLabel(bound[bi].tooltip))
          return "vkey " + vk + " = " + bound[bi].id + " " + JSON.stringify(bound[bi].text || bound[bi].tooltip);
      if (Number(body.vkey) === 0) {   // Enter with a save code typed into the OK-code field
        var ok = str(tryCall(function () { return ses.findById("wnd[0]/tbar[0]/okcd").getText(); }, "")).trim();
        if (ok !== "" && SAVE_CODES.test(ok)) return "Enter with OK-code " + ok;
        // Enter on a confirmation pop-up triggers its default answer (usually Yes)
        var pt = popupTexts(ses);
        if (pt !== null && (!body.window || body.window === pt.window) && COMMIT_QUESTION.test(pt.text))
          return "Enter on pop-up " + JSON.stringify(pt.text.substring(0, 120));
      }
    }
    if (path === "/html" && !isHtmlRead(path, body))   // set too: onclick/onchange of a field may submit
      return "HTML " + body.action + " " + JSON.stringify(str(body.key || body.text || body.selector));
    if (path === "/command" && SAVE_CODES.test(str(body.command).trim())) return "OK-code " + str(body.command).trim();
    // ALV toolbar buttons and toolbar menu entries (function codes like &DATA_SAVE, &DELETE)
    if (path === "/grid_action" && /^(pressToolbar|pressToolbarContext|selectToolbarMenuItem)$/.test(str(body.action))) {
      var code = str(body.action === "selectToolbarMenuItem" ? body.menuItem : (body.menuItem || body.button));
      var g = tryCall(function () { return findEl(ses, body.id); }, null);
      var tbb = g === null ? null : tryCall(function () { return gridToolbarButton(g, str(body.button)); }, null);
      var label = tbb === null ? "" : (tbb.text || tbb.tooltip);
      if (ALV_VIEW_CODES.test(code)) return null;
      if (ALV_WRITE_CODES.test(code) || SAVE_WORDS.test(label) || COMMIT_WORDS.test(label) ||
          (tbb !== null && (SAVE_WORDS.test(tbb.tooltip) || COMMIT_WORDS.test(tbb.tooltip))))
        return "ALV toolbar " + code + (label ? " " + JSON.stringify(label) : "");
    }
    if (path === "/press") {
      var el = tryCall(function () { return findEl(ses, body.id); }, null);
      if (el === null) return null;
      if (str(body.button) !== "" && str(el.getClass().getSimpleName()) === "SapToolBarWrapper") {
        var tbt = tryCall(function () { return toolbarButton(el, str(body.button)); }, null);
        var tcode = str(body.menuItem) !== "" ? str(body.menuItem) : str(body.button);
        var tlabel = tbt === null ? "" : (tbt.text || tbt.tooltip);
        if (!ALV_VIEW_CODES.test(tcode) && (ALV_WRITE_CODES.test(tcode) || (tbt !== null && (isWriteLabel(tbt.text) || isWriteLabel(tbt.tooltip)))))
          return "toolbar " + tcode + (tlabel ? " " + JSON.stringify(tlabel) : "");
        return null;
      }
      var id = relId(el.getId());
      var txt = str(tryCall(function () { return el.getText(); }, "")).trim();
      var tip = str(tryCall(function () { return el.getTooltip(); }, "")).trim();
      // bound to Ctrl+S (accelerator = vkey 11): Save in any logon language, also as a menu entry
      var accSo = scriptObject(el);
      var acc = accSo === null ? -1 : Number(tryCall(function () { return accSo.getAccelerator(); }, -1));
      if (acc === 11) return "press " + id + " " + JSON.stringify(txt || tip) + " (Ctrl+S)";
      if (/\/tbar\[0\]\/btn\[11\]$/.test(id) || SAVE_WORDS.test(txt) || SAVE_WORDS.test(tip) ||
          COMMIT_WORDS.test(txt) || COMMIT_WORDS.test(tip))
        return "press " + id + " " + JSON.stringify(txt || tip);
      // Yes in a confirmation pop-up whose question leads to a write ("Do you want to close …?")
      if (/^wnd\[[1-9]\]\//.test(id) && (YES_BUTTON.test(id) || /^\s*(yes|ja|oui)\s*$/i.test(txt))) {
        var q = popupTexts(ses);
        if (q !== null && COMMIT_QUESTION.test(q.text))
          return "answer " + JSON.stringify(txt || tip) + " to pop-up " + JSON.stringify(q.text.substring(0, 120));
      }
    }
    return null;
  }

  // config and audit record of the request being processed (requests run one at a time), so that
  // actions can apply the write gate once they know what they would do (context menu entries)
  var curReq = { cfg: {}, rec: {} };
  function isHtmlRead(path, body) { return path === "/html" && str(body.action) === "read"; }
  // request body as written to the log: no passwords; HTML field values never, the page decides what they are
  function auditBody(path, body) {
    var r = {};
    for (var k in body) r[k] = k === "value" && (path === "/html" || /pass/i.test(str(body.id))) ? "***" : body[k];
    return r;
  }
  function checkWrite(ses, cfg, path, body, rec) {
    curReq = { cfg: cfg, rec: rec };
    var w = writeIntent(ses, path, body);
    if (w === null) return;
    gateWrite(ses, w, body);
  }

  function gateWrite(ses, w, body) {
    var cfg = curReq.cfg;
    curReq.rec.writeAction = w;
    if (cfg.confirmWrites === false) return;
    if (!body.confirm)
      fail(428, "write gate: " + w + " saves data – nothing was done. Ask the user, then repeat with confirm: true " +
        "and expect (the current screen). Session is on " + whereText(ses));
    if (!body.expect)
      fail(428, "write gate: " + w + " is confirmed but has no expect – a confirmed write must name the screen it " +
        "is meant for. Nothing was done. Session is on " + whereText(ses));
  }

  // Modal guard: while a pop-up (wnd[n], n ≥ 1) is active, actions on elements of a window below it
  // are refused – e.g. a grid double-click in wnd[0] behind an open "Sort Order" pop-up stacked a
  // third window on top. Answer or close the pop-up first.
  var ELEMENT_OPS = { "/text_set": 1, "/text": 0, "/set": 1, "/press": 1, "/grid_action": 1, "/tree_action": 1, "/grid": 0, "/table": 0, "/tree": 0, "/html": 1 };
  function checkModal(ses, path, body) {
    if (!ELEMENT_OPS[path] || !body.id || isHtmlRead(path, body)) return;
    var act = tryCall(function () { return relId(ses.getActiveWindow().getId()); }, "wnd[0]");
    var am = /^wnd\[(\d+)\]/.exec(act), em = /^(?:\/app\/con\[\d+\]\/ses\[\d+\]\/)?wnd\[(\d+)\]/.exec(str(body.id));
    if (am && em && Number(em[1]) < Number(am[1]))
      fail(409, "pop-up " + act + " " + JSON.stringify(str(tryCall(function () { return ses.getActiveWindow().getText(); }, ""))) +
        " is open – answer or close it first (element " + body.id + " is in a window behind it). Nothing was done.");
  }

  function checkAllowed(ses, cfg, isWrite) {
    var inf = sessionInfo(ses);
    var key = inf.system + "/" + inf.client;
    var allowed = toList(cfg.allowedSystems);
    if (allowed.length === 0)
      fail(403, "no allowedSystems configured – add e.g. {\"allowedSystems\": [\"" + key + "\"]} to " + cfgFile + " (use [\"*\"] to allow every system)");
    if (allowed.indexOf(key) < 0 && allowed.indexOf("*") < 0)
      fail(403, "system " + key + " not in allowedSystems " + JSON.stringify(allowed));
    if (isWrite && cfg.readOnly) fail(403, "bridge is in readOnly mode");
    if (isWrite && inf.readOnly) fail(403, "SAP scripting is read-only for this session");
    return inf;
  }

  function relId(id) { return str(id).replace(/^\/app\/con\[\d+\]\/ses\[\d+\]\//, ""); }

  function findEl(ses, id) {
    id = str(id);
    if (id === "") fail(400, "missing 'id'");
    var el = tryCall(function () { return ses.findById(id.replace(/^\/app\/con\[\d+\]\/ses\[\d+\]\//, "")); }, null);
    if (el === null) fail(404, "element not found: " + id);
    return el;
  }

  function statusBar(ses, wndId) {
    var sb = tryCall(function () { return ses.findById((wndId || "wnd[0]") + "/sbar"); }, null);
    if (sb === null && wndId) sb = tryCall(function () { return ses.findById("wnd[0]/sbar"); }, null);
    if (sb === null) return null;
    return {
      type: str(tryCall(function () { return sb.getMessageType(); }, "")),
      text: str(tryCall(function () { return sb.getText(); }, "")),
      id: str(tryCall(function () { return sb.getMessageId(); }, "")),
      number: str(tryCall(function () { return sb.getMessageNumber(); }, ""))
    };
  }

  // underlying GUI control object of a scripting wrapper (field mScriptObject), or null
  function scriptObject(w) {
    return tryCall(function () {
      var cls = w.getClass();
      while (cls !== null) {
        try {
          var f = cls.getDeclaredField("mScriptObject");
          f.setAccessible(true);
          return f.get(w);
        } catch (e) { cls = cls.getSuperclass(); }
      }
      return null;
    }, null);
  }

  function privateField(obj, name) {
    var cls = obj.getClass();
    while (cls !== null) {
      try { var f = cls.getDeclaredField(name); f.setAccessible(true); return f.get(obj); }
      catch (e) { cls = cls.getSuperclass(); }
    }
    return null;
  }

  function squash(s) { return str(s).replace(/ /g, " ").replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim(); }

  // Rendered text of an HTML viewer (SapBrowserWrapper → SapBrowser.mBrowser = JxBrowser Browser).
  // The scripting API has no read access; SPO1 confirmation pop-ups put their question here.
  // JxBrowser implementation classes are not public → call through the public interfaces
  // (reflection, classes from the GUI class loader). Returns {text} or {error: "<step>: …"}.
  var jx = null;
  function jxMethods(loader) {
    if (jx !== null) return jx;
    var B = loader.loadClass("com.teamdev.jxbrowser.browser.Browser");
    var F = loader.loadClass("com.teamdev.jxbrowser.frame.Frame");
    jx = { mainFrame: B.getMethod("mainFrame"), text: F.getMethod("text"), children: F.getMethod("children"), frame: F };
    return jx;
  }
  function htmlText(shell) {
    var step = "scriptObject";
    try {
      var sb = scriptObject(shell);
      if (sb === null) return { error: "no mScriptObject on " + shell.getClass().getName() };
      // the wrapper's script object is the CET GuiShell; the SapBrowser bean is its mJavaObject
      step = "shell.getObject";
      var bean = privateField(sb, "mJavaObject");
      if (bean !== null) sb = bean;
      step = "mBrowser";
      var br = privateField(sb, "mBrowser");
      if (br === null) return { error: "no field mBrowser on " + sb.getClass().getName() };
      step = "interfaces";
      var m = jxMethods(sb.getClass().getClassLoader());
      var parts = [], seen = 0;
      function walkFrame(fr, depth) {
        if (fr === null || depth > 4 || seen++ > 20) return;
        step = "frame.text";
        var t = squash(m.text.invoke(fr));
        if (t !== "") parts.push(t);
        step = "frame.children";
        var kids = toList(m.children.invoke(fr));
        for (var i = 0; i < kids.length; i++) walkFrame(kids[i], depth + 1);
      }
      step = "mainFrame";
      var main = m.mainFrame.invoke(br);
      walkFrame(main.isPresent() ? main.get() : null, 0);
      return { text: parts.join("\n") };
    } catch (e) {
      var c = e;
      try { while (c.getCause && c.getCause() !== null) c = c.getCause(); } catch (e2) { }
      return { error: step + ": " + errText(c) };
    }
  }

  var INPUT_TYPES = { GuiTextField: 1, GuiCTextField: 1, GuiPasswordField: 1, GuiOKCodeField: 1, GuiComboBox: 1, GuiCheckBox: 1, GuiRadioButton: 1 };
  var SKIP_SUBTREE = { GuiMenuBar: 1 };

  function describeNode(n) {
    var type = str(tryCall(function () { return n.getType(); }, "?"));
    var d = { id: relId(n.getId()), type: type };
    var t = tryCall(function () { return n.getText(); }, null);
    if (t !== null && str(t) !== "") d.text = str(t);
    var tip = tryCall(function () { return n.getTooltip(); }, null);
    if (tip !== null && str(tip) !== "" && str(tip) !== d.text) d.tooltip = str(tip);
    if (INPUT_TYPES[type]) {
      d.changeable = !!tryCall(function () { return n.isChangeable(); }, false);
      if (type === "GuiCheckBox" || type === "GuiRadioButton") d.selected = !!tryCall(function () { return n.isSelected(); }, false);
      if (type === "GuiComboBox") d.key = str(tryCall(function () { return n.getKey(); }, ""));
      if (tryCall(function () { return n.isRequired(); }, false)) d.required = true;
    }
    if (type === "GuiShell") {
      d.control = str(n.getClass().getSimpleName());
      var st = tryCall(function () { return n.getSubtype(); }, null);
      if (st !== null) d.subtype = str(st);
      if (d.control === "SapBrowserWrapper") {
        var hr = htmlText(n);
        if (hr.error) d.htmlError = hr.error;
        else if (hr.text) d.html = hr.text.length > 1500 ? hr.text.substring(0, 1500) + " …" : hr.text;
      }
      if (EDITORS[d.control]) {                       // never the whole source in a screen summary
        var et = str(tryCall(function () { return n.getText(); }, ""));
        delete d.text;
        d.lineCount = splitLines(et).length;
        if (editorModified(n)) d.modified = true;
        var ch = editorChangeable(n);
        if (ch !== null) d.changeable = ch;
      }
      if (d.control === "SapToolBarWrapper") d.buttons = toolbarButtons(n);
      if (d.control === "SapInputFieldWrapper" || d.control === "SapComboBoxWrapper") {
        var lt = str(tryCall(function () { return n.getLabelText(); }, "")).trim();
        if (lt !== "") d.label = lt;
        if (d.control === "SapComboBoxWrapper") d.key = str(tryCall(function () { return n.getSelected(); }, ""));
      }
      if (d.control === "SapGridWrapper") {
        d.rowCount = tryCall(function () { return Number(n.getRowCount()); }, undefined);
        d.title = tryCall(function () { return str(n.getTitle()); }, undefined);
      }
    }
    if (type === "GuiTableControl") d.rowCount = tryCall(function () { return Number(n.getRowCount()); }, undefined);
    return d;
  }

  function walkWindow(win, opts, outArr) {
    var count = { n: 0 };
    function walk(node, depth) {
      if (count.n >= opts.maxNodes) return;
      var d = describeNode(node);
      // skip pure layout containers without text to keep output small
      var isLayout = /^(GuiUserArea|GuiSimpleContainer|GuiScrollContainer|GuiContainerShell|GuiSplitterShell|GuiCustomControl|GuiDockShell|GuiTitleBar)$/.test(d.type);
      if (!isLayout || d.text) { outArr.push(d); count.n++; }
      if (!opts.includeMenus && SKIP_SUBTREE[d.type]) return;
      if (d.type === "GuiShell" || d.type === "GuiTableControl") return; // read via /grid /tree
      var kids = tryCall(function () { return node.getChildren(); }, null);
      if (kids === null) return;
      var list = toList(kids);
      for (var i = 0; i < list.length; i++) walk(list[i], depth + 1);
    }
    walk(win, 0);
    return count.n >= opts.maxNodes;
  }

  function screen(ses, body) {
    var opts = { includeMenus: !!body.includeMenus, maxNodes: body.maxNodes ? Number(body.maxNodes) : 400 };
    var res = { session: sessionInfo(ses), windows: [], elements: [] };
    var active = tryCall(function () { return relId(ses.getActiveWindow().getId()); }, "wnd[0]");
    res.activeWindow = active;
    for (var w = 0; w < 10; w++) {
      var win = tryCall(function () { return ses.findById("wnd[" + w + "]"); }, null);
      if (win === null) continue;
      res.windows.push({ id: "wnd[" + w + "]", type: str(win.getType()), title: str(tryCall(function () { return win.getText(); }, "")) });
    }
    var activeWin = ses.findById(active);
    res.truncated = walkWindow(activeWin, opts, res.elements);
    res.statusBar = statusBar(ses, active);
    if (active !== "wnd[0]") res.popup = popupSummary(activeWin, res.elements);
    return res;
  }

  // What a modal window says and which answers it offers. Texts come from HTML viewers (SPO1),
  // read-only text fields (MESSTXT1.., SPOP-TEXTLINE..), labels and text edits; buttons with ids.
  function popupSummary(win, elements) {
    var texts = [], buttons = [];
    for (var i = 0; i < elements.length; i++) {
      var e = elements[i];
      if (e.html) texts.push(e.html);
      else if ((e.type === "GuiTextField" || e.type === "GuiCTextField") && e.changeable === false && e.text) texts.push(e.text);
      else if (e.type === "GuiLabel" && e.text) texts.push(e.text);
      else if (e.type === "GuiButton" && e.id.indexOf("/usr/") >= 0) buttons.push({ id: e.id, text: str(e.text || e.tooltip).trim() });
      else if (e.type === "GuiButton" && /\/tbar\[0\]\/btn\[\d+\]$/.test(e.id)) buttons.push({ id: e.id, text: str(e.tooltip || e.text).trim() });
    }
    return { title: str(tryCall(function () { return win.getText(); }, "")), texts: texts, buttons: buttons };
  }

  // ------------------------------------------------------------ classic lists
  // List output (WRITE lists, SE16, report output, SE03 tools …) is a flat set of GuiLabel /
  // text field / checkbox elements named lbl[col,row], txt[col,row], chk[col,row] in wnd[n]/usr.
  // /list returns them grouped by row with column positions; the MCP side builds a table.
  // The usr area's vertical scrollbar tells whether more pages follow (PageDown = vkey 82).
  var LIST_CELL = /^(lbl|txt|ctxt|chk|rad|btn|cmb|pwd)\[(\d+),(\d+)\]$/;
  function opList(ses, body) {
    var wid = body.window ? str(body.window) : tryCall(function () { return relId(ses.getActiveWindow().getId()); }, "wnd[0]");
    var usr = findEl(ses, wid + "/usr");
    // the cells sit under the ListContainer (lcnt), which does not appear in their ids → walk descendants
    var kids = [];
    (function collect(node, depth) {
      if (depth > 4 || kids.length > 20000) return;
      var ch = toList(tryCall(function () { return node.getChildren(); }, null));
      for (var c = 0; c < ch.length; c++) {
        kids.push(ch[c]);
        var t = str(tryCall(function () { return ch[c].getType(); }, ""));
        if (/Container|UserArea|SimpleContainer|ListContainer/.test(t)) collect(ch[c], depth + 1);
      }
    })(usr, 0);
    var rows = {}, cells = 0;
    for (var i = 0; i < kids.length; i++) {
      var k = kids[i];
      var name = str(tryCall(function () { return k.getName(); }, ""));
      var id = relId(str(tryCall(function () { return k.getId(); }, "")));
      var m = LIST_CELL.exec(id.substring(id.lastIndexOf("/") + 1));
      if (!m) continue;
      var type = str(tryCall(function () { return k.getType(); }, ""));
      var text;
      if (type === "GuiCheckBox" || type === "GuiRadioButton") text = tryCall(function () { return k.isSelected(); }, false) ? "[x]" : "[ ]";
      else text = str(tryCall(function () { return k.getText(); }, ""));
      if (text.trim() === "") continue;
      var r = Number(m[3]);
      if (!rows[r]) rows[r] = [];
      rows[r].push({ col: Number(m[2]), text: text.replace(/\s+$/, ""), type: type.replace(/^Gui/, ""), id: id,
        editable: (type === "GuiTextField" || type === "GuiCTextField" || type === "GuiCheckBox") ? !!tryCall(function () { return k.isChangeable(); }, false) : undefined });
      cells++;
    }
    var out = [];
    for (var rk in rows) { rows[rk].sort(function (a, b) { return a.col - b.col; }); out.push({ row: Number(rk), cells: rows[rk] }); }
    out.sort(function (a, b) { return a.row - b.row; });
    var sb = tryCall(function () { return usr.getVerticalScrollbar(); }, null);
    var scroll = sb === null ? null : {
      position: Number(tryCall(function () { return sb.getPosition(); }, -1)),
      maximum: Number(tryCall(function () { return sb.getMaximum(); }, -1)),
      pageSize: Number(tryCall(function () { return sb.getPageSize(); }, -1))
    };
    return { window: wid, title: str(tryCall(function () { return ses.findById(wid).getText(); }, "")),
      cells: cells, rows: out, scrollbar: scroll, session: sessionInfo(ses) };
  }

  // ------------------------------------------------------------ HTML viewer actions
  // Runs inside the page (sent as source text, so it must not use anything of the bridge). ES5.
  function pageAction(o) {
    var MAX = 60, i, all, list = [], out;
    function text(e) { return String(e.innerText || e.textContent || "").replace(/\s+/g, " ").trim(); }
    function visible(e) { var b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0; }
    function info(e) {
      var b = e.getBoundingClientRect(), d = { tag: e.tagName.toLowerCase() };
      if (e.id) d.id = e.id;
      if (typeof e.className === "string" && e.className) d.cls = e.className;
      if (e.name) d.name = e.name;
      if (e.type) d.type = e.type;
      if (e.type === "checkbox" || e.type === "radio") d.checked = e.checked;
      if (e.type === "password") d.value = "***";
      else if (typeof e.value === "string" && e.value !== "") d.value = e.value.substring(0, 500);
      if (e.disabled) d.disabled = true;
      if (!visible(e)) d.hidden = true;
      d.text = text(e).substring(0, 120);
      d.rect = [b.left, b.top, b.width, b.height].map(Math.round);
      return d;
    }
    function fire(e, name) {
      var ev = document.createEvent("HTMLEvents");
      ev.initEvent(name, true, true);
      e.dispatchEvent(ev);
    }
    // a selector on value could guess a prefilled password letter by letter
    all = document.querySelectorAll("input[type=password][value]");
    if (all.length > 0 && /value|\\/i.test(o.selector || ""))
      return JSON.stringify({ error: "the page has a password field - selectors on value are refused, use text" });
    if (o.action === "key" && !o.selector && o.text === undefined) list = [document.activeElement || document.body];
    else {
      try { all = document.querySelectorAll(o.selector || "a,button,input,select,textarea"); }
      catch (e) { return JSON.stringify({ error: "invalid selector: " + o.selector }); }
      for (i = 0; i < all.length; i++)
        if (o.text === undefined || text(all[i]) === o.text || (all[i].type === "submit" && all[i].value === o.text)) list.push(all[i]);
      if (o.action !== "read" && !o.hidden) list = list.filter(visible);
    }
    out = { found: list.length };
    if (o.action === "read") {
      out.elements = list.slice(0, MAX).map(info);
      if (document.activeElement) out.focus = info(document.activeElement);
      if (window.frames.length > 0) out.childFrames = window.frames.length;
      out.scroll = [window.pageXOffset, window.pageYOffset, window.innerWidth, window.innerHeight].map(Math.round);
      return JSON.stringify(out);
    }
    if (list.length === 0) return JSON.stringify(out);
    if (list.length > 1 && o.nth === undefined) {
      out.error = "ambiguous: " + list.length + " elements match - pass nth (from 0) or a closer selector";
      out.elements = list.slice(0, 10).map(info);
      return JSON.stringify(out);
    }
    var el = list[o.nth || 0];
    if (!el) { out.error = "no match number " + o.nth; return JSON.stringify(out); }
    out.element = info(el);
    if (el.type === "password") { out.error = "password fields are refused"; return JSON.stringify(out); }
    if (el.disabled || (el.matches && el.matches(":disabled"))) { out.error = "element is disabled"; return JSON.stringify(out); }
    var box = el.type === "checkbox" || el.type === "radio";
    if (o.action === "set" && (o.checked !== undefined ? !box : box || !/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) ||
        /^(submit|button|image|reset|file|hidden)$/.test(el.type))) {
      out.error = "set needs a checkbox or radio button (checked) or a field (value)";
      return JSON.stringify(out);
    }
    if (o.action === "click" && typeof el.click !== "function") { out.error = "element cannot be clicked"; return JSON.stringify(out); }
    if (o.action === "set") {
      if (el.readOnly) { out.error = "field is read-only"; return JSON.stringify(out); }
      el.focus();
      if (o.checked !== undefined) { if (el.checked !== o.checked) el.click(); }
      else { el.value = o.value; fire(el, "input"); fire(el, "change"); }
      out.element = info(el);
    } else {
      // later, so that this script has returned before the page leaves (the GUI handles SAP events itself)
      setTimeout(function () {
        if (o.action === "click") {   // like the mouse: the old field loses the focus in any case
          if (document.activeElement && document.activeElement !== el) document.activeElement.blur();
          if (el.focus) el.focus();
          el.click();
          return;
        }
        ["keydown", "keypress", "keyup"].forEach(function (n) {
          el.dispatchEvent(new KeyboardEvent(n, { key: o.key, bubbles: true, cancelable: true }));
        });
      }, 0);
    }
    out.done = true;
    return JSON.stringify(out);
  }

  // Keys are script events: page hotkeys see them, the browser's own reaction (Enter in a field
  // submits, Tab moves on) does not happen.
  function opHtml(ses, body) {
    var act = str(body.action);
    if (!/^(read|set|click|key)$/.test(act)) fail(400, "action must be read, set, click or key");
    var el = findEl(ses, body.id);
    if (str(el.getClass().getSimpleName()) !== "SapBrowserWrapper") fail(400, "not an HTML viewer: " + relId(el.getId()));
    var o = { action: act };
    ["selector", "text", "value", "key"].forEach(function (k) { if (body[k] !== undefined) o[k] = str(body[k]); });
    if (body.nth !== undefined) {
      if (typeof body.nth !== "number" || body.nth < 0 || body.nth % 1 !== 0) fail(400, "nth must be a whole number from 0");
      o.nth = body.nth;
    }
    if (body.hidden) o.hidden = true;   // entries of menus that open on hover
    if (body.checked !== undefined) o.checked = !!body.checked;
    if (act === "set" && o.value === undefined && o.checked === undefined) fail(400, "set needs value or checked");
    if (act === "key" && !o.key) fail(400, "key needs key, e.g. \"Enter\"");
    if ((act === "set" || act === "click") && !o.selector && o.text === undefined) fail(400, act + " needs selector or text");
    var js = "(" + pageAction.toString() + ")(" +
      JSON.stringify(o).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029") + ")";
    var sb = scriptObject(el);
    var bean = sb === null ? null : privateField(sb, "mJavaObject");
    var br = sb === null ? null : privateField(bean !== null ? bean : sb, "mBrowser");
    if (br === null) fail(500, "no browser behind " + relId(el.getId()));
    var res;
    try {
      var m = jxMethods((bean !== null ? bean : sb).getClass().getClassLoader());
      var main = m.mainFrame.invoke(br);
      if (!main.isPresent()) fail(409, "the page is not loaded yet");
      res = JSON.parse(str(m.frame.getMethod("executeJavaScript", JString.class).invoke(main.get(), js)));
    } catch (e) {
      if (e instanceof BridgeError) throw e;
      var c = e;
      try { while (c.getCause && c.getCause() !== null) c = c.getCause(); } catch (e2) { }
      fail(500, "HTML " + act + ": " + errText(c));
    }
    if (res.error) fail(409, res.error + (res.elements ? " " + JSON.stringify(res.elements) : ""));
    if (act !== "read" && !res.done) fail(404, "no visible element matches " + JSON.stringify({ selector: o.selector, text: o.text }));
    return res;
  }

  // ------------------------------------------------------------ screenshot
  // GuiFrameWindow.HardCopy(name, format) writes only into the session's temp/work dir and registers the
  // file for cleanup at session end → copy it to ~/.sapgui-java-mcp/screenshots/ (mode 600, last 20 kept).
  var SHOT_DIR = dir.resolve("screenshots");
  var PNG = 2;   // GuiFrameWindow.BitmapFormat: bmp, jpg, png, gif, tiff
  function opScreenshot(ses, body) {
    var wid = body.window ? str(body.window) : tryCall(function () { return relId(ses.getActiveWindow().getId()); }, "wnd[0]");
    var win = findEl(ses, wid);
    var stamp = new Date().toISOString().replace(/[:.]/g, "-");
    var sesShort = str(ses.getId()).replace(/^\/app\//, "").replace(/[^A-Za-z0-9]+/g, "_").replace(/_$/, "");
    var name = "sapgui-mcp-" + stamp + ".png";
    var src = str(win.HardCopy(name, Java.to([PNG], "int[]")));
    if (src === "") fail(500, "HardCopy returned no file");
    // HardCopy may hand the file over before it is written (seen on a virtual display) – wait ≤ 5 s
    for (var w = 0; w < 50 && !Files.exists(Paths.get(src)); w++) Java.type("java.lang.Thread").sleep(100);
    if (!Files.exists(Paths.get(src))) fail(500, "HardCopy did not write " + src);
    Files.createDirectories(SHOT_DIR);
    try { Files.setPosixFilePermissions(SHOT_DIR, PosixFilePermissions.fromString("rwx------")); } catch (e) { }
    var dest = SHOT_DIR.resolve(sesShort + "_" + wid.replace(/[^A-Za-z0-9]+/g, "") + "_" + stamp + ".png");
    try { Files.copy(Paths.get(src), dest, Java.type("java.nio.file.StandardCopyOption").REPLACE_EXISTING); }
    catch (e) { fail(500, "copying the screenshot failed: " + errText(e) + " (HardCopy wrote " + src + ", exists: " + Files.exists(Paths.get(src)) + ")"); }
    chmod600(dest);
    tryCall(function () { Files.deleteIfExists(Paths.get(src)); return 0; }, 0);
    // keep the newest 20 – by modification time: names start with the session, so sorting by name
    // deleted a fresh ses[0] shot whenever 20 shots of a higher session existed
    var all = toList(tryCall(function () {
      var shots = Java.from(Files.list(SHOT_DIR).filter(function (x) { return /\.png$/.test(str(x.getFileName())); }).toArray());
      var mtime = function (x) { return tryCall(function () { return Number(Files.getLastModifiedTime(x).toMillis()); }, 0); };
      return shots.sort(function (a, b) { return a.equals(dest) ? 1 : b.equals(dest) ? -1 : mtime(a) - mtime(b); });
    }, []));
    for (var i = 0; i < all.length - 20; i++) tryCall(function () { Files.deleteIfExists(all[i]); return 0; }, 0);
    var img = tryCall(function () { return Java.type("javax.imageio.ImageIO").read(dest.toFile()); }, null);
    return {
      ok: true, path: str(dest), window: wid, title: str(tryCall(function () { return win.getText(); }, "")),
      width: img === null ? null : Number(img.getWidth()), height: img === null ? null : Number(img.getHeight()),
      bytes: Number(Files.size(dest)), session: sessionInfo(ses)
    };
  }

  // ------------------------------------------------------- agent sessions
  function agentSet() {
    var set = System.getProperties().get(KEY_AGENT);
    if (set === null) { set = new (Java.type("java.util.concurrent.ConcurrentSkipListSet"))(); System.getProperties().put(KEY_AGENT, set); }
    return set;
  }
  function allSessionIds() {
    var ids = [];
    var cons = toList(getApp().getConnections());
    for (var c = 0; c < cons.length; c++) {
      var sess = toList(tryCall(function () { return cons[c].getSessions(); }, null));
      for (var s2 = 0; s2 < sess.length; s2++) if (typeof sess[s2] !== "string") ids.push(str(sess[s2].getId()));
    }
    return ids;
  }

  // open a new session in the connection of the base session (default con[0]/ses[0])
  function opSessionOpen(body) {
    var base = getSession(body);
    var before = allSessionIds();
    base.createSession();
    var Thread = Java.type("java.lang.Thread");
    for (var w = 0; w < 50; w++) {          // up to ~5 s
      Thread.sleep(100);
      var now = allSessionIds();
      for (var i = 0; i < now.length; i++) {
        if (before.indexOf(now[i]) >= 0) continue;
        agentSet().add(now[i]);
        var ses = getApp().findById(now[i]);
        return { ok: true, session: now[i].replace(/^\/app\//, ""), id: now[i], info: sessionInfo(ses) };
      }
    }
    fail(409, "no new session appeared within 5 s – session limit reached (rdisp/max_alt_modes, usually 6)?");
  }

  // close a session – only one the bridge opened itself, never a user session
  function opSessionClose(body) {
    var ses = getSession(body);
    var id = str(ses.getId());
    if (!agentSet().contains(id)) fail(403, "refusing to close " + id + ": not a session opened by the agent (user session)");
    var con = ses.getParent();
    con.closeSession(id);
    agentSet().remove(id);
    return { ok: true, closed: id.replace(/^\/app\//, "") };
  }

  // ----------------------------------------------------------- operations
  // drop agent session ids that no longer exist – SAP reuses ids, and a new user session must not
  // inherit the "agent" mark of a closed agent session
  function pruneAgentSet() {
    var live = {}, ids = tryCall(allSessionIds, null);
    if (ids === null) return;
    for (var i = 0; i < ids.length; i++) live[ids[i]] = 1;
    var it = agentSet().iterator();
    while (it.hasNext()) if (!live[str(it.next())]) it.remove();
  }

  function seenSystems() {
    var set = System.getProperties().get(KEY_SYSTEMS);
    if (set === null) { set = new (Java.type("java.util.concurrent.ConcurrentSkipListSet"))(); System.getProperties().put(KEY_SYSTEMS, set); }
    return set;
  }

  // Texts of SAP GUI's own Swing dialogs – e.g. "Connection closed / Error: auto logout (maximum user idle
  // time exceeded)" after the server ended the connection. Scripting does not see them; on a virtual
  // display nobody else does either.
  function guiDialogs() {
    var Dialog = Java.type("java.awt.Dialog"), Container = Java.type("java.awt.Container");
    var JLabel = Java.type("javax.swing.JLabel"), JText = Java.type("javax.swing.text.JTextComponent");
    var out = [];
    function collect(c, acc) {
      if (c instanceof JLabel || c instanceof JText) {
        var t = str(c.getText()).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
        if (t !== "") acc.push(t);
      }
      if (c instanceof Container) { var ch = c.getComponents(); for (var i = 0; i < ch.length; i++) collect(ch[i], acc); }
    }
    var ws = Java.type("java.awt.Window").getWindows();
    for (var i = 0; i < ws.length; i++) {
      var w = ws[i];
      if (!(w instanceof Dialog) || !w.isShowing()) continue;
      var acc = [];
      tryCall(function () { collect(w, acc); return 0; }, 0);
      if (acc.length) out.push({ title: str(w.getTitle()), text: acc.join(" / ") });
    }
    return out;
  }

  function opStatus() {
    pruneAgentSet();
    var app = getApp();
    var res = {
      bridge: BRIDGE_VERSION, pid: MY_PID, headless: HEADLESS,
      gui: app.getMajorVersion() + "." + app.getMinorVersion() + " rev " + app.getRevision() + " pl " + app.getPatchLevel(),
      connections: []
    };
    var cons = toList(app.getConnections());
    for (var c = 0; c < cons.length; c++) {
      var con = cons[c];
      var cd = {
        id: relId(con.getId()) || str(con.getId()),
        description: str(tryCall(function () { return con.getDescription(); }, "")),
        connectionString: str(tryCall(function () { return con.getConnectionString(); }, "")),
        disabledByServer: !!tryCall(function () { return con.isDisabledByServer(); }, true),
        sessions: []
      };
      if (!cd.disabledByServer) {
        var sess = toList(tryCall(function () { return con.getSessions(); }, null));
        for (var s = 0; s < sess.length; s++) {
          if (typeof sess[s] === "string") { cd.sessions.push({ error: sess[s] }); continue; }
          var si = tryCall(function () { return sessionInfo(sess[s]); }, { error: "session not readable" });
          if (si.id && agentSet().contains(si.id)) si.agent = true;
          if (si.user && si.system) seenSystems().add((si.system + "/" + si.client).toUpperCase());
          cd.sessions.push(si);
        }
      }
      res.connections.push(cd);
    }
    res.seenSystems = Java.from(seenSystems().toArray()).map(str);
    var dl = tryCall(guiDialogs, []);
    if (dl.length) res.dialogs = dl;
    return res;
  }

  function after(ses, body, res) {
    if (body.returnScreen === false) return res;
    res.screen = screen(ses, { maxNodes: body.maxNodes || 400, includeMenus: false });
    return res;
  }

  // ---- toolbar controls (SapToolBarWrapper: SE80, editors, newer transactions) – not the dynpro
  // toolbars tbar[0]/tbar[1]. Button ids are function codes; type Button, ButtonAndMenu, Menu,
  // CheckBox, Separator, Group …
  function toolbarButtons(tb) {
    var n = Number(tryCall(function () { return tb.getButtonCount(); }, 0)), out = [];
    for (var i = 0; i < n; i++) {
      var type = str(tryCall(function () { return tb.getButtonType(i); }, ""));
      var id = str(tryCall(function () { return tb.getButtonId(i); }, ""));
      if (id === "" || /separator/i.test(type)) continue;
      var b = { id: id, type: type,
        text: str(tryCall(function () { return tb.getButtonText(i); }, "")).trim(),
        tooltip: str(tryCall(function () { return tb.getButtonTooltip(i); }, "")).trim() };
      if (!tryCall(function () { return tb.getButtonEnabled(i); }, true)) b.disabled = true;
      if (/check/i.test(type) && tryCall(function () { return tb.getButtonChecked(i); }, false)) b.checked = true;
      out.push(b);
    }
    return out;
  }
  function toolbarButton(tb, id) {
    var bs = toolbarButtons(tb);
    for (var i = 0; i < bs.length; i++) if (bs[i].id === id) return bs[i];
    return null;
  }

  // combo box control entries: [{key, value}]
  function comboEntries(cb) {
    var out = [];
    var es = toList(tryCall(function () { return cb.getEntries(); }, null));
    for (var i = 0; i < es.length; i++) {
      var e = es[i];
      // each entry is a collection [key, text] (GuiCollectionWrapper)
      var kv = toList(e).map(function (x) { return str(x); });
      out.push({ key: kv[0] || "", value: (kv.length > 1 ? kv[1] : "").trim() });
    }
    return out;
  }

  // The logon pop-up "License Information for Multiple Logons" (SAPMSYST): option 1 "Continue with this
  // logon and end any other logons" would end the user's own sessions – never, whoever asks.
  function refuseEndOtherLogons(el) {
    if (/radMULTI_LOGON_OPT1$/.test(str(el.getId())))
      fail(403, "refusing to select \"end any other logons\" – it would end the user's own sessions; choose MULTI_LOGON_OPT2 (continue without ending them) or OPT3 (terminate this logon)");
  }

  function opSet(ses, body) {
    var el = findEl(ses, body.id);
    refuseEndOtherLogons(el);
    var type = str(el.getType());
    var v = body.value;
    var ctl = type === "GuiShell" ? str(el.getClass().getSimpleName()) : "";
    if (ctl === "SapInputFieldWrapper") {
      el.setText(str(v));
      if (body.submit) el.submit();                         // like Enter in the field (e.g. SE80 object name)
      return { ok: true, id: relId(el.getId()), type: ctl, value: body.submit ? str(v) : str(tryCall(function () { return el.getText(); }, "")), submitted: !!body.submit };
    }
    if (ctl === "SapComboBoxWrapper") {
      var es = comboEntries(el), want = str(v), key = null;
      for (var ci = 0; ci < es.length && key === null; ci++)
        if (body.by === "value" ? es[ci].value.trim().toLowerCase() === want.trim().toLowerCase() : es[ci].key === want) key = es[ci].key;
      if (key === null && es.length)
        fail(404, "combo box " + relId(el.getId()) + " has no entry " + (body.by === "value" ? "with text " : "with key ") + JSON.stringify(want) +
          " – entries: " + es.map(function (x) { return x.key + "=" + JSON.stringify(x.value); }).join(", "));
      el.setSelected(key === null ? want : key);
      el.selected();                                       // fire the selection event – setSelected alone only changes the display
      return { ok: true, id: relId(el.getId()), type: ctl, value: str(tryCall(function () { return el.getSelected(); }, "")) };
    }
    switch (type) {
      case "GuiCheckBox": el.setSelected(v === true || v === "true" || v === "X"); break;
      case "GuiRadioButton": el.select(); break;
      case "GuiComboBox": if (body.by === "value") el.setValue(str(v)); else el.setKey(str(v)); break;
      case "GuiTextField": case "GuiCTextField": case "GuiPasswordField": case "GuiOKCodeField":
        el.setText(str(v)); break;
      default: fail(400, "cannot set value on " + type + " (" + relId(el.getId()) + ")");
    }
    var back = type === "GuiPasswordField" ? "***" :
      tryCall(function () { return type === "GuiCheckBox" || type === "GuiRadioButton" ? el.isSelected() : str(el.getText()); }, null);
    return { ok: true, id: relId(el.getId()), type: type, value: back };
  }

  function opPress(ses, body) {
    var el = findEl(ses, body.id);
    refuseEndOtherLogons(el);
    var type = str(el.getType());
    if (type === "GuiShell" && str(el.getClass().getSimpleName()) === "SapToolBarWrapper") return pressToolbarControl(ses, el, body);
    switch (type) {
      case "GuiButton": el.press(); break;
      case "GuiTab": case "GuiMenu": case "GuiRadioButton": el.select(); break;
      // list output (lbl[col,row]) and fields: put the cursor there and double-click (F2) –
      // that is how classic lists (e.g. RSWBO052, SE03 tools) select a line
      case "GuiLabel": case "GuiTextField": case "GuiCTextField":
        el.setFocus();
        ses.findById(relId(el.getId()).replace(/^(wnd\[\d+\]).*$/, "$1")).sendVKey(2);
        type = type + " (focus + F2)";
        break;
      default: fail(400, "cannot press " + type + " (" + relId(el.getId()) + ") – use /grid or /tree for controls");
    }
    return after(ses, body, { ok: true, id: str(body.id), type: type });
  }

  // /press {id: toolbar control, button, menuItem?}: a button, or a menu button's entry. A menu button
  // without menuItem opens its menu and returns the entries (like a context menu).
  function pressToolbarControl(ses, tb, body) {
    var bid = str(body.button);
    if (bid === "") fail(400, "toolbar control " + relId(tb.getId()) + ": pass button (id from the screen's toolbar list)" +
      " – buttons: " + toolbarButtons(tb).map(function (b) { return b.id + "=" + JSON.stringify(b.text || b.tooltip); }).join(", "));
    var b = toolbarButton(tb, bid);
    if (b === null) fail(404, "toolbar " + relId(tb.getId()) + " has no button " + bid + " – buttons: " +
      toolbarButtons(tb).map(function (x) { return x.id + "=" + JSON.stringify(x.text || x.tooltip); }).join(", "));
    if (b.disabled) fail(409, "toolbar button " + bid + " is disabled");
    var res = { ok: true, id: relId(tb.getId()), type: "SapToolBarWrapper", button: bid };
    if (/menu/i.test(b.type) && (str(body.menuItem) !== "" || /^menu$/i.test(b.type))) {
      closeCtxMenu(tb);
      tb.pressContextButton(bid);
      var t = findEl(ses, body.id), items = null;
      for (var k = 0; k < 15 && (items = ctxMenuItems(t, false)) === null; k++) Java.type("java.lang.Thread").sleep(100);
      if (str(body.menuItem) === "") {
        // list the entries and close the menu again – the next call picks one (button + menuItem)
        if (items !== null) { res.contextMenu = items; res.menuHint = "sap_press with button " + bid + " and menuItem = code"; }
        else res.note = "menu of " + bid + " did not appear";
        closeCtxMenu(t);
      } else {
        var code = str(body.menuItem);
        if (items !== null) {                                // validate + gate with the entry's text
          try {
            var e = ctxMenuEntry(items, { menuItem: code });
            if (!ALV_VIEW_CODES.test(e.code) && (ALV_WRITE_CODES.test(e.code) || isWriteLabel(e.text)))
              gateWrite(ses, "toolbar menu " + e.code + " " + JSON.stringify(e.path), body);
          } catch (err) { closeCtxMenu(t); throw err; }
        }
        tb.selectMenuItem(code);
        res.menuItem = code;
      }
    } else tb.pressButton(bid);
    return after(ses, body, res);
  }

  // What a virtual key does on this screen: the front end does not know function codes (the server
  // maps menu entries and keys to them), but buttons and menu entries carry their key –
  // tbar[0]/tbar[1] buttons have id btn[<vkey>], menu entries (GuiMenu) and buttons know
  // getAccelerator() = vkey. Returns [{id, text, tooltip}] of everything bound to vkey in window wid.
  function vkeyLabels(ses, wid, vkey, buttonsOnly) {
    var out = [], seen = {};
    function add(el) {
      var id = relId(el.getId());
      if (seen[id]) return;
      seen[id] = 1;
      out.push({ id: id, text: str(tryCall(function () { return el.getText(); }, "")).trim(),
        tooltip: str(tryCall(function () { return el.getTooltip(); }, "")).trim() });
    }
    for (var t = 0; t <= 1; t++) {
      var b = tryCall(function () { return ses.findById(wid + "/tbar[" + t + "]/btn[" + vkey + "]"); }, null);
      if (b !== null) add(b);
    }
    var mbar = buttonsOnly ? null : tryCall(function () { return ses.findById(wid + "/mbar"); }, null);
    (function walk(node, depth) {
      if (node === null || depth > 4) return;
      var kids = toList(tryCall(function () { return node.getChildren(); }, null));
      for (var i = 0; i < kids.length; i++) {
        var k = kids[i];
        var so = scriptObject(k);
        var acc = so === null ? -1 : Number(tryCall(function () { return so.getAccelerator(); }, -1));
        if (acc === vkey) add(k);
        walk(k, depth + 1);
      }
    })(mbar, 0);
    return out;
  }

  function opVKey(ses, body) {
    if (body.debug && body.vkey !== undefined) {           // which buttons/menu entries the key triggers
      var wd = body.window ? str(body.window) : tryCall(function () { return relId(ses.getActiveWindow().getId()); }, "wnd[0]");
      return { ok: true, window: wd, vkey: Number(body.vkey), bound: vkeyLabels(ses, wd, Number(body.vkey)), sent: false };
    }
    if (body.vkey === undefined) fail(400, "missing 'vkey'");
    var wid = body.window ? str(body.window) : tryCall(function () { return relId(ses.getActiveWindow().getId()); }, "wnd[0]");
    var win = findEl(ses, wid);
    win.sendVKey(Number(body.vkey) | 0);
    return after(ses, body, { ok: true, window: wid, vkey: Number(body.vkey) });
  }

  function opTcode(ses, body) {
    var t = str(body.tcode).replace(/^\/[nNoO]/, "");
    if (t === "") fail(400, "missing 'tcode'");
    ses.startTransaction(t);
    return after(ses, body, { ok: true, tcode: t });
  }

  function opCommand(ses, body) {
    if (str(body.command) === "") fail(400, "missing 'command'");
    ses.sendCommand(str(body.command));
    return after(ses, body, { ok: true, command: str(body.command) });
  }

  function opGrid(ses, body) {
    var g = findEl(ses, body.id);
    if (str(g.getClass().getSimpleName()) !== "SapGridWrapper") fail(400, "not an ALV grid: " + relId(g.getId()) + " (" + g.getClass().getSimpleName() + ")");
    var rowCount = Number(g.getRowCount());
    var first = body.firstRow ? Number(body.firstRow) : 0;
    var max = body.maxRows ? Math.min(Number(body.maxRows), 500) : 50;
    var cols = body.columns ? toList(body.columns) : toList(g.getColumnOrder());
    var colInfo = [];
    for (var c = 0; c < cols.length; c++) {
      var name = str(cols[c]);
      colInfo.push({ name: name, title: str(tryCall(function () { return g.getDisplayedColumnTitle(name); }, "")) });
    }
    var visible = Math.max(1, Number(tryCall(function () { return g.getVisibleRowCount(); }, 20)));
    var last = Math.min(rowCount, first + max);
    var Thread = Java.type("java.lang.Thread");
    var allCols = toList(tryCall(function () { return g.getColumnOrder(); }, null)).map(function (x) { return str(x); });

    function readRow(r) {
      var row = {}, any = false;
      for (var k = 0; k < colInfo.length; k++) {
        var cn = colInfo[k].name;
        var v = str(tryCall(function () { return g.getCellValue(r, cn); }, ""));
        if (v !== "") any = true;
        row[cn] = v;
      }
      // requested columns all empty: the row is only "loaded" if ANY grid column has content
      // (a real ALV row always has its key) – otherwise genuinely empty columns cause false alarms
      if (!any) {
        for (var a = 0; a < allCols.length && !any; a++) {
          var ac = allCols[a];
          if (str(tryCall(function () { return g.getCellValue(r, ac); }, "")) !== "") any = true;
        }
      }
      return { row: row, any: any };
    }
    // Rows are loaded lazily from the server when the grid scrolls, asynchronously: right after
    // setFirstVisibleRow the cells may still be empty (seen once on SE16H T001, rows 47..69).
    // Scroll, then wait until the first row of the new page has content (max ~1 s).
    var waitBudget = 3000; // ms in total per request, so genuinely empty rows cannot stall the bridge
    function scrollTo(r) {
      tryCall(function () { g.setFirstVisibleRow(r); return 0; }, 0);
      for (var w = 0; w < 20 && waitBudget > 0; w++) {
        if (readRow(r).any) return;
        Thread.sleep(50); waitBudget -= 50;
      }
    }

    var rows = [], empty = [];
    for (var r = first; r < last; r++) {
      var fv = Number(tryCall(function () { return g.getFirstVisibleRow(); }, 0));
      if (r < fv || r >= fv + visible) scrollTo(r);
      var rr = readRow(r);
      rows.push(rr.row);
      if (!rr.any) empty.push(r);
    }
    // second chance for rows that are still completely empty
    var stillEmpty = [];
    for (var e = 0; e < empty.length; e++) {
      var er = empty[e];
      scrollTo(er);
      var again = readRow(er);
      if (again.any) rows[er - first] = again.row; else stillEmpty.push(er);
    }
    return {
      id: relId(g.getId()), title: str(tryCall(function () { return g.getTitle(); }, "")),
      rowCount: rowCount, firstRow: first, returned: rows.length, columns: colInfo, rows: rows,
      emptyRows: stillEmpty, retried: empty.length,
      selectedRows: str(tryCall(function () { return g.getSelectedRows(); }, "")),
      currentCell: { row: tryCall(function () { return Number(g.getCurrentCellRow()); }, -1), column: str(tryCall(function () { return g.getCurrentCellColumn(); }, "")) },
      toolbar: gridToolbar(g)
    };
  }

  // value of one table cell (text field, checkbox, combo, button, label …)
  function cellValue(cell) {
    var type = str(tryCall(function () { return cell.getType(); }, ""));
    if (type === "GuiCheckBox" || type === "GuiRadioButton")
      return tryCall(function () { return cell.isSelected(); }, false) ? "X" : "";
    if (type === "GuiComboBox") return str(tryCall(function () { return cell.getKey(); }, ""));
    if (type === "GuiPasswordField") return "***";
    return str(tryCall(function () { return cell.getText(); }, ""));
  }

  // Dynpro table control. Cells are addressed by VISIBLE row: <table>/<field>[col,visibleRow].
  // Rows outside the visible page are not on the client, so reading further pages scrolls the
  // table (vertical scrollbar → server round trip). Cell ids returned refer to the final scroll position.
  function opTable(ses, body) {
    var id = relId(findEl(ses, body.id).getId());
    var t = findEl(ses, id);
    if (str(t.getType()) !== "GuiTableControl") fail(400, "not a table control: " + id + " (" + t.getType() + ") – use /grid for ALV grids");
    var rowCount = Number(t.getRowCount());
    var sb0 = tryCall(function () { return t.getVerticalScrollbar(); }, null);
    var startPos = sb0 ? Number(tryCall(function () { return sb0.getPosition(); }, 0)) : 0;
    var first = (body.firstRow === undefined || body.firstRow === null) ? startPos : Number(body.firstRow);
    var max = body.maxRows ? Math.min(Number(body.maxRows), 500) : 50;
    var skipEmpty = body.skipEmpty !== false;
    // The vertical scrollbar's maximum is the number of DATA lines (verified: SE16H T001 → 82 = DD03L
    // fields; single-line lists → 1). rowCount also counts the empty lines below the data.
    var dataRows = sb0 ? Number(tryCall(function () { return sb0.getMaximum(); }, rowCount)) : rowCount;
    if (!(dataRows >= 0) || dataRows > rowCount) dataRows = rowCount;
    var limit = skipEmpty ? dataRows : rowCount;
    var last = Math.min(limit, first + max);

    // Column metadata. getColumns() is NOT in getCell() order when a line layout reorders the
    // columns, so titles are matched by field name: each GuiTableColumn is a
    // collection of its cells, elementAt(0).getName() is the field.
    var colsW = toList(t.getColumns());
    var titleByName = {}, titleByPos = [];
    for (var c = 0; c < colsW.length; c++) {
      var cw = colsW[c];
      var ttl = str(tryCall(function () { return cw.getTitle(); }, ""));
      titleByPos.push(ttl);
      var fn = str(tryCall(function () { return cw.elementAt(0).getName(); }, ""));
      if (fn !== "") titleByName[fn] = ttl;
    }
    // a column may have no cell in some rows (e.g. SE16H row MANDT) – use the first row that has one
    var probeRows = Math.max(1, Math.min(60, Number(tryCall(function () { return t.getVisibleRowCount(); }, 1))));
    function firstCell(ci) {
      for (var pr = 0; pr < probeRows; pr++) {
        var x = tryCall(function () { return t.getCell(pr, ci); }, null);
        if (x !== null && x !== undefined) return x;
      }
      return null;
    }
    // GuiTableColumnWrapper.getTitle() maps the column index twice (p2mColumn inside
    // getPersonasColumnTitle) → wrong titles when a line layout reorders columns.
    // Read the titles from the underlying GuiTableControl instead (reflection on mScriptObject).
    var ctl = scriptObject(t);
    var ctlErr = null;
    function ctlCall(name, arg) {
      try { return ctl[name](arg | 0); }
      catch (e) { if (ctlErr === null) ctlErr = name + ": " + errText(e); return null; }
    }
    var cols = [];
    for (c = 0; c < colsW.length; c++) {
      var cell0 = firstCell(c);
      var cid = cell0 !== null ? relId(str(cell0.getId())) : "";
      var nm = cell0 !== null ? str(tryCall(function () { return cell0.getName(); }, "")) : "";
      var m = /\[(\d+),\d+\]$/.exec(cid);
      cols.push({
        index: c,
        idCol: m ? Number(m[1]) : c,
        name: nm,
        title: titleByName.hasOwnProperty(nm) ? titleByName[nm] : (titleByPos[c] || ""),
        type: cell0 !== null ? str(tryCall(function () { return cell0.getType(); }, "")).replace(/^Gui/, "") : "",
        idPrefix: cid.replace(/\[\d+,\d+\]$/, "")
      });
      if (ctl !== null) {
        var p2m = ctlCall("p2mColumn", c), m2p = ctlCall("m2pColumn", c);
        cols[c].titles = {
          wrapper: titleByPos[c] || "",
          direct: str(ctlCall("getColumnName", c)),
          p2m: p2m === null ? "" : str(ctlCall("getColumnName", Number(p2m))),
          m2p: m2p === null ? "" : str(ctlCall("getColumnName", Number(m2p))),
          wrapperM2p: m2p === null ? "" : (titleByPos[Number(m2p)] || ""),
          personas: str(ctlCall("getPersonasColumnName", c))
        };
        if (body.debugTitles) cols[c].titleDebug = { p2m: p2m, m2p: m2p, ctlClass: str(ctl.getClass().getName()), err: ctlErr };
      }
    }
    // pick the title source; all variants except "wrapper" come from the control itself
    // default "p2m" = getColumnName(p2mColumn(c)), verified against the screen with a reordering line layout;
    // "wrapper" (GuiTableColumnWrapper.getTitle) maps the index twice and is wrong for reordered columns
    var mode = str(body.titleMode || "p2m");
    for (c = 0; c < cols.length; c++)
      if (cols[c].titles && mode !== "wrapper" && cols[c].titles[mode] !== undefined && cols[c].titles[mode] !== "")
        cols[c].title = cols[c].titles[mode];
    if (!body.debugTitles) for (c = 0; c < cols.length; c++) delete cols[c].titles;
    var wanted = null;
    if (body.columns) {
      wanted = {};
      var wl = toList(body.columns);
      for (var w = 0; w < wl.length; w++) wanted[str(wl[w]).toUpperCase()] = 1;
    }
    var useCols = [];
    for (c = 0; c < cols.length; c++)
      if (wanted === null || wanted[cols[c].name.toUpperCase()] || wanted[cols[c].title.toUpperCase()]) useCols.push(cols[c]);

    var rows = [], scrolled = false, pos = startPos, emptySkipped = 0;
    var r = first, scrolls = 0, endOfData = false;
    while (r < last) {
      var visible = Math.max(1, Number(tryCall(function () { return t.getVisibleRowCount(); }, 1)));
      if (r < pos || r >= pos + visible) {
        if (++scrolls > 200) break;                   // safety net
        if (sb0 === null) break;                      // table without scrollbar: only the visible page exists
        var sb = t.getVerticalScrollbar();
        var target = Math.min(r, Math.max(0, Number(sb.getMaximum())));
        sb.setPosition(target);                      // server round trip
        t = findEl(ses, id);                          // wrapper is stale after the round trip
        var np = Number(tryCall(function () { return t.getVerticalScrollbar().getPosition(); }, target));
        scrolled = true;
        if (np === pos) { endOfData = true; break; }  // could not scroll further
        pos = np;
        if (r < pos) r = pos;
        continue;
      }
      var vr = r - pos;
      var row = { row: r, visibleRow: vr, cells: {} };
      var any = false, editable = false;
      for (var k = 0; k < useCols.length; k++) {
        var col = useCols[k];
        var cell = tryCall(function () { return t.getCell(vr, col.index); }, null);
        var v = cell !== null ? cellValue(cell) : "";
        if (v !== "") any = true;
        if (cell !== null && tryCall(function () { return cell.isChangeable(); }, false)) editable = true;
        row.cells[col.name || ("#" + col.index)] = v;
      }
      if (editable) row.editable = true;
      if (tryCall(function () { return t.getAbsoluteRow(r).isSelected(); }, false)) row.selected = true;
      if (any || !skipEmpty) rows.push(row); else emptySkipped++;
      r++;
    }
    if (r >= limit) endOfData = true;
    var visibleNow = Number(tryCall(function () { return t.getVisibleRowCount(); }, 0));
    var sbE = tryCall(function () { return t.getVerticalScrollbar(); }, null);
    var scrollbar = sbE === null ? null : {
      position: Number(tryCall(function () { return sbE.getPosition(); }, -1)),
      maximum: Number(tryCall(function () { return sbE.getMaximum(); }, -1)),
      pageSize: Number(tryCall(function () { return sbE.getPageSize(); }, -1))
    };
    return {
      id: id, title: str(tryCall(function () { return t.getText(); }, "")).trim(),
      rowCount: rowCount, dataRows: dataRows, visibleRowCount: visibleNow, scrollPosition: pos, scrolled: pos !== startPos,
      endOfData: endOfData, scrollbar: scrollbar,
      firstRow: first, lastRow: r - 1, emptySkipped: emptySkipped,
      columns: useCols, rows: rows
    };
  }

  // ALV grid toolbar: ids are the function codes for /grid_action pressToolbar
  function gridToolbar(g) {
    var n = Number(tryCall(function () { return g.getToolbarButtonCount(); }, 0));
    var out = [];
    for (var b = 0; b < n; b++) {
      var bid = str(tryCall(function () { return g.getToolbarButtonId(b); }, ""));
      var btype = str(tryCall(function () { return g.getToolbarButtonType(b); }, ""));
      if (bid === "" && /separator/i.test(btype)) continue;
      out.push({
        id: bid, type: btype,
        text: str(tryCall(function () { return g.getToolbarButtonText(b); }, "")).trim(),
        tooltip: str(tryCall(function () { return g.getToolbarButtonTooltip(b); }, "")).trim(),
        enabled: !!tryCall(function () { return g.getToolbarButtonEnabled(b); }, true)
      });
    }
    return out;
  }

  function gridToolbarButton(g, id) {
    var tb = gridToolbar(g);
    for (var i = 0; i < tb.length; i++) if (tb[i].id === id) return tb[i];
    return null;
  }

  // ---- context menus of grid and tree controls
  // grid.contextMenu() / tree.nodeContextMenu() … open a SapContextMenu (a Swing popup) that the
  // control's GuiShell keeps in the private field mLastContextMenu. The scripting wrappers can
  // select an entry by function code (GuiShellWrapper.selectContextMenuItem → SapContextMenu
  // .selectContextMenuItem, which fires the code WITHOUT checking that the menu has it), but they
  // cannot list the entries – so the bridge reads them from the popup's Swing items (see ctxMenuItems).
  var JMenu = Java.type("javax.swing.JMenu"), JMenuItem = Java.type("javax.swing.JMenuItem");
  var JCheckBoxMenuItem = Java.type("javax.swing.JCheckBoxMenuItem"), JRadioButtonMenuItem = Java.type("javax.swing.JRadioButtonMenuItem");

  // the popup GuiShell.selectContextMenuItem would use: mLastContextMenu (trees), else the control's
  // own menu (SapGrid implements GuiCtxMenuServiceI.getContextMenu()) – same order, so that the
  // entries listed are the ones the wrapper selects from
  function ctxPopup(w) {
    var sh = scriptObject(w);
    if (sh === null) return null;
    var jo = privateField(sh, "mJavaObject");
    // candidates in the order GuiShell.selectContextMenuItem uses (mLastContextMenu, then the control's
    // own menu), plus toolbar controls' SapToolBar.mLastMenuVisible. The fields keep the LAST menu,
    // also after it closed – a stale one hid the open menu of another field (live test, 2026-11-05),
    // so the visible candidate wins; without one, the first in GuiShell's order.
    var cands = [privateField(sh, "mLastContextMenu"),
      jo === null ? null : privateField(jo, "mLastMenuVisible"),
      jo === null ? null : tryCall(function () { return jo.getContextMenu(); }, null)];
    var first = null;
    for (var i = 0; i < cands.length; i++) {
      var c = cands[i];
      if (c === null) continue;
      if (first === null) first = c;
      if (tryCall(function () { return c.isVisible(); }, false)) return c;
    }
    return first;
  }

  function ctxMenuOpen(w) {
    var pm = ctxPopup(w);
    return pm !== null && !!tryCall(function () { return pm.isVisible(); }, false);
  }

  function menuLabel(s) { return str(s).replace(/&/g, "").replace(/\s+/g, " ").trim(); }

  // entries of the open context menu: {code, text, path, level, enabled, submenu?, checked?}
  function ctxMenuItems(w, debug) {
    var pm = ctxPopup(w);
    if (pm === null || !tryCall(function () { return pm.isVisible(); }, false)) return null;
    var out = [];
    (function walk(comps, level, prefix) {
      var arr = toList(comps);
      for (var i = 0; i < arr.length; i++) {
        var c = arr[i];
        if (!(c instanceof JMenuItem)) continue;                      // separators, fillers
        if (!tryCall(function () { return c.isVisible(); }, true)) continue;
        var text = menuLabel(tryCall(function () { return c.getText(); }, ""));
        var path = prefix ? prefix + " > " + text : text;
        var e = { code: "", text: text, path: path, level: level, enabled: !!tryCall(function () { return c.isEnabled(); }, true) };
        if (c instanceof JMenu) {
          e.submenu = true;
          out.push(e);
          walk(tryCall(function () { return c.getMenuComponents(); }, null), level + 1, path);
          continue;
        }
        // SAPMenuItem → its GuiMenu's MenuBuildingBlock holds the code (as SapContextMenu
        // .getFCodeForMenuItemText reads it); items built with a SelectAction carry it in fCode
        var mbb = tryCall(function () { return c.getHostComponent().getMenuBuildingBlock(); }, null);
        var act = tryCall(function () { return c.getAction(); }, null);
        var code = mbb !== null ? tryCall(function () { return mbb.getFunctionCode(); }, null) : null;
        if (code === null && act !== null) code = privateField(act, "fCode");
        e.code = str(code !== null ? code : tryCall(function () { return c.getActionCommand(); }, ""));
        if (mbb !== null && tryCall(function () { return mbb.isDefaultFunction(); }, false)) e["default"] = true;
        if (debug) e.debug = { item: str(c.getClass().getName()), block: mbb !== null, action: act === null ? null : str(act.getClass().getName()), popup: str(pm.getClass().getName()) };
        if (c instanceof JCheckBoxMenuItem || c instanceof JRadioButtonMenuItem) e.checked = !!tryCall(function () { return c.isSelected(); }, false);
        out.push(e);
      }
    })(tryCall(function () { return pm.getComponents(); }, null), 0, "");
    return out;
  }

  // the entry named by body.menuItem (function code) or body.menuText (text or "Parent > Text"),
  // or a 4xx error that lists the entries
  function ctxMenuEntry(items, body) {
    var code = str(body.menuItem), txt = menuLabel(body.menuText).toLowerCase();
    var hits = [];
    for (var i = 0; i < items.length; i++) {
      var e = items[i];
      if (e.submenu) continue;
      if (code !== "" ? e.code === code : (e.text.toLowerCase() === txt || e.path.toLowerCase() === txt)) hits.push(e);
    }
    var listing = items.filter(function (e) { return !e.submenu; })
      .map(function (e) { return e.code + "=" + JSON.stringify(e.path) + (e.enabled ? "" : " (disabled)"); }).join(", ");
    if (hits.length === 0)
      fail(404, "context menu has no entry " + (code !== "" ? code : JSON.stringify(body.menuText)) + " – entries: " + listing);
    if (hits.length > 1)
      fail(409, "menu text " + JSON.stringify(body.menuText) + " is ambiguous – pass menuItem (code) or the path \"Parent > Text\": " +
        hits.map(function (e) { return e.code + "=" + JSON.stringify(e.path); }).join(", "));
    if (!hits[0].enabled) fail(409, "context menu entry " + hits[0].code + " " + JSON.stringify(hits[0].path) + " is disabled");
    return hits[0];
  }

  function closeCtxMenu(w) {
    var pm = ctxPopup(w);
    if (pm !== null && tryCall(function () { return pm.isVisible(); }, false)) tryCall(function () { pm.hide(); return 0; }, 0);
  }

  // open (opener: function that opens the menu, or null when it should already be open) and,
  // if body.menuItem / body.menuText is given, select an entry. Selecting goes through the write gate
  // with the entry's code and text – the gate before the request cannot know the text yet.
  function ctxMenuAction(ses, w, body, opener) {
    if (opener !== null) {
      closeCtxMenu(w);
      opener();
      w = findEl(ses, body.id);
      for (var k = 0; k < 15 && !ctxMenuOpen(w); k++) Java.type("java.lang.Thread").sleep(100);   // the menu may come after the round trip
      if (!ctxMenuOpen(w)) {
        var popup = tryCall(function () { return relId(ses.getActiveWindow().getId()); }, "wnd[0]");
        var res = { opened: false, note: popup !== "wnd[0]" ? "no context menu; window " + popup + " opened instead" : "no context menu appeared" };
        if (body.debug) {
          var sh = scriptObject(w), lm = sh === null ? null : privateField(sh, "mLastContextMenu"), cm = sh === null ? null : privateField(sh, "mCurrentContextMenu");
          res.debug = { shell: sh === null ? null : str(sh.getClass().getName()),
            last: lm === null ? null : str(lm.getClass().getName()) + " visible=" + tryCall(function () { return lm.isVisible(); }, "?"),
            current: cm === null ? null : str(cm.getClass().getName()),
            javaObject: sh === null ? null : str(tryCall(function () { return privateField(sh, "mJavaObject").getClass().getName(); }, "?")) };
        }
        return res;
      }
    }
    var items = ctxMenuItems(w, !!body.debug);
    if (str(body.menuItem) === "" && str(body.menuText) === "") {
      if (items === null) fail(409, "no context menu is open on " + relId(w.getId()) + " – open it first (contextMenu / nodeContextMenu …)");
      return { opened: true, items: items };
    }
    if (items === null) fail(409, "no context menu is open on " + relId(w.getId()) + " – open it first (contextMenu / nodeContextMenu …)");
    var e;
    try {
      e = ctxMenuEntry(items, body);
      var label = e.path;
      if (!ALV_VIEW_CODES.test(e.code) && (ALV_WRITE_CODES.test(e.code) || SAVE_WORDS.test(e.text) || COMMIT_WORDS.test(e.text)))
        gateWrite(ses, "context menu " + e.code + " " + JSON.stringify(label), body);
    } catch (err) { closeCtxMenu(w); throw err; }
    w.selectContextMenuItem(e.code);
    return { selected: { code: e.code, text: e.path } };
  }

  function needMenuEntry(a, body) {
    if (str(body.menuItem) === "" && str(body.menuText) === "") fail(400, a + " needs menuItem (function code) or menuText");
    return body;
  }

  // result of a grid/tree action: the context menu (entries while it is open, or what was selected)
  // goes next to the screen; while a menu is open the screen is the one behind it
  function ctxResult(ses, body, res, ctx) {
    if (ctx !== null) {
      if (ctx.items) res.contextMenu = ctx.items;
      if (ctx.selected) res.selected = ctx.selected;
      if (ctx.opened === false) { res.note = ctx.note; if (ctx.debug) res.debug = ctx.debug; }
    }
    return after(ses, body, res);
  }

  // /grid_action {id, action, row?, column?, rows?, button?, menuItem?}
  function opGridAction(ses, body) {
    var g = findEl(ses, body.id);
    if (str(g.getClass().getSimpleName()) !== "SapGridWrapper") fail(400, "not an ALV grid: " + relId(g.getId()));
    var a = str(body.action), row = body.row === undefined ? -1 : Number(body.row), col = str(body.column);
    function needCell() { if (row < 0 || col === "") fail(400, "action " + a + " needs row and column (technical column name)"); }
    var ctx = null;
    switch (a) {
      case "setCurrentCell": needCell(); g.setCurrentCell(row, col); break;
      case "click": needCell(); g.click(row, col); break;
      case "doubleClick": needCell(); g.doubleClick(row, col); break;
      case "pressButton": needCell(); g.pressButton(row, col); break;           // button cell
      case "selectRows": if (str(body.rows) === "") fail(400, "selectRows needs rows, e.g. \"0,2-4\""); g.setSelectedRows(str(body.rows)); break;
      case "selectAll": g.selectAll(); break;
      case "clearSelection": g.clearSelection(); break;
      case "pressColumnHeader": if (col === "") fail(400, "pressColumnHeader needs column"); g.pressColumnHeader(col); break;
      case "pressToolbar":
        if (str(body.button) === "") fail(400, "pressToolbar needs button (toolbar id from sap_read_grid)");
        var tb = gridToolbarButton(g, str(body.button));
        if (tb !== null && !tb.enabled) fail(409, "toolbar button " + body.button + " is disabled");
        g.pressToolbarButton(str(body.button)); break;
      case "pressToolbarContext":                                           // menu button → opens its menu
        if (str(body.button) === "") fail(400, "pressToolbarContext needs button");
        g.pressToolbarContextButton(str(body.button));
        if (str(body.menuItem) !== "") g.selectToolbarMenuItem(str(body.menuItem));
        break;
      case "selectToolbarMenuItem": if (str(body.menuItem) === "") fail(400, "selectToolbarMenuItem needs menuItem"); g.selectToolbarMenuItem(str(body.menuItem)); break;
      case "contextMenu":                                                   // on the current cell, or on row + column
        if ((row >= 0) !== (col !== "")) fail(400, "contextMenu takes row and column together (or neither: current cell)");
        ctx = ctxMenuAction(ses, g, body, function () { if (row >= 0) g.setCurrentCell(row, col); g.contextMenu(); });
        break;
      case "selectContextMenuItem": ctx = ctxMenuAction(ses, g, needMenuEntry(a, body), null); break;
      case "closeContextMenu": closeCtxMenu(g); break;
      default: fail(400, "unknown grid action " + a + " (setCurrentCell, click, doubleClick, pressButton, selectRows, selectAll, clearSelection, pressColumnHeader, pressToolbar, pressToolbarContext, selectToolbarMenuItem, contextMenu, selectContextMenuItem, closeContextMenu)");
    }
    return ctxResult(ses, body, { ok: true, id: relId(g.getId()), action: a }, ctx);
  }

  // /tree_action {id, action, node, item?, checked?}
  function opTreeAction(ses, body) {
    var t = findEl(ses, body.id);
    if (str(t.getClass().getSimpleName()) !== "SapTreeWrapper") fail(400, "not a tree: " + relId(t.getId()));
    var a = str(body.action), node = str(body.node), item = str(body.item);
    if (node === "" && !/^(unselectAll|headerContextMenu|defaultContextMenu|selectContextMenuItem|closeContextMenu)$/.test(a))
      fail(400, "action " + a + " needs node (key from sap_read_tree)");
    function needItem() { if (item === "") fail(400, "action " + a + " needs item (column name / item index)"); }
    var ctx = null;
    switch (a) {
      case "select": t.selectNode(node); break;
      case "expand": t.expandNode(node); break;
      case "collapse": t.collapseNode(node); break;
      case "doubleClick": t.doubleClickNode(node); break;
      case "selectItem": needItem(); t.selectItem(node, item); break;
      case "doubleClickItem": needItem(); t.doubleClickItem(node, item); break;
      case "clickLink": needItem(); t.clickLink(node, item); break;
      case "pressButton": needItem(); t.pressButton(node, item); break;
      case "checkbox": needItem(); t.changeCheckbox(node, item, body.checked !== false); break;
      case "unselectAll": t.unselectAll(); break;
      case "nodeContextMenu": ctx = ctxMenuAction(ses, t, body, function () { t.nodeContextMenu(node); }); break;
      case "itemContextMenu": needItem(); ctx = ctxMenuAction(ses, t, body, function () { t.itemContextMenu(node, item); }); break;
      case "headerContextMenu": needItem(); ctx = ctxMenuAction(ses, t, body, function () { t.headerContextMenu(item); }); break;
      case "defaultContextMenu": ctx = ctxMenuAction(ses, t, body, function () { t.defaultContextMenu(); }); break;
      case "selectContextMenuItem": ctx = ctxMenuAction(ses, t, needMenuEntry(a, body), null); break;
      case "closeContextMenu": closeCtxMenu(t); break;
      default: fail(400, "unknown tree action " + a + " (select, expand, collapse, doubleClick, selectItem, doubleClickItem, clickLink, pressButton, checkbox, unselectAll, nodeContextMenu, itemContextMenu, headerContextMenu, defaultContextMenu, selectContextMenuItem, closeContextMenu)");
    }
    return ctxResult(ses, body, { ok: true, id: relId(t.getId()), action: a, node: node }, ctx);
  }

  // ---- text editors: SapTextEditWrapper (long texts, notes) and SapAbapEditorWrapper (ABAP source)
  // Both have getText()/setText() for the whole text ("\n" between lines). Lines are 1-based here,
  // like the editors' line numbers.
  var EDITORS = { SapTextEditWrapper: "text", SapAbapEditorWrapper: "abap" };
  function splitLines(t) { return str(t).split(/\r?\n/); }
  function editorBean(n) {
    var so = scriptObject(n);                                   // GuiShell → mJavaObject = the editor bean
    return so === null ? null : (privateField(so, "mJavaObject") || so);
  }
  function editorModified(n, debug) {
    var b = editorBean(n);
    var v = {
      wrapper: tryCall(function () { return !!n.isModified(); }, tryCall(function () { return !!n.IsModified(); }, null)),
      text: b === null ? null : tryCall(function () { return !!b.isTextModified(); }, null),
      script: b === null ? null : tryCall(function () { return !!b.scriptIsModified(); }, null)
    };
    if (debug) return v;
    // true only: none of the flags reacts to a scripted setText() (ABAP editor, 2026-11-05), so
    // "false" would claim an unchanged editor that is not – callers set the field only when true
    return v.wrapper === true || v.text === true || v.script === true;
  }
  // read-only? TextEdit: isChangeable(). ABAP editor: the wrapper has no getter and setText() works
  // in display mode too (only locally – found 2026-11-05); its SapAbapEditor's facade (mFacade,
  // SAPChangeableI) knows – setCurrentDocReadOnly() sets it. null = unknown.
  function editorChangeable(n) {
    if (str(n.getClass().getSimpleName()) === "SapTextEditWrapper") return !!tryCall(function () { return n.isChangeable(); }, false);
    var bean = editorBean(n);
    var fac = bean === null ? null : privateField(bean, "mFacade");
    var c = fac === null ? null : tryCall(function () { return fac.isChangeable(); }, null);
    return c === null ? null : !!c;
  }
  function editorEl(ses, body) {
    var e = findEl(ses, body.id);
    var c = str(e.getClass().getSimpleName());
    if (!EDITORS[c]) fail(400, "not a text editor: " + relId(e.getId()) + " (control " + c + ")");
    return e;
  }

  // /text {id, firstLine?, maxLines?}
  function opText(ses, body) {
    var e = editorEl(ses, body);
    var kind = EDITORS[str(e.getClass().getSimpleName())];
    var lines = splitLines(e.getText());
    var first = Math.max(1, Number(body.firstLine || 1)), max = Math.max(1, Number(body.maxLines || 500));
    var res = {
      id: relId(e.getId()), editor: kind, lineCount: lines.length, firstLine: first,
      lines: lines.slice(first - 1, first - 1 + max)
    };
    if (editorModified(e)) res.modified = true;
    if (body.debug) res.modifiedDebug = editorModified(e, true);
    var ch = editorChangeable(e);
    if (ch !== null) res.changeable = ch;
    if (kind === "text") {
      var parts = Number(tryCall(function () { return e.getNumberOfUnprotectedParts(); }, 0));
      if (parts > 0) res.unprotectedParts = parts;
      res.firstVisibleLine = Number(tryCall(function () { return e.getFirstVisibleLine(); }, 0));
    } else {
      res.firstVisibleLine = Number(tryCall(function () { return e.GetFirstVisibleLine(); }, 0));
      res.lastVisibleLine = Number(tryCall(function () { return e.GetLastVisibleLine(); }, 0));
    }
    return res;
  }

  // /text_set {id, text, fromLine?, toLine?, insertBefore?}
  //   no line arguments: replace the whole text; fromLine (+ toLine, default fromLine): replace those
  //   lines; insertBefore: insert before that line (lineCount + 1 = append). Writes into the editor
  //   only – saving is a separate (gated) step.
  function opTextSet(ses, body) {
    var e = editorEl(ses, body);
    if (body.text === undefined || body.text === null) fail(400, "text_set needs text");
    var kind = EDITORS[str(e.getClass().getSimpleName())];
    if (editorChangeable(e) === false)
      fail(409, "editor " + relId(e.getId()) + " is read-only (display mode) – switch to change mode first. Nothing was done.");
    var old = str(e.getText()), lines = splitLines(old), n = lines.length;
    var ins = splitLines(body.text), from, to;
    if (body.insertBefore !== undefined) {
      from = Number(body.insertBefore);
      if (!(from >= 1 && from <= n + 1)) fail(400, "insertBefore must be 1.." + (n + 1) + " (the text has " + n + " lines)");
      to = from - 1;
    } else if (body.fromLine !== undefined) {
      from = Number(body.fromLine); to = body.toLine === undefined ? from : Number(body.toLine);
      if (!(from >= 1 && from <= n && to >= from && to <= n)) fail(400, "fromLine/toLine must lie in 1.." + n + " with fromLine ≤ toLine");
    } else { from = 1; to = n; }
    var neu = lines.slice(0, from - 1).concat(ins, lines.slice(to)).join("\n");
    e.setText(neu);
    var now = str(findEl(ses, body.id).getText());
    if (now === old && neu !== old)
      fail(409, "editor " + relId(e.getId()) + " did not take the text – it is read-only (display mode?). Switch to change mode first.");
    if (now.replace(/\r\n/g, "\n") !== neu)
      fail(500, "editor " + relId(e.getId()) + " holds a different text than was set (" + splitLines(now).length + " lines instead of " +
        splitLines(neu).length + ") – read it with /text and check");
    return after(ses, body, {
      ok: true, id: relId(e.getId()), editor: kind, lineCount: splitLines(now).length,
      replaced: { fromLine: from, toLine: to, removed: to - from + 1, inserted: ins.length }
    });
  }

  // Trees: type 0 = simple, 1 = list tree, 2 = column tree. In list and column trees the visible
  // texts live in items (getItemText(key, column)); getNodeTextByKey() is often empty there
  // (SE03 tool tree: only the report names came back as keys).
  // call a (possibly non-public) zero-arg method by name via reflection; undefined if absent
  function callHidden(obj, name) {
    var cls = obj.getClass();
    while (cls !== null) {
      try { var m = cls.getDeclaredMethod(name); m.setAccessible(true); return m.invoke(obj); }
      catch (e) { cls = cls.getSuperclass(); }
    }
    return undefined;
  }
  // Texts of a tree node straight from the model: SapTree.getNodeTextByKey() only reads TreeString
  // entries, so nodes whose text is a link (SE03 tool tree: double-click starts a report) come back
  // empty. Collect every string-like value of getNode(key).getEntry().getObjects() instead.
  function nodeModelTexts(bean, key) {
    var out = [];
    function collect(o, depth) {
      if (o === null || o === undefined || depth > 4 || out.length > 10) return;
      if (typeof o === "string") { if (o.trim() !== "") out.push(o.trim()); return; }
      if (Java.isJavaObject(o) && o.getClass().isArray()) { var arr = Java.from(o); for (var a = 0; a < arr.length; a++) collect(arr[a], depth + 1); return; }
      if (Java.isJavaObject(o)) {
        var cn = str(o.getClass().getName());
        if (cn === "java.lang.String") { var sv = str(o).trim(); if (sv !== "") out.push(sv); return; }
        var v = tryCall(function () { return callHidden(o, "getString"); }, undefined);
        if (v === undefined || v === null) v = tryCall(function () { return callHidden(o, "getText"); }, undefined);
        if (v !== undefined && v !== null) { var t2 = str(v).trim(); if (t2 !== "") out.push(t2); }
      }
    }
    var node = tryCall(function () { return bean.getNode(key); }, null);
    if (node === null) return out;
    var entry = tryCall(function () { return node.getEntry(); }, null);
    if (entry === null) return out;
    collect(tryCall(function () { return entry.getObjects(); }, null), 0);
    return out;
  }

  function opTree(ses, body) {
    var t = findEl(ses, body.id);
    if (str(t.getClass().getSimpleName()) !== "SapTreeWrapper") fail(400, "not a tree: " + relId(t.getId()) + " (" + t.getClass().getSimpleName() + ")");
    var max = body.maxNodes ? Math.min(Number(body.maxNodes), 2000) : 300;
    var treeType = Number(tryCall(function () { return t.getTreeType(); }, 0));
    var colNames = treeType === 2 ? toList(tryCall(function () { return t.getColumnNames(); }, null)).map(function (x) { return str(x); }) : [];
    var columns = colNames.map(function (cn) {
      return { name: cn, title: str(tryCall(function () { return t.getColumnTitleFromName(cn); }, "")) };
    });
    var keys = toList(t.getNodesCol());
    // SapTree bean (for texts the scripting API does not return): wrapper → GuiShell → mJavaObject
    var bean = scriptObject(t);
    if (bean !== null) { var jo = tryCall(function () { return privateField(bean, "mJavaObject"); }, null); if (jo !== null) bean = jo; }
    var nodes = [];
    for (var i = 0; i < keys.length && i < max; i++) {
      var k = str(keys[i]);
      var n = {
        key: k,
        parent: str(tryCall(function () { return t.getParent(k); }, "")),
        text: str(tryCall(function () { return t.getNodeTextByKey(k); }, "")),
        folder: !!tryCall(function () { return t.isFolder(k); }, false),
        expanded: !!tryCall(function () { return t.isFolderExpanded(k); }, false),
        level: tryCall(function () { return Number(t.getHierarchyLevel(k)); }, undefined)
      };
      var items = null;
      if (treeType === 2) {
        items = {};
        for (var c = 0; c < colNames.length; c++) {
          var cn = colNames[c];
          var it = str(tryCall(function () { return t.getItemText(k, cn); }, ""));
          if (it !== "") items[cn] = it;
        }
      } else if (treeType === 1) {
        items = {};
        var cnt = Number(tryCall(function () { return t.getListTreeNodeItemCount(k); }, 0));
        for (var li = 1; li <= cnt && li <= 20; li++) {
          var lt = str(tryCall(function () { return t.getItemText(k, String(li)); }, ""));
          if (lt !== "") items[String(li)] = lt;
        }
      }
      if (items !== null) {
        n.items = items;
        if (n.text === "") for (var ik in items) { n.text = items[ik]; break; }  // first item = hierarchy text
      }
      // still no text (SE03 tool tree reports type 0 but has no node text): probe the alternatives
      if (n.text === "" && (body.debug || i < 400)) {
        var probes = {};
        var anyCols = colNames.length ? colNames : toList(tryCall(function () { return t.getColumnNames(); }, null)).map(function (x) { return str(x); });
        for (var pc = 0; pc < anyCols.length && pc < 10; pc++) {
          var pcn = anyCols[pc];
          var pv = str(tryCall(function () { return t.getItemText(k, pcn); }, ""));
          if (pv !== "") probes["col:" + pcn] = pv;
        }
        for (var pi = 1; pi <= 5; pi++) {
          var pvi = str(tryCall(function () { return t.getItemText(k, String(pi)); }, ""));
          if (pvi !== "") probes["item:" + pi] = pvi;
        }
        var tip = str(tryCall(function () { return t.getItemToolTip(k, ""); }, ""));
        if (tip !== "") probes.tooltip = tip;
        var hdr = str(tryCall(function () { return t.getNodeItemHeaders(k); }, ""));
        if (hdr !== "") probes.itemHeaders = hdr;
        var path = str(tryCall(function () { return t.getNodeTextByPath(k); }, ""));
        if (path !== "") probes.byPath = path;
        if (body.debug) {
          n.dbg = tryCall(function () {
            var d = { bean: bean === null ? null : str(bean.getClass().getName()) };
            var nd = null;
            try { nd = bean.getNode(k); d.node = nd === null ? null : str(nd.getClass().getName()); } catch (e1) { d.nodeErr = errText(e1); }
            if (nd !== null) {
              try {
                var en = nd.getEntry(); d.entry = en === null ? null : str(en.getClass().getName());
                var objs = en.getObjects(); d.objs = [];
                var oa = Java.from(objs);
                for (var q = 0; q < oa.length && q < 8; q++) {
                  var o = oa[q];
                  if (o === null) { d.objs.push(null); continue; }
                  var oc = str(o.getClass().getName());
                  if (o.getClass().isArray()) {
                    var inner = Java.from(o).slice(0, 6).map(function (x) { return x === null ? null : str(x.getClass().getName()) + "=" + str(tryCall(function () { return callHidden(x, "getString") || callHidden(x, "getText") || x; }, "?")).substring(0, 40); });
                    d.objs.push(oc + inner.join("|"));
                  } else d.objs.push(oc + "=" + str(tryCall(function () { return callHidden(o, "getString") || callHidden(o, "getText") || o; }, "?")).substring(0, 40));
                }
              } catch (e2) { d.entryErr = errText(e2); }
            }
            return d;
          }, { err: "debug failed" });
        }
        if (bean !== null) {
          var mt = nodeModelTexts(bean, k);
          if (mt.length) { probes.model = mt[0]; if (mt.length > 1) n.modelTexts = mt; }
        }
        if (probes.model) n.text = probes.model;
        for (var pk in probes) { if (n.text === "") n.text = probes[pk]; }
        if (body.debug) { n.probes = probes; n.probeCols = anyCols; }
      }
      nodes.push(n);
    }
    return {
      id: relId(t.getId()), treeType: treeType, columns: columns, total: keys.length, returned: nodes.length,
      selected: str(tryCall(function () { return t.getSelectedNode(); }, "")), nodes: nodes
    };
  }


  // ------------------------------------------------------- headless watchdog
  // A hidden SAP GUI the server logged off (auto logout after the idle time, restart) would sit on its
  // "Connection closed" dialog forever (~600 MB). Once it was logged on and has had no connection for
  // a minute, it leaves a record for the MCP server and the launcher – which systems, SAP GUI's dialog
  // text – and exits; Xvfb (-terminate) follows when its last client is gone.
  var KEY_WATCH = "sapgui-java-mcp.watchdog";
  var LOGGEDOFF_DIR = dir.resolve("headless-loggedoff");
  var prevWatch = System.getProperties().get(KEY_WATCH);
  if (prevWatch !== null) { try { prevWatch.cancel(); } catch (e) { } System.getProperties().remove(KEY_WATCH); }
  if (HEADLESS) {
    var watch = new (Java.type("java.util.Timer"))("sapgui-java-mcp-watchdog", true);
    var idleSince = 0;
    var TimerTask = Java.extend(Java.type("java.util.TimerTask"));
    watch.schedule(new TimerTask({ run: function () {
      try {
        var cons = toList(tryCall(function () { return getApp().getConnections(); }, null));
        for (var c = 0; c < cons.length; c++) {
          var sess = toList(tryCall(function () { return cons[c].getSessions(); }, null));
          for (var x = 0; x < sess.length; x++) {
            if (typeof sess[x] === "string") continue;
            var si = tryCall(function () { return sessionInfo(sess[x]); }, null);
            if (si && si.user && si.system) seenSystems().add((si.system + "/" + si.client).toUpperCase());
          }
        }
        if (cons.length > 0 || seenSystems().isEmpty()) { idleSince = 0; return; }
        if (idleSince === 0) { idleSince = Date.now(); return; }
        if (Date.now() - idleSince < 60000) return;
        var why = tryCall(guiDialogs, []).map(function (d) { return d.text; }).join("; ");
        Files.createDirectories(LOGGEDOFF_DIR);
        var rec = LOGGEDOFF_DIR.resolve(MY_PID + ".json");
        writeText(rec, JSON.stringify({ pid: MY_PID, systems: Java.from(seenSystems().toArray()).map(str),
          reason: why, at: new Date().toISOString() }, null, 2) + "\n");
        chmod600(rec);
        audit({ event: "headless-exit", systems: Java.from(seenSystems().toArray()).map(str), reason: why });
        tryCall(function () { Files.deleteIfExists(regFile); return 0; }, 0);
        Java.type("java.lang.System").exit(0);
      } catch (e) { audit({ event: "watchdog-error", error: errText(e) }); }
    } }), 15000, 15000);
    System.getProperties().put(KEY_WATCH, watch);
  }

  // ------------------------------------------------------------ http server
  var prev = System.getProperties().get(KEY);
  if (prev !== null) { try { prev.stop(0); } catch (e) { } System.getProperties().remove(KEY); }

  var rnd = new SecureRandom();
  var tok = "";
  for (var i = 0; i < 32; i++) { var b = rnd.nextInt(256); tok += (b < 16 ? "0" : "") + b.toString(16); }

  var server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
  server.setExecutor(Executors.newSingleThreadExecutor());

  var WRITE_OPS = { "/text_set": 1, "/set": 1, "/press": 1, "/vkey": 1, "/tcode": 1, "/command": 1, "/session_open": 1, "/session_close": 1, "/grid_action": 1, "/tree_action": 1, "/html": 1 };

  function respond(ex, code, obj) {
    var bytes = new JString(JSON.stringify(obj)).getBytes("UTF-8");
    ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
    ex.sendResponseHeaders(code, bytes.length);
    var os = ex.getResponseBody();
    os.write(bytes);
    os.close();
  }

  server.createContext("/", new HttpHandler({
    handle: function (ex) {
      var path = str(ex.getRequestURI().getPath());
      var t0 = Date.now();
      var body = {};
      var rec = { path: path };
      try {
        var auth = str(ex.getRequestHeaders().getFirst("Authorization"));
        if (auth !== "Bearer " + tok) { rec.status = 401; respond(ex, 401, { error: "unauthorized" }); return; }
        var raw = String(new JString(ex.getRequestBody().readAllBytes(), "UTF-8"));
        if (raw.trim() !== "") {
          try { body = JSON.parse(raw); } catch (pe) { fail(400, "invalid JSON body: " + str(pe.message || pe)); }
        }
        rec.body = auditBody(path, body);
        // (rec.writeAction is set by the write gate; every write is audited)

        var cfg = loadConfig();
        var res;
        if (path === "/status") res = opStatus();
        else if (path === "/reload") {
          // re-load THIS bridge file (fixed path, never taken from the request) in a new thread;
          // the new instance stops this server like a manual restart does
          var script = cfg.bridgeScript ? String(cfg.bridgeScript) : SELF;
          if (script === null || !Files.isRegularFile(Paths.get(script)))
            fail(409, "bridge script path unknown (" + script + ") – set \"bridgeScript\" in " + cfgFile + " or restart from the Scripting menu once");
          res = { ok: true, reloading: true, script: script, version: BRIDGE_VERSION };
          respond(ex, 200, res);
          rec.status = 200;
          new (Java.type("java.lang.Thread"))(function () {
            try {
              Java.type("java.lang.Thread").sleep(200);
              System.setProperty(KEY_RELOADING, "X");
              load(script);
            } catch (e) {
              audit({ event: "reload-error", error: errText(e) });
            } finally { System.clearProperty(KEY_RELOADING); }
          }).start();
          return;
        } else if (path === "/stop") {
          res = { ok: true, stopping: true };
          respond(ex, 200, res);
          rec.status = 200;
          System.getProperties().remove(KEY);
          try { Files.deleteIfExists(regFile); } catch (e) { }
          try {   // bridge.json only if it still points to this bridge
            if (Files.exists(infoFile) && JSON.parse(readText(infoFile)).pid === MY_PID) Files.deleteIfExists(infoFile);
          } catch (e) { }
          new (Java.type("java.lang.Thread"))(function () { server.stop(0); }).start();
          return;
        } else {
          var ses = getSession(body);
          rec.system = checkAllowed(ses, cfg, !!WRITE_OPS[path] && !isHtmlRead(path, body));
          rec.system = rec.system.system + "/" + rec.system.client;
          if (path !== "/screen") checkExpect(ses, body);
          checkModal(ses, path, body);
          checkWrite(ses, cfg, path, body, rec);
          switch (path) {
            case "/screen": res = screen(ses, body); break;
            case "/set": res = opSet(ses, body); break;
            case "/press": res = opPress(ses, body); break;
            case "/vkey": res = opVKey(ses, body); break;
            case "/tcode": res = opTcode(ses, body); break;
            case "/command": res = opCommand(ses, body); break;
            case "/grid": res = opGrid(ses, body); break;
            case "/tree": res = opTree(ses, body); break;
            case "/table": res = opTable(ses, body); break;
            case "/session_open": res = opSessionOpen(body); break;
            case "/grid_action": res = opGridAction(ses, body); break;
            case "/html": res = opHtml(ses, body); break;
            case "/screenshot": res = opScreenshot(ses, body); break;
            case "/list": res = opList(ses, body); break;
            case "/text": res = opText(ses, body); break;
            case "/text_set": res = opTextSet(ses, body); break;
            case "/tree_action": res = opTreeAction(ses, body); break;
            case "/session_close": res = opSessionClose(body); break;
            default: fail(404, "unknown endpoint " + path);
          }
        }
        rec.status = 200;
        respond(ex, 200, res);
      } catch (e) {
        var code = (e instanceof BridgeError) ? e.status : 500;
        var msg = (e instanceof BridgeError) ? e.message : errText(e);
        // the action ended the session (e.g. "Exit" from a transaction that runs alone in it)
        if (/GuiSessionWrapper is no longer valid/.test(msg)) {
          msg = "the session was closed by this action (the action itself went through; SAP ended the session) – " +
            "the next call opens a new agent session; check sap_status";
          ses = null;
          pruneAgentSet();
        }
        // context for the caller: where the session is now (guard errors already say it)
        if (typeof ses !== "undefined" && ses !== null && code !== 409 && code !== 401 && code !== 403 && msg.indexOf("Session is on") < 0)
          msg += " | session is on " + whereText(ses);
        rec.status = code; rec.error = msg;
        try { respond(ex, code, { error: msg }); } catch (e2) { }
      } finally {
        rec.ms = Date.now() - t0;
        if (rec.status !== 200 || (WRITE_OPS[path] && !isHtmlRead(path, body)) || rec.writeAction || path === "/stop" || path === "/reload") audit(rec);
      }
    }
  }));

  server.start();
  System.getProperties().put(KEY, server);

  var port = server.getAddress().getPort();
  Files.createDirectories(dir);
  try { Files.setPosixFilePermissions(dir, PosixFilePermissions.fromString("rwx------")); } catch (e) { }
  var info = JSON.stringify({
    port: port, token: tok, version: BRIDGE_VERSION, script: SELF, pid: MY_PID, headless: HEADLESS,
    started: new Date().toISOString()
  }, null, 2) + "\n";
  writeText(infoFile, info);
  chmod600(infoFile);
  Files.createDirectories(regDir);
  try { Files.setPosixFilePermissions(regDir, PosixFilePermissions.fromString("rwx------")); } catch (e) { }
  writeText(regFile, info);
  chmod600(regFile);
  var reloaded = System.getProperty(KEY_RELOADING) !== null;
  var autostart = System.getProperty("sapgui-java-mcp.autostart") !== null;
  if (autostart) System.clearProperty("sapgui-java-mcp.autostart");
  audit({ event: reloaded ? "reload" : (autostart ? "autostart" : "start"), port: port, version: BRIDGE_VERSION, script: SELF });
  if (reloaded || autostart) return;

  var msg = "sapgui-java-mcp bridge " + BRIDGE_VERSION + " listening on 127.0.0.1:" + port + "\n" + infoFile;
  try {
    if (!Java.type("java.awt.GraphicsEnvironment").isHeadless())
      Java.type("javax.swing.JOptionPane").showMessageDialog(null, msg);
    else print(msg);
  } catch (e) { print(msg); }
})();
