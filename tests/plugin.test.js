const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const messages = [];
class Plugin {
  addIcons() {}
  addCommand(command) { this.command = command; }
  addTopBar(button) { this.top = button; }
}

// Only the dialog host and event boundary are mocked. Renderers, requests,
// state transitions and the index check are the ones shipped to SiYuan.
class Dialog {
  constructor({ destroyCallback }) {
    this.listeners = {};
    this.element = {
      isConnected: true,
      addEventListener: (name, listener) => { this.listeners[name] = listener; },
      querySelector: (selector) => {
        if (selector === ".dpr-panel") return this.element;
        if (selector === ".dpr-body") return this.body;
        if (selector === ".dpr-footer") return this.footer;
        if (selector === ".dpr-number") return this.input;
        if (selector === '[data-action="confirm"]') return this.confirm;
        return null;
      },
      querySelectorAll: () => []
    };
    this.body = {};
    this.footer = {};
    this.confirm = {};
    this.destroy = () => {
      this.element.isConnected = false;
      destroyCallback();
    };
  }
}

const load = Module._load;
let DatePrefixRefreshPlugin;
try {
  Module._load = function (request, parent, main) {
    if (request === "siyuan") return { Plugin, Dialog, showMessage: (...args) => messages.push(args) };
    if (parent.filename.endsWith("/index.js")) throw new Error("Unexpected runtime import: " + request);
    return load.call(this, request, parent, main);
  };
  DatePrefixRefreshPlugin = require("../index.js");
} finally {
  Module._load = load;
}

const {
  normalizeScopeConfig: config, resolveScopeConfig: resolve, matchesScopeConfig: matches,
  sourceUpdatedExpression, buildWorkspace, buildScopeTree, toggleScopeNode, buildPreview,
  scanDatePrefixes, verifySelectedChangesAgainstScan, executeChanges, getCurrentDocumentId,
  canConfirm, mainBody, mainFooter, renderTree, ruleSections
} = DatePrefixRefreshPlugin._internals;

const books = [
  { id: "x", name: "Closed", closed: true, sort: 0 },
  { id: "b", name: "Beta", sort: 2 },
  { id: "a", name: "Alpha", sort: 2 },
  { id: "c", name: "Zeta", sort: 1 }
];
function doc(id, overrides = {}) {
  return {
    id, box: "a", path: "/" + id + ".sy", hpath: "/Notes/" + id, content: "Title " + id,
    source_updated: "20261221010203", ...overrides
  };
}
const oldDir = { box: "a", docId: "abc", pathPrefix: "/abc", label: "Old" };
const moved = doc("abc", { box: "b", path: "/home/abc.sy", content: "New\nName" });
const child = doc("leaf", { box: "b", path: "/home/abc/leaf.sy" });
const workspace = buildWorkspace([child, moved, doc("home", { box: "b" }), doc("other"), doc("shut", { box: "x" })], books);

function fakeApi(t, handler) {
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.method, "POST");
    const body = JSON.parse(init.body);
    const data = url === "/api/notebook/lsNotebooks" ? { notebooks: books } : await handler(url, body);
    return { json: async () => ({ code: 0, data }) };
  });
}

function plugin(raw) {
  const instance = new DatePrefixRefreshPlugin();
  instance.onload();
  instance.loadData = async (key) => {
    assert.equal(key, "config.json");
    return raw;
  };
  instance.saveData = async (key, value) => {
    assert.equal(key, "config.json");
    raw = value;
  };
  return instance;
}

test("normalization rejects corrupt lists and invalid IDs, keeps the first rule for each ID", () => {
  const empty = { version: 1, mode: "exclude", notebooks: [], directories: [], documents: [] };
  for (const raw of [undefined, null, "broken", 42, { mode: "other", notebooks: {}, directories: [null, {}, 4] }]) {
    assert.deepEqual(config(raw), empty);
  }
  const normalized = config({
    mode: " include ", notebooks: [" b ", null, 12, "b", " ", "a"],
    directories: [{ box: " a ", docId: " abc ", pathPrefix: " /abc/// ", label: " Old " }, { docId: "abc" }],
    documents: [{ docId: " 1 ", label: " Hey ", box: " a " }, { docId: "1" }, { docId: " " }]
  });
  assert.deepEqual(normalized, {
    version: 1, mode: "include", notebooks: ["b", "a"], directories: [oldDir],
    documents: [{ docId: "1", label: "Hey", box: "a" }]
  });
  assert.deepEqual(config(normalized), normalized);
});

