// /html: the page function and the request rules, taken straight from scripts/bridge.js (Nashorn file)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const src = readFileSync(new URL("../../scripts/bridge.js", import.meta.url), "utf8");
const fn = name => {
  const m = new RegExp(`^  function ${name}\\(.*\\}$`, "m").exec(src) ||   // one line
    new RegExp(`^  function ${name}\\([^]*?^  \\}$`, "m").exec(src);
  assert.ok(m, `${name} not found in bridge.js`);
  return m[0];
};
const el = (tagName, props = {}) => ({
  tagName, clicks: 0, events: [], checked: undefined, value: "", type: "", innerText: "",
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
  focus() {}, click() { this.clicks++; if (this.type === "checkbox") this.checked = !this.checked; },
  dispatchEvent(e) { this.events.push(e.type); }, matches: () => false, ...props
});
// all elements match every selector, except the bridge's own look for prefilled password fields
const run = (o, els, passwords = []) => {
  const later = [];
  const ctx = vm.createContext({
    o, setTimeout: f => later.push(f), KeyboardEvent: class { constructor(type) { this.type = type; } },
    window: { frames: [], pageXOffset: 0, pageYOffset: 0, innerWidth: 1, innerHeight: 1 },
    document: { activeElement: null, body: el("BODY"),
      querySelectorAll: q => q === "input[type=password][value]" ? passwords : els,
      createEvent: () => ({ initEvent(n) { this.type = n; } }) }
  });
  const res = JSON.parse(vm.runInContext(`(${fn("pageAction")})(o)`, ctx));
  later.forEach(f => f());
  return res;
};

test("set with checked never presses a button or link", () => {
  for (const e of [el("INPUT", { type: "submit", checked: false }), el("A"), el("BUTTON", { type: "submit" })]) {
    assert.match(run({ action: "set", selector: "x", checked: true }, [e]).error, /set needs/);
    assert.equal(e.clicks, 0);
  }
  const box = el("INPUT", { type: "checkbox", checked: false });
  assert.ok(run({ action: "set", selector: "x", checked: true }, [box]).done);
  assert.equal(box.checked, true);
});
test("set with value: fields only", () => {
  const field = el("TEXTAREA", { type: "textarea" });
  assert.ok(run({ action: "set", selector: "x", value: "a" }, [field]).done);
  assert.equal(field.value, "a");
  assert.deepEqual(field.events, ["input", "change"]);
  for (const type of ["submit", "checkbox", "hidden"])
    assert.match(run({ action: "set", selector: "x", value: "a" }, [el("INPUT", { type })]).error, /set needs/, type);
});
test("password fields: value hidden, not writable, not guessable", () => {
  const pw = el("INPUT", { type: "password", value: "s3cr3t" });
  assert.equal(run({ action: "read", selector: "input" }, [pw]).elements[0].value, "***");
  assert.match(run({ action: "set", selector: "input", value: "x" }, [pw]).error, /password/);
  assert.equal(pw.value, "s3cr3t");
  for (const selector of ["input[value^=s]", "form:has([VALUE^=s])", "input[v\\61 lue^=s]"])
    assert.match(run({ action: "read", selector }, [pw], [pw]).error, /password/, selector);
});
test("ambiguous and disabled elements are left alone", () => {
  const two = [el("A"), el("A")];
  assert.match(run({ action: "click", selector: "a" }, two).error, /ambiguous/);
  assert.equal(two[0].clicks + two[1].clicks, 0);
  assert.ok(run({ action: "click", selector: "a", nth: 1 }, two).done);
  assert.deepEqual(two.map(e => e.clicks), [0, 1]);
  assert.match(run({ action: "click", selector: "a" }, [el("INPUT", { matches: () => true })]).error, /disabled/);
});
test("write gate: everything but read; log: no field values", () => {
  const str = 'const str = x => x === null || x === undefined ? "" : String(x);';
  const f = name => vm.runInNewContext(`${str}\n${fn("isHtmlRead")}\n${fn(name)}\n${name}`);
  assert.match(src, /if \(path === "\/html" && !isHtmlRead\(path, body\)\)[^\n]*\n\s+return "HTML /);
  assert.equal(f("isHtmlRead")("/html", { action: "read" }), true);
  for (const action of ["set", "click", "key", "READ", undefined]) assert.equal(f("isHtmlRead")("/html", { action }), false);
  assert.equal(f("auditBody")("/html", { selector: "#p", value: "s3cr3t" }).value, "***");
  assert.equal(f("auditBody")("/set", { id: "x/pwdRSYST-BCODE_PASS", value: "s3cr3t" }).value, "***");
  assert.equal(f("auditBody")("/set", { id: "x/ctxtMATNR", value: "M1" }).value, "M1");
});