test("directory IDs track moves across notebooks and replace saved display values", () => {
  const resolved = resolve(config({ directories: [oldDir] }), workspace.docsById);
  assert.deepEqual(resolved.directoryRules[0], {
    box: "b", docId: "abc", label: "New Name", pathPrefix: "/home/abc", stale: false
  });
  assert.equal(matches(moved, resolved), false);
  assert.equal(matches(child, resolved), false);
  assert.equal(matches(doc("former", { path: "/abc/former.sy" }), resolved), true);
  assert.equal(matches(doc("other", { path: "/home/abc/other.sy" }), resolved), true);
});

test("stale rules fall back to the exact notebook and directory boundary", () => {
  const resolved = resolve(config({ mode: "include", directories: [oldDir] }), new Map());
  assert.equal(resolved.directoryRules[0].stale, true);
  assert.equal(matches(doc("abc"), resolved), true);
  assert.equal(matches(doc("abc/a/b"), resolved), true);
  assert.equal(matches(doc("abcdef"), resolved), false);
  assert.equal(matches(doc("abcdef/file"), resolved), false);
  assert.equal(matches(doc("abc/file", { box: "b" }), resolved), false);
  const broken = resolve(config({ directories: [{ docId: "bad", box: "a", pathPrefix: "/" }] }), new Map());
  assert.equal(matches(child, broken), true);
  assert.equal(matches(doc("any"), broken), true);
});

test("scope combines notebook, directory and single ID; empty include matches nothing", () => {
  for (const mode of ["exclude", "include"]) {
    const rules = config({ mode, notebooks: ["c"], directories: [oldDir], documents: [{ docId: "other", box: "b" }] });
    const resolved = resolve(rules, workspace.docsById);
    for (const row of [doc("new", { box: "c" }), child, doc("other", { path: "/new/other.sy", content: "renamed" })]) {
      assert.equal(matches(row, resolved), mode === "include");
    }
    assert.equal(matches(doc("unrelated"), resolved), mode === "exclude");
    assert.equal(matches(child, resolve(config({ mode }), workspace.docsById)), mode === "exclude");
  }
});

test("all rows determine containers before filtering, including children outside the selection", () => {
  const result = buildPreview(workspace, config({ mode: "include", documents: [{ docId: moved.id }] }));
  assert.equal(result.scanned, 1);
  assert.deepEqual(result.changes, []);
  assert.deepEqual(result.skippedReasons, { 目录型文档: 1 });
  const all = buildPreview(workspace, config());
  assert.deepEqual(all.openNotebooks.map((nb) => nb.id), ["c", "a", "b"]);
  assert.deepEqual(all.changes.map((row) => row.id), ["leaf", "other"]);
});

test("content timestamp and all title skips are preserved; dates are added or replaced", () => {
  assert.equal(sourceUpdatedExpression(), "COALESCE(MAX(CASE WHEN b.id <> d.id AND b.type <> 'd' THEN b.updated END), d.created)");
  const rows = ["", "未命名", "未命名文档", "2026-01-02", "261221-Correct", "Title", "230101-Title"]
    .map((content, i) => doc(String(i), { content }));
  rows.push(doc("invalid", { source_updated: "2026-12-21" }));
  const result = buildPreview(buildWorkspace(rows, books), config());
  assert.deepEqual(result.skippedReasons, {
    未命名文档: 3, 日期型日记: 1, 前缀已正确: 1, 无有效正文更新时间: 1
  });
  assert.deepEqual(result.changes.map((item) => [item.oldPrefix, item.newPrefix, item.bareTitle, item.newTitle]),
    [["", "261221", "Title", "261221-Title"], ["230101", "261221", "Title", "261221-Title"]]);
});

test("scan reads 4096-row pages and resolves a parent found on a later page", async (t) => {
  const offsets = [];
  fakeApi(t, (url, { stmt }) => {
    assert.equal(url, "/api/query/sql");
    assert.ok(stmt.includes(sourceUpdatedExpression()));
    const offset = Number(stmt.match(/LIMIT 4096 OFFSET (\d+)/)[1]);
    offsets.push(offset);
    if (!offset) return [child, ...Array.from({ length: 4095 }, (_, i) => doc(String(i)))];
    return [moved];
  });
  const result = await scanDatePrefixes(config({ mode: "include", directories: [oldDir] }));
  assert.deepEqual(offsets, [0, 4096]);
  assert.equal(result.scanned, 2);
  assert.deepEqual(result.changes.map((item) => item.id), ["leaf"]);
});

test("tree counts leaf documents and expands to the active editor's containing directory", (t) => {
  const editor = { dataset: {}, querySelector: () => ({ dataset: { nodeId: "leaf" } }) };
  globalThis.document = { querySelectorAll: () => [editor] };
  t.after(() => { delete globalThis.document; });
  const { roots, expanded } = buildScopeTree(workspace, getCurrentDocumentId(workspace.docsById));
  assert.deepEqual(roots.map((node) => [node.id, node.count]), [["c", 0], ["a", 1], ["b", 1]]);
  assert.deepEqual(expanded, new Set(["b", "home", "abc"]));
  const current = roots[2].children[0].children[0];
  assert.equal(current.current, true);
  assert.equal(current.count, 1);
  const html = renderTree(roots, expanded, resolve(config({ notebooks: ["b"] }), workspace.docsById));
  assert.match(html, /data-node="abc" checked disabled/);
  assert.match(html, /当前/);

  // When a descendant directory is checked, every unchecked ancestor renders indeterminate (dash).
  const partialHtml = renderTree(roots, new Set(), resolve(config({ directories: [oldDir] }), workspace.docsById));
  assert.match(partialHtml, /data-node="b"[^>]*data-indeterminate="true" aria-checked="mixed"/);
  assert.doesNotMatch(partialHtml, /data-node="a"[^>]*data-indeterminate/);
  const partialExpandedHtml = renderTree(roots, new Set(["b"]), resolve(config({ directories: [oldDir] }), workspace.docsById));
  assert.match(partialExpandedHtml, /data-node="home"[^>]*data-indeterminate="true" aria-checked="mixed"/);

  // When the active editor itself is a container directory, mark that directory itself.
  const dirTree = buildScopeTree(workspace, "abc");
  assert.equal(dirTree.roots[2].children[0].current, undefined);
  assert.equal(dirTree.roots[2].children[0].children[0].current, true);
  assert.deepEqual(dirTree.expanded, new Set(["b", "home"]));
});

test("checking a parent prunes moved descendant rules; document rules are independent", () => {
  const rules = config({ directories: [oldDir], documents: [{ docId: "leaf" }] });
  const root = buildScopeTree(workspace).roots[2];
  const live = resolve(rules, workspace.docsById);
  for (const node of [root, root.children[0]]) {
    const checked = toggleScopeNode(rules, node, true, live);
    assert.deepEqual(checked.directories.map((rule) => rule.docId), node === root ? [] : ["home"]);
    const unchecked = toggleScopeNode(checked, node, false, resolve(checked, workspace.docsById));
    assert.deepEqual(unchecked.directories, []);
    assert.deepEqual(unchecked.documents, rules.documents);
  }
  const other = toggleScopeNode(rules, { box: "a" }, true, live);
  assert.deepEqual(other.directories, [oldDir]);
});

test("closed notebooks and missing rules are removable; labels and paths are escaped", () => {
  const rules = config({
    notebooks: ["x", "gone"], directories: [{ docId: "lost", label: "<old>" }],
    documents: [{ docId: "shut", label: "Unavailable" }, { docId: "leaf", label: "Old name" }]
  });
  const resolved = resolve(rules, workspace.docsById, workspace.openBoxes);
  const html = ruleSections(workspace, resolved);
  assert.match(html, /已永久排除的文档/);
  assert.match(html, /Beta · \/Notes\/leaf/);
  assert.match(html, /Title leaf/);
  assert.match(html, /已关闭或找不到的规则/);
  assert.match(html, /Closed/);
  assert.match(html, /Unavailable/);
  assert.match(html, /&lt;old&gt;/);
  assert.doesNotMatch(html, /Old name/);
  for (const id of ["x", "gone", "lost", "shut"]) {
    assert.equal(html.split('data-id="' + id + '"').length - 1, 1, `expected single entry for ${id}`);
  }
});

test("preview order, escaping, permanent action visibility and empty include state", () => {
  const preview = buildPreview(buildWorkspace([child, doc("evil", { content: '<b>"hello"</b>' })], books), config());
  const html = mainBody(config(), preview, new Set(["evil"]));
  assert.ok(html.indexOf("Alpha") < html.indexOf("Beta"));
  assert.match(html, /&lt;b&gt;&quot;hello&quot;/);
  assert.match(html, /data-select="evil" checked/);
  assert.match(html, /永久排除/);
  const include = config({ mode: "include", notebooks: ["a"] });
  assert.doesNotMatch(mainBody(include, preview, new Set()), /永久排除/);
  assert.match(mainBody(config({ mode: "include" }), { changes: [] }, new Set()), /打开范围设置/);
  assert.match(mainBody(config(), { changes: [], scanned: 5 }, new Set()), /已扫描 5 篇文档/);
});

test("count confirmation uses the selection, with an exact threshold at 30", () => {
  assert.equal(canConfirm(0, "0"), false);
  assert.equal(canConfirm(30, ""), true);
  for (const text of ["", "031", "31.0", "32"]) assert.equal(canConfirm(31, text), false);
  assert.equal(canConfirm(31, " 31 "), true);
  assert.doesNotMatch(mainFooter(45, 30, true), /inputmode/);
  assert.match(mainFooter(45, 31, true), /输入 31 确认/);
  assert.match(mainFooter(45, 31, true), /已选 31 \/ 45 篇/);
});

test("only selected changes must match, across all six verification fields", () => {
  const { changes } = buildPreview(workspace, config());
  const selected = changes[0];
  assert.equal(verifySelectedChangesAgainstScan([selected], { changes: [selected] }), true);
  assert.equal(verifySelectedChangesAgainstScan(changes, { changes: [selected] }), false);
  for (const key of ["id", "box", "path", "title", "newTitle", "sourceUpdated"]) {
    const modified = { ...selected, [key]: "different" };
    assert.equal(verifySelectedChangesAgainstScan([selected], { changes: [modified] }), false, key);
  }
});

test("settings load live scope; changing mode persists and returning performs the first scan", async (t) => {
  const queries = [];
  fakeApi(t, (_, { stmt }) => {
    queries.push(stmt);
    return [moved, child];
  });
  const p = plugin();
  await p.openSetting();
  const panel = p.panel;
  assert.equal(panel.view, "scope");
  assert.match(panel.root.innerHTML, /刷新范围/);
  assert.doesNotMatch(queries[0], /source_updated/);
  panel.click({ action: "mode", mode: "include" });
  await p.saveQueue;
  assert.equal((await p.loadData("config.json")).mode, "include");
  await panel.click({ action: "back" });
  assert.match(queries[1], /source_updated/);
  assert.match(panel.root.innerHTML, /尚未选择刷新范围/);

  // Reopening scope with a saved subdirectory rule auto-expands its ancestor chain and marks ancestors indeterminate.
  const p2 = plugin({ directories: [oldDir] });
  await p2.openSetting();
  assert.equal(p2.panel.expanded.has("b"), true);
  assert.match(p2.panel.root.innerHTML, /data-node="b"[^>]*data-indeterminate="true"/);
});

test("top bar and command auto-scan; temporary choices reset and permanent rules survive reopening", async (t) => {
  fakeApi(t, () => [child, doc("other")]);
  const p = plugin();
  await p.top.callback();
  const panel = p.panel;
  assert.equal(panel.selected.size, 2);
  panel.click({ action: "update" });
  panel.dialog.listeners.input({ target: { matches: () => false, dataset: { select: "leaf" }, checked: false } });
  assert.equal(panel.confirming, false);
  assert.deepEqual([...panel.selected], ["other"]);
  panel.click({ action: "update" });
  panel.click({ action: "all" });
  assert.equal(panel.confirming, false);
  assert.equal(panel.selected.size, 2);
  panel.click({ action: "update" });
  panel.click({ action: "exclude", id: "other" });
  assert.equal(panel.confirming, false);
  assert.deepEqual([...panel.selected], ["leaf"]);
  assert.match(panel.root.innerHTML, /1 篇待更新 · 已排除 1 项/);
  await p.saveQueue;
  panel.click({ action: "all" });
  assert.equal(panel.selected.size, 0);
  await p.command.callback();
  assert.deepEqual([...p.panel.selected], ["leaf"]);
  assert.equal(p.panel.config.documents[0].docId, "other");
});

test("saves are serialized and an unsuccessful final edit restores the last saved snapshot", async (t) => {
  fakeApi(t, () => [child]);
  const p = plugin();
  await p.openSetting();
  const writes = [];
  let release;
  p.saveData = async (_, value) => {
    writes.push(value.mode);
    if (writes.length === 1) await new Promise((done) => { release = done; });
    else throw new Error("disk full");
  };
  p.panel.click({ action: "mode", mode: "include" });
  p.panel.click({ action: "mode", mode: "exclude" });
  await Promise.resolve();
  assert.deepEqual(writes, ["include"]);
  release();
  await p.saveQueue;
  assert.deepEqual(writes, ["include", "exclude"]);
  assert.equal(p.panel.config.mode, "include");
  assert.match(messages.at(-1)[0], /disk full/);
});

test("one stale selection invalidates the entire preview before any rename", async (t) => {
  const rows = [child, doc("other")];
  const calls = [];
  fakeApi(t, (url, { stmt }) => {
    calls.push([url, stmt]);
    return rows;
  });
  const p = plugin();
  await p.top.callback();
  rows[1] = doc("other", { source_updated: "20261221010204" });
  p.panel.click({ action: "update" });
  await p.panel.click({ action: "confirm" });
  assert.equal(calls.length, 2);
  assert.ok(calls.every(([url, stmt]) => url === "/api/query/sql" && stmt.includes("source_updated")));
  assert.match(p.panel.root.innerHTML, /未执行任何改名/);
  assert.equal(p.panel.preview.changes[1].sourceUpdated, "20261221010204");
});

test("successful execution sends only selected documents to renameDoc", async (t) => {
  const renamed = [];
  const rows = [child, doc("other")];
  fakeApi(t, (url, data) => {
    if (url === "/api/filetree/renameDoc") return renamed.push(data);
    return rows;
  });
  const p = plugin();
  p.startIndexCheck = async () => {};
  await p.top.callback();
  p.panel.selected.delete("other");
  rows[1] = doc("other", { content: "Updated elsewhere" });
  p.panel.click({ action: "update" });
  await p.panel.click({ action: "confirm" });
  assert.deepEqual(renamed, [{ notebook: "b", path: child.path, title: "261221-Title leaf" }]);
  assert.match(p.panel.root.innerHTML, /执行完成：更新 1 篇/);
  assert.match(p.panel.root.innerHTML, /Updated elsewhere/);
});

test("each 100-row batch verifies current metadata and runs at most four renames", async (t) => {
  const docs = Array.from({ length: 105 }, (_, i) => doc(String(i)));
  const { changes } = buildPreview(buildWorkspace(docs, books), config());
  const progress = [];
  const sizes = [];
  let active = 0;
  let peak = 0;
  fakeApi(t, async (url, data) => {
    if (url === "/api/query/sql") {
      const ids = [...data.stmt.matchAll(/'(\d+)'/g)].map((match) => Number(match[1]));
      sizes.push(ids.length);
      return ids.filter((i) => i !== 0).map((i) => i === 1 ? doc("1", { path: "/moved.sy" }) : docs[i]);
    }
    active++;
    peak = Math.max(active, peak);
    await new Promise((done) => setImmediate(done));
    active--;
    if (data.path === "/2.sy") throw new Error("rename failed");
  });
  const result = await executeChanges(changes, (done) => progress.push(done));
  assert.equal(peak, 4);
  assert.deepEqual(sizes, [100, 5]);
  assert.equal(progress[0], 2);
  assert.equal(progress.at(-1), 105);
  assert.ok(progress.every((value, i) => value === i + 2));
  assert.equal(result.renamed, 102);
  assert.equal(result.verificationMissing, 1);
  assert.equal(result.changedSincePreview, 1);
  assert.equal(result.errors, 1);
});

test("a failed second batch stops further writes but preserves the first batch for index checks", async (t) => {
  const rows = Array.from({ length: 101 }, (_, i) => doc(String(i)));
  const p = plugin();
  let batches = 0;
  let renamed = 0;
  let checked = [];
  p.startIndexCheck = async (items) => { checked = items; };
  fakeApi(t, (url, data) => {
    if (url === "/api/filetree/renameDoc") return ++renamed;
    if (data.stmt.includes("source_updated")) return rows;
    if (++batches === 2) throw new Error("SQL unavailable");
    return rows.slice(0, 100);
  });
  await p.top.callback();
  const panel = p.panel;
  panel.click({ action: "update" });
  const input = { matches: () => true, value: "100" };
  panel.dialog.input = input;
  panel.dialog.listeners.input({ target: input });
  assert.equal(panel.dialog.confirm.disabled, true);
  await panel.click({ action: "confirm" });
  assert.equal(batches, 0);
  input.value = " 101 ";
  panel.dialog.listeners.input({ target: input });
  assert.equal(panel.dialog.confirm.disabled, false);
  await panel.click({ action: "confirm" });
  assert.equal(renamed, 100);
  assert.equal(checked.length, 100);
  assert.deepEqual(panel.preview.changes.map((item) => item.id), ["100"]);
  assert.match(panel.root.innerHTML, /更新 100 篇，跳过 0 篇，失败 1 篇/);
  assert.match(panel.root.innerHTML, /复核失败.*SQL unavailable/);
});

test("index checks survive dialog close, report convergence and stop at 6 five-second intervals", async (t) => {
  let seconds = 0;
  t.mock.method(globalThis, "setTimeout", (done, ms) => {
    assert.equal(ms, 1000);
    seconds++;
    done();
  });
  const checks = [];
  let synced = true;
  fakeApi(t, (url, data) => {
    if (data.stmt.includes("source_updated")) return [child];
    checks.push(seconds);
    return synced ? [{ ...child, content: "new" }] : [child];
  });
  const p = plugin();
  await p.top.callback();
  const items = [{ id: "leaf", newTitle: "new" }];
  const running = p.startIndexCheck(items, () => {});
  p.panel.dialog.destroy();
  await running;
  assert.deepEqual(checks, [5]);
  assert.match(messages.at(-1)[0], /已收敛/);
  seconds = 0;
  checks.length = 0;
  synced = false;
  await p.startIndexCheck(items, () => {});
  assert.deepEqual(checks, [5, 10, 15, 20, 25, 30]);
  assert.match(messages.at(-1)[0], /30 秒/);
});

test("a new scan or plugin unload cancels the previous index check", async (t) => {
  const queries = [];
  fakeApi(t, (_, { stmt }) => {
    queries.push(stmt);
    return [child];
  });
  t.mock.method(globalThis, "setTimeout", (done) => done());
  const p = plugin();
  await p.top.callback();
  const check = () => p.startIndexCheck([{ id: "leaf", newTitle: "new" }], () => {});
  const first = check();
  await p.panel.scan();
  await first;
  const second = check();
  p.onunload();
  await second;
  assert.equal(queries.length, 2);
  assert.ok(queries.every((stmt) => stmt.includes("source_updated")));
});
