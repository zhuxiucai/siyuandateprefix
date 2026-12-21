const { Plugin, Dialog, showMessage } = require("siyuan");

const PREFIX_RE = /^\d{6}-/;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const UPDATED_RE = /^\d{14}$/;
const QUERY_PAGE_SIZE = 4096;
const RENAME_CONCURRENCY = 4;
const VERIFY_BATCH_SIZE = 100;
const SQL_ID_BATCH_SIZE = 300;
const INDEX_VERIFY_INTERVAL_SECONDS = 5;
const INDEX_VERIFY_MAX_ATTEMPTS = 6;

async function post(url, data) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data || {})
  });
  const json = await response.json();
  if (json.code !== 0) {
    throw new Error(`${url} failed: ${json.msg || JSON.stringify(json)}`);
  }
  return json.data;
}

async function sql(stmt) {
  return await post("/api/query/sql", { stmt });
}

function escapeSql(value) {
  return String(value || "").replace(/'/g, "''");
}

function escapeHtml(value) {
  return String(value || "").replace(/[&<>\"]/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;"
  }[char]));
}

function sourceUpdatedExpression() {
  // renameDoc updates the document row. Descendant blocks are not touched, so
  // their newest timestamp is a stable source for the content date prefix.
  return "COALESCE(MAX(CASE WHEN b.id <> d.id AND b.type <> 'd' THEN b.updated END), d.created)";
}

function buildDocumentsSql(limit = QUERY_PAGE_SIZE, offset = 0) {
  return `
SELECT d.id, d.box, d.path, d.hpath, d.content,
       ${sourceUpdatedExpression()} AS source_updated
FROM blocks d
LEFT JOIN blocks b ON b.root_id = d.id
WHERE d.type = 'd'
GROUP BY d.id, d.box, d.path, d.hpath, d.content, d.created
ORDER BY source_updated DESC, d.content ASC, d.id ASC
LIMIT ${limit} OFFSET ${offset};`;
}

function buildTreeSql(limit, offset) {
  return `SELECT id, box, path, hpath, content FROM blocks
WHERE type = 'd' ORDER BY id LIMIT ${limit} OFFSET ${offset};`;
}

async function loadAllPages(buildPageSql) {
  const rows = [];
  for (let offset = 0; ; offset += QUERY_PAGE_SIZE) {
    const page = await sql(buildPageSql(QUERY_PAGE_SIZE, offset));
    rows.push(...page);
    if (page.length < QUERY_PAGE_SIZE) return rows;
  }
}

function documentDirectory(path) {
  const value = String(path || "");
  return value.endsWith(".sy") ? value.slice(0, -3) : value;
}

function parentDirectory(path) {
  const lastSlash = String(path || "").lastIndexOf("/");
  return lastSlash > 0 ? path.slice(0, lastSlash) : "";
}

function cleanPreviewTitle(value) {
  return String(value || "").replace(/[\r\n]+/g, " ").trim();
}

function trim(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeScopeConfig(raw) {
  const list = (value) => Array.isArray(value) ? value : [];
  function rules(entries, directory) {
    const unique = new Map();
    for (const entry of list(entries)) {
      const docId = trim(entry?.docId);
      if (!docId || unique.has(docId)) continue;
      const rule = { box: trim(entry.box), docId, label: trim(entry.label) };
      if (directory) rule.pathPrefix = trim(entry.pathPrefix).replace(/\/+$/, "");
      unique.set(docId, rule);
    }
    return [...unique.values()];
  }
  return {
    version: 1,
    mode: trim(raw?.mode) === "include" ? "include" : "exclude",
    notebooks: [...new Set(list(raw?.notebooks).map(trim).filter(Boolean))],
    directories: rules(raw?.directories, true),
    documents: rules(raw?.documents, false)
  };
}

function documentRule(row) {
  return { box: row.box, docId: row.id, label: cleanPreviewTitle(row.content) || row.hpath || row.id };
}

function directoryRule(row) {
  return { ...documentRule(row), pathPrefix: documentDirectory(row.path) };
}

function resolveScopeConfig(config, docsById, openBoxes) {
  function resolve(rule, fromRow) {
    const row = docsById.get(rule.docId);
    return row && (!openBoxes || openBoxes.has(row.box))
      ? { ...fromRow(row), stale: false }
      : { ...rule, stale: true };
  }
  return {
    mode: config.mode,
    notebookSet: new Set(config.notebooks),
    directoryRules: config.directories.map((rule) => resolve(rule, directoryRule)),
    documentRules: config.documents.map((rule) => resolve(rule, documentRule)),
    documentIdSet: new Set(config.documents.map((rule) => rule.docId))
  };
}

function matchesDirectory(box, rowDir, rule) {
  return box === rule.box && !!rule.pathPrefix &&
    (rowDir === rule.pathPrefix || rowDir.startsWith(rule.pathPrefix + "/"));
}

function matchesScopeConfig(row, resolvedConfig) {
  const rowDir = documentDirectory(row.path);
  const matched = resolvedConfig.notebookSet.has(row.box) ||
    resolvedConfig.directoryRules.some((rule) => matchesDirectory(row.box, rowDir, rule)) ||
    resolvedConfig.documentIdSet.has(row.id);
  return resolvedConfig.mode === "include" ? matched : !matched;
}

function buildWorkspace(rows, notebooks) {
  const openNotebooks = notebooks.filter((nb) => !nb.closed).sort((a, b) =>
    (a.sort ?? 0) - (b.sort ?? 0) || a.name.localeCompare(b.name));
  return {
    notebooks, openNotebooks,
    openBoxes: new Set(openNotebooks.map((nb) => nb.id)),
    docsById: new Map(rows.map((row) => [row.id, row])),
    containerDirectories: new Set(rows.map((row) => parentDirectory(row.path)).filter(Boolean))
  };
}

async function loadWorkspace(buildPageSql) {
  const [rows, { notebooks }] = await Promise.all([
    loadAllPages(buildPageSql),
    post("/api/notebook/lsNotebooks", {})
  ]);
  if (!Array.isArray(notebooks)) throw new Error("无法读取笔记本列表");
  return buildWorkspace(rows, notebooks);
}

function addSkip(result, reason) {
  result.skipped++;
  result.skippedReasons[reason] = (result.skippedReasons[reason] || 0) + 1;
}

function nowMs() {
  return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
}

function buildPreview(workspace, config) {
  const { docsById, openBoxes, openNotebooks, containerDirectories } = workspace;
  const resolved = resolveScopeConfig(config, docsById, openBoxes);
  const result = {
    scanned: 0, skipped: 0, skippedReasons: {}, changes: [], openNotebooks
  };

  for (const row of docsById.values()) {
    if (!openBoxes.has(row.box) || !matchesScopeConfig(row, resolved)) continue;
    result.scanned++;
    const title = row.content || "";
    const sourceUpdated = String(row.source_updated || "");
    let reason = "";
    if (containerDirectories.has(documentDirectory(row.path))) reason = "目录型文档";
    else if (!UPDATED_RE.test(sourceUpdated)) reason = "无有效正文更新时间";
    else if (DATE_ONLY_RE.test(title)) reason = "日期型日记";
    else if (!title.trim() || title === "未命名" || title === "未命名文档") reason = "未命名文档";

    if (reason) {
      addSkip(result, reason);
      continue;
    }

    const newPrefix = sourceUpdated.slice(2, 8);
    const bareTitle = title.replace(PREFIX_RE, "");
    const oldPrefix = title === bareTitle ? "" : title.slice(0, 6);
    const newTitle = `${newPrefix}-${bareTitle}`;
    if (newTitle === title) {
      addSkip(result, "前缀已正确");
      continue;
    }

    result.changes.push({
      id: row.id, box: row.box, path: row.path, hpath: row.hpath,
      title, newTitle, sourceUpdated, bareTitle, oldPrefix, newPrefix
    });
  }
  return result;
}

async function scanDatePrefixes(config) {
  const startedAt = nowMs();
  const result = buildPreview(await loadWorkspace(buildDocumentsSql), config);
  result.elapsedMs = Math.round(nowMs() - startedAt);
  return result;
}

function verifySelectedChangesAgainstScan(selectedChanges, latest) {
  const byId = new Map(latest.changes.map((item) => [item.id, item]));
  const keys = ["id", "box", "path", "title", "newTitle", "sourceUpdated"];
  return selectedChanges.every((item) => {
    const live = byId.get(item.id);
    return live && keys.every((key) => item[key] === live[key]);
  });
}

async function renameDoc(box, path, title) {
  await post("/api/filetree/renameDoc", { notebook: box, path, title });
}

async function runWithConcurrency(items, handler, limit = RENAME_CONCURRENCY) {
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < items.length) {
      const item = items[nextIndex++];
      await handler(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

async function loadCurrentDocuments(ids) {
  const rows = [];
  for (let index = 0; index < ids.length; index += SQL_ID_BATCH_SIZE) {
    const batch = ids.slice(index, index + SQL_ID_BATCH_SIZE);
    const idList = batch.map((id) => `'${escapeSql(id)}'`).join(",");
    rows.push(...await sql(`
SELECT id, box, path, content, MAX(updated) AS current_updated
FROM blocks
WHERE type = 'd' AND id IN (${idList})
GROUP BY id
ORDER BY id
LIMIT ${batch.length};`));
  }
  return new Map(rows.map((row) => [row.id, row]));
}

async function executeChanges(changes, onProgress) {
  const result = {
    total: changes.length,
    renamed: 0,
    renamedItems: [],
    changedSincePreview: 0,
    verificationMissing: 0,
    errors: 0,
    details: []
  };

  for (let index = 0; index < changes.length; index += VERIFY_BATCH_SIZE) {
    const batch = changes.slice(index, index + VERIFY_BATCH_SIZE);
    let current;
    try {
      current = await loadCurrentDocuments(batch.map((item) => item.id));
    } catch (error) {
      // Earlier batches may already have succeeded and still need index checks.
      result.errors += changes.length - index;
      result.details.unshift(`分批复核失败，已停止更新：${error.message}`);
      break;
    }
    const verified = [];

    for (const item of batch) {
      const row = current.get(item.id);
      if (!row) {
        result.verificationMissing++;
        if (result.details.length < 100) {
          result.details.push(`已跳过（复核查询未返回）：${cleanPreviewTitle(item.title)}`);
        }
        continue;
      }
      if (row.content !== item.title || row.box !== item.box || row.path !== item.path) {
        result.changedSincePreview++;
        if (result.details.length < 100) {
          result.details.push(`已跳过（预览后发生变化）：${cleanPreviewTitle(item.title)}`);
        }
        continue;
      }
      verified.push(item);
    }

    let processed = index + batch.length - verified.length;
    if (processed > index) onProgress?.(processed, result);
    await runWithConcurrency(verified, async (item) => {
      try {
        await renameDoc(item.box, item.path, item.newTitle);
        result.renamed++;
        result.renamedItems.push(item);
      } catch (error) {
        result.errors++;
        if (result.details.length < 100) {
          result.details.push(`失败：${cleanPreviewTitle(item.title)} -> ${cleanPreviewTitle(item.newTitle)}\n${error.message}`);
        }
      }
      onProgress?.(++processed, result);
    });
  }

  return result;
}

// Each node counts non-container documents, including all nested descendants.
function buildScopeTree(workspace, currentId) {
  const { openNotebooks, openBoxes, docsById, containerDirectories } = workspace;
  const roots = openNotebooks.map((nb) => ({
    box: nb.id, id: nb.id, label: nb.name, children: [], count: 0
  }));
  const byBox = new Map(roots.map((root) => [root.box, root]));
  const byPath = new Map();
  for (const row of docsById.values()) {
    const dir = documentDirectory(row.path);
    if (openBoxes.has(row.box) && containerDirectories.has(dir)) {
      byPath.set(dir, { ...directoryRule(row), id: row.id, children: [], count: 0 });
    }
  }

  const expanded = new Set();
  for (const row of docsById.values()) {
    if (!openBoxes.has(row.box)) continue;
    const node = byPath.get(documentDirectory(row.path));
    let parent = byPath.get(parentDirectory(row.path)) || byBox.get(row.box);
    if (node) parent.children.push(node);
    if (row.id === currentId) {
      if (node) node.current = true;
      else if (parent?.docId) parent.current = true;
    }
    if (node && row.id !== currentId) continue;
    while (parent) {
      if (!node) parent.count++;
      if (row.id === currentId) expanded.add(parent.id);
      parent = parent.docId
        ? byPath.get(parentDirectory(parent.pathPrefix)) || byBox.get(row.box)
        : null;
    }
  }
  for (const node of [...roots, ...byPath.values()]) {
    node.children.sort((a, b) => a.label.localeCompare(b.label));
  }
  return { roots, expanded };
}

// Explicit single-document choices survive parent toggles. Nested directory
// choices are absorbed by a newly checked parent, using their live paths.
function toggleScopeNode(config, node, checked, resolved) {
  const next = normalizeScopeConfig(config);
  if (node.docId) {
    next.directories = next.directories.filter((rule) => rule.docId !== node.docId);
  } else {
    next.notebooks = next.notebooks.filter((id) => id !== node.box);
  }
  if (checked) {
    const absorbed = new Set(resolved.directoryRules.filter((rule) =>
      node.docId ? matchesDirectory(rule.box, rule.pathPrefix, node) : rule.box === node.box
    ).map((rule) => rule.docId));
    next.directories = next.directories.filter((rule) => !absorbed.has(rule.docId));
    if (node.docId) {
      const { box, docId, pathPrefix, label } = node;
      next.directories.push({ box, docId, pathPrefix, label });
    } else {
      next.notebooks.push(node.box);
    }
  }
  return next;
}

function getCurrentDocumentId(docsById) {
  if (typeof document === "undefined") return "";
  const visible = ".protyle:not(.fn__none)";
  const editors = [
    document.activeElement?.closest?.(visible),
    ...document.querySelectorAll(`.layout__wnd--active ${visible}, ${visible}.protyle--active`),
    ...document.querySelectorAll(visible)
  ];
  for (const editor of editors) {
    if (!editor) continue;
    const title = editor.querySelector(".protyle-title[data-node-id]");
    const background = editor.querySelector(".protyle-background[data-node-id]");
    for (const id of [title?.dataset.nodeId, background?.dataset.nodeId, editor.dataset.nodeId]) {
      if (docsById.has(id)) return id;
    }
  }
  return "";
}

function ruleCount(config) {
  return config.notebooks.length + config.directories.length + config.documents.length;
}

function scopeSummary(config) {
  const parts = [];
  if (config.notebooks.length) parts.push(`${config.notebooks.length} 个笔记本`);
  if (config.directories.length) parts.push(`${config.directories.length} 个目录`);
  if (config.documents.length) parts.push(`${config.documents.length} 篇文档`);
  const exclude = config.mode === "exclude";
  if (!parts.length) return exclude ? "当前未设置排除规则" : "尚未选择刷新范围";
  return (exclude ? "已排除 " : "仅限 ") + parts.join("、");
}

function canConfirm(count, value) {
  return count > 0 && (count <= 30 || value.trim() === String(count));
}

function icon(path, size = 14) {
  return `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 16 16"
    fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
    <path d="${path}"/></svg>`;
}

function button(action, text, options = "") {
  return `<button type="button" data-action="${action}" ${options}>${text}</button>`;
}

function mainHeader(config, preview, loading) {
  const count = ruleCount(config);
  const scope = config.mode === "include" ? `仅限 ${count} 项` : count ? `已排除 ${count} 项` : "全部范围";
  const n = preview?.changes.length;
  const summary = !preview ? "扫描失败" : n ? `${n} 篇待更新` :
    config.mode === "include" && !count ? "尚未选择刷新范围" : "全部已是最新";
  return `<header class="dpr-bar">
    <div><strong>日期前缀</strong><div class="dpr-meta">${loading ? "正在扫描……" : summary + " · " + scope}</div></div>
    <div class="dpr-actions">
      ${button("scan", icon("M14 6a6 6 0 1 0-.35 5M14 2v4h-4", 16), 'aria-label="重新扫描" title="重新扫描"')}
      ${button("scope", icon("M2 5h3m3 0h6M2 11h6m3 0h3M5 5a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0M8 11a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0") + "范围")}
    </div></header>`;
}

function candidateRow(item, selected, exclude) {
  const id = escapeHtml(item.id);
  const tooltip = escapeHtml(`${item.hpath || ""}\n${item.title} -> ${item.newTitle}`);
  return `<div class="dpr-row dpr-candidate">
    <label title="${tooltip}">
      <input type="checkbox" data-select="${id}" ${selected ? "checked" : ""}>
      <span class="dpr-diff">
        <s>${escapeHtml(item.oldPrefix)}</s><span>${item.oldPrefix ? "→" : "+"}</span>
        <b>${escapeHtml(item.newPrefix)}</b>
      </span>
      <span class="dpr-truncate">${escapeHtml(cleanPreviewTitle(item.bareTitle))}</span>
    </label>
    ${exclude ? button("exclude", "永久排除", `class="dpr-exclude" data-id="${id}"`) : ""}
  </div>`;
}

function mainBody(config, preview, selected) {
  if (!preview) return "";
  if (config.mode === "include" && !ruleCount(config)) {
    return `<div class="dpr-empty"><strong>尚未选择刷新范围</strong>
      在「范围」中勾选需要刷新的笔记本或目录。
      ${button("scope", "打开范围设置")}</div>`;
  }
  if (!preview.changes.length) {
    return `<div class="dpr-empty">${icon("M2.5 8.5l3.5 3.5 7.5-8", 26)}
      <strong>全部已是最新</strong>已扫描 ${preview.scanned} 篇文档</div>`;
  }
  const groups = new Map(preview.openNotebooks.map((nb) => [nb.id, []]));
  for (const item of preview.changes) groups.get(item.box).push(item);
  return preview.openNotebooks.map((nb) => {
    const rows = groups.get(nb.id);
    if (!rows.length) return "";
    return `<div class="dpr-heading"><span class="dpr-truncate">${escapeHtml(nb.name)}</span>${rows.length}</div>
      <div class="dpr-card">${rows.map((item) =>
        candidateRow(item, selected.has(item.id), config.mode === "exclude")).join("")}</div>`;
  }).join("");
}

function mainFooter(total, count, confirming) {
  const all = count === total;
  const input = count > 30 ? `<input class="dpr-number" inputmode="numeric" autocomplete="off"
    placeholder="输入 ${count} 确认" aria-label="输入待更新数量确认">` : "";
  return `<div class="dpr-actions">已选 ${all ? count : count + " / " + total} 篇
    ${button("all", all ? "取消全选" : "全选", total ? "" : "disabled")}</div>
    <div class="dpr-actions">${confirming
      ? input + button("cancel", "取消") + button("confirm", `确认更新 ${count} 篇`,
        `class="dpr-danger" ${count > 30 ? "disabled" : ""}`)
      : button("update", `更新 ${count} 篇`, `class="dpr-primary" ${count ? "" : "disabled"}`)}
    </div>`;
}

function scopeHeader(mode) {
  const exclude = mode === "exclude";
  return `<header class="dpr-nav">
    ${button("back", icon("M10 3L5 8l5 5") + "返回")}
    <strong>刷新范围</strong>
    <div class="dpr-segments">
      ${button("mode", "排除所选", `data-mode="exclude" aria-pressed="${exclude}"`)}
      ${button("mode", "仅限所选", `data-mode="include" aria-pressed="${!exclude}"`)}
    </div></header>
    <div class="dpr-helper">${exclude
      ? "勾选的笔记本或目录（含子文档）将被跳过，修改即时保存。"
      : "仅刷新勾选的笔记本或目录（含子文档），修改即时保存。"}</div>`;
}

function renderTree(roots, expanded, resolved) {
  const checkedIds = new Set(resolved.directoryRules.map((rule) => rule.docId));
  function hasSelectedDescendant(node) {
    return node.children.some((child) => checkedIds.has(child.id) || hasSelectedDescendant(child));
  }
  function renderNode(node, depth, inherited) {
    const checked = inherited || (node.docId ? checkedIds.has(node.id) : resolved.notebookSet.has(node.box));
    const partial = !checked && hasSelectedDescendant(node);
    const open = expanded.has(node.id);
    const id = escapeHtml(node.id);
    const toggle = node.children.length ? button("expand", icon(open ? "M3 6l5 5 5-5" : "M6 3l5 5-5 5"),
      `data-id="${id}" aria-expanded="${open}" aria-label="${open ? "收起" : "展开"}${escapeHtml(node.label)}"`) : "";
    const children = open ? node.children.map((child) => renderNode(child, depth + 1, checked)).join("") : "";
    return `<div class="dpr-row" style="--dpr-depth:${depth}">
      <span class="dpr-chevron">${toggle}</span>
      <label><input type="checkbox" data-node="${id}" ${checked ? "checked" : ""} ${inherited ? "disabled" : ""} ${partial ? 'data-indeterminate="true" aria-checked="mixed"' : ""}>
        <span class="dpr-truncate" title="${escapeHtml(node.label)}">${escapeHtml(node.label)}</span>
        ${node.current ? '<span class="dpr-badge">当前</span>' : ""}
      </label>
      <span class="dpr-meta" title="含子目录，不计目录型文档">${node.count} 篇</span>
    </div>${children}`;
  }
  return roots.length
    ? `<div class="dpr-card">${roots.map((node) => renderNode(node, 0, false)).join("")}</div>`
    : '<div class="dpr-meta">没有打开的笔记本</div>';
}

function ruleSections(workspace, resolved) {
  const names = new Map(workspace.notebooks.map((nb) => [nb.id, nb.name]));
  function entry(type, id, label, tag, detail = "") {
    return `<div class="dpr-row">
      ${tag ? `<span class="dpr-tag">${tag}</span>` : ""}
      <div class="dpr-info"><div class="dpr-truncate">${escapeHtml(label || id)}</div>
        ${detail ? `<div class="dpr-meta dpr-truncate" title="${escapeHtml(detail)}">${escapeHtml(detail)}</div>` : ""}
      </div>${button("remove", "移出", `data-type="${type}" data-id="${escapeHtml(id)}"`)}
    </div>`;
  }
  function section(title, rows) {
    return rows.length ? `<div class="dpr-heading">${title}</div><div class="dpr-card">${rows.join("")}</div>` : "";
  }
  const stale = [];
  for (const id of resolved.notebookSet) {
    if (!workspace.openBoxes.has(id)) stale.push(entry("notebooks", id, names.get(id), "笔记本"));
  }
  for (const rule of resolved.directoryRules) {
    if (rule.stale) stale.push(entry("directories", rule.docId, rule.label, "目录"));
  }
  const documents = [];
  for (const rule of resolved.documentRules) {
    const { docId, label, box } = rule;
    if (rule.stale) {
      stale.push(entry("documents", docId, label, "文档"));
    } else {
      const detail = `${names.get(box)} · ${workspace.docsById.get(docId).hpath || label}`;
      documents.push(entry("documents", docId, label, "", detail));
    }
  }
  return section(resolved.mode === "exclude" ? "已永久排除的文档" : "已单独包含的文档", documents) +
    section("已关闭或找不到的规则", stale);
}

class DatePrefixRefreshPlugin extends Plugin {
  onload() {
    this.unloaded = false;
    this.saveQueue = Promise.resolve();
    this.indexCheckRun = (this.indexCheckRun || 0) + 1;
    this.addIcons(`<symbol id="iconDatePrefixRefresh" viewBox="0 0 32 32"><path d="M8 4h2v4H8V4zm14 0h2v4h-2V4z"/><path d="M6 7h20a2 2 0 0 1 2 2v17a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2zm0 7v12h20V14H6zm0-2h20V9H6v3z"/><path d="M10 17h5v2h-3v2h3v2h-5v-2h3v-2h-3v-2zm8 0h2v6h-2v-6zm3 0h2v6h-2v-6z"/></symbol>`);

    this.addTopBar({
      icon: "iconDatePrefixRefresh",
      title: "刷新文档日期前缀",
      position: "right",
      callback: () => this.openDialog("main")
    });

    this.addCommand({
      langKey: "refreshDatePrefix",
      langText: "刷新文档日期前缀",
      hotkey: "",
      callback: () => this.openDialog("main")
    });
  }

  onunload() {
    this.unloaded = true;
    this.indexCheckRun++;
    this.panel?.dialog.destroy();
  }

  openSetting() {
    return this.openDialog("scope");
  }

  async openDialog(view) {
    if (this.executing || this.panel?.busy) return;
    this.panel?.dialog.destroy();
    const panel = new RefreshPanel(this, view);
    this.panel = panel;
    await panel.load();
  }

  saveScope(config) {
    // Queue immutable snapshots. One failed write must not block later edits.
    const write = this.saveQueue.then(() => this.saveData("config.json", config));
    this.saveQueue = write.catch(() => {});
    return write;
  }

  async startIndexCheck(renamedItems, report) {
    if (!renamedItems.length || this.unloaded) return;
    const token = ++this.indexCheckRun;
    const ids = renamedItems.map((item) => item.id);
    const total = ids.length;
    let converged = 0;
    let errorText = "";
    for (let attempt = 1; attempt <= INDEX_VERIFY_MAX_ATTEMPTS; attempt++) {
      for (let seconds = INDEX_VERIFY_INTERVAL_SECONDS; seconds > 0; seconds--) {
        if (this.indexCheckRun !== token) return;
        report(`${errorText || `思源索引同步中：${converged} / ${total}`}，${seconds} 秒后复核。`);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      if (this.indexCheckRun !== token) return;
      try {
        const current = await loadCurrentDocuments(ids);
        if (this.indexCheckRun !== token) return;
        converged = renamedItems.filter((item) => current.get(item.id)?.content === item.newTitle).length;
        errorText = "";
      } catch (error) {
        if (this.indexCheckRun !== token) return;
        errorText = `索引复核失败：${error.message}`;
      }
      if (converged === total) {
        const message = `思源索引已收敛：${total} / ${total}`;
        report(message);
        showMessage(message, 5000, "info");
        return;
      }
    }
    const message = errorText || `等待约 30 秒后仍有 ${total - converged} 篇未进入索引，可稍后重新扫描。`;
    report(message);
    showMessage(escapeHtml(message), 8000, errorText ? "error" : "info");
  }
}

class RefreshPanel {
  constructor(plugin, view) {
    this.plugin = plugin;
    this.view = view;
    this.config = normalizeScopeConfig();
    this.selected = new Set();
    this.busy = true;
    this.dialog = new Dialog({
      title: "",
      content: '<div class="dpr-panel" aria-label="日期前缀"></div>',
      width: "min(680px, 96vw)",
      height: "min(600px, 86vh)",
      destroyCallback: () => {
        if (plugin.panel === this) plugin.panel = null;
      }
    });
    this.root = this.dialog.element.querySelector(".dpr-panel");
    this.root.addEventListener("click", (event) => {
      const target = event.target.closest("button[data-action]");
      if (target && !target.disabled && !this.busy) this.click(target.dataset);
    });
    this.root.addEventListener("input", ({ target }) => {
      if (this.busy) return;
      if (target.matches(".dpr-number")) {
        this.root.querySelector('[data-action="confirm"]').disabled = !canConfirm(this.selected.size, target.value);
      } else if (target.dataset.select) {
        const id = target.dataset.select;
        if (target.checked) this.selected.add(id);
        else this.selected.delete(id);
        this.confirming = false;
        this.renderFooter();
      } else if (target.dataset.node && !target.disabled) {
        const id = target.dataset.node;
        const row = this.workspace.docsById.get(id);
        const node = row ? directoryRule(row) : { box: id };
        this.save(toggleScopeNode(this.config, node, target.checked, this.resolved));
      }
    });
  }

  async load() {
    this.busy = true;
    this.loading = true;
    this.banner = "";
    this.render();
    try {
      await this.plugin.saveQueue;
      this.config = normalizeScopeConfig(await this.plugin.loadData("config.json"));
      this.saved = this.config;
    } catch (error) {
      this.busy = this.loading = false;
      this.root.innerHTML = `<div class="dpr-empty">读取范围设置失败：${escapeHtml(error.message)}
        ${button("retry", "重试")}</div>`;
      return;
    }
    if (this.plugin.panel !== this) return;
    if (this.view === "scope") await this.openScope();
    else await this.scan();
  }

  async scan() {
    this.plugin.indexCheckRun++;
    this.view = "main";
    this.confirming = this.dirty = false;
    this.preview = null;
    this.selected.clear();
    this.busy = this.loading = true;
    this.banner = "";
    this.render();
    try {
      this.setPreview(await scanDatePrefixes(this.config));
    } catch (error) {
      this.banner = `扫描失败：${error.message}`;
    } finally {
      this.busy = this.loading = false;
      this.render();
    }
  }

  setPreview(preview) {
    this.preview = preview;
    this.selected = new Set(preview.changes.map((item) => item.id));
    this.confirming = false;
  }

  async openScope() {
    this.view = "scope";
    this.confirming = false;
    this.busy = this.loading = true;
    this.scopeError = "";
    this.workspace = null;
    this.render();
    try {
      const workspace = await loadWorkspace(buildTreeSql);
      this.workspace = workspace;
      const tree = buildScopeTree(workspace, getCurrentDocumentId(workspace.docsById));
      this.roots = tree.roots;
      this.expanded = tree.expanded;
      const resolved = resolveScopeConfig(this.config, workspace.docsById, workspace.openBoxes);
      const checkedDirs = new Set(resolved.directoryRules.map((rule) => rule.docId));
      const expandSelectedAncestors = (node) => {
        let hit = checkedDirs.has(node.id);
        for (const child of node.children) {
          if (expandSelectedAncestors(child)) {
            this.expanded.add(node.id);
            hit = true;
          }
        }
        return hit;
      };
      for (const root of this.roots) expandSelectedAncestors(root);
    } catch (error) {
      this.scopeError = `加载刷新范围失败：${error.message}`;
    } finally {
      this.busy = this.loading = false;
      this.render();
      this.root.querySelector(".dpr-badge")?.scrollIntoView({ block: "nearest" });
    }
  }

  save(config) {
    const snapshot = normalizeScopeConfig(config);
    this.config = snapshot;
    this.confirming = false;
    this.saving = true;
    if (this.view === "scope") this.dirty = true;
    this.render();
    this.plugin.saveScope(snapshot).then(() => {
      this.saved = snapshot;
      if (this.config !== snapshot) return;
      this.saving = false;
      this.updateSaveControls();
    }, (error) => {
      showMessage(`范围保存失败：${escapeHtml(error.message)}`, 6000, "error");
      if (this.config !== snapshot) return;
      this.saving = false;
      this.config = this.saved;
      if (this.plugin.panel !== this) return;
      if (this.view === "main") void this.scan();
      else this.render();
    });
  }

  updateSaveControls() {
    for (const control of this.root.querySelectorAll('[data-action="scan"], [data-action="scope"], [data-action="back"], [data-action="update"]')) {
      control.disabled = this.saving || this.busy || (control.dataset.action === "update" && !this.selected.size);
    }
  }

  click({ action, mode, type, id }) {
    const config = this.config;
    switch (action) {
      case "retry": return this.load();
      case "scan": return this.scan();
      case "scope": return this.openScope();
      case "back":
        if (this.dirty || !this.preview) return this.scan();
        this.view = "main";
        return this.render();
      case "mode":
        if (mode !== config.mode) this.save({ ...config, mode });
        return;
      case "expand":
        if (this.expanded.has(id)) this.expanded.delete(id);
        else this.expanded.add(id);
        return this.render();
      case "remove":
        return this.save({ ...config, [type]: config[type].filter((rule) =>
          (type === "notebooks" ? rule : rule.docId) !== id) });
      case "clear":
        return this.save({ mode: config.mode });
      case "exclude": {
        const item = this.preview.changes.find((change) => change.id === id);
        if (!item || config.mode !== "exclude") return;
        this.preview.changes = this.preview.changes.filter((change) => change !== item);
        this.preview.scanned--;
        this.selected.delete(id);
        const rule = { box: item.box, docId: id, label: cleanPreviewTitle(item.title) };
        return this.save({ ...config, documents: [...config.documents, rule] });
      }
      case "all":
        this.confirming = false;
        if (this.selected.size === this.preview.changes.length) this.selected.clear();
        else this.setPreview(this.preview);
        return this.render();
      case "update":
      case "cancel":
        this.confirming = action === "update";
        this.renderFooter();
        this.root.querySelector('.dpr-number, [data-action="cancel"], [data-action="update"]')?.focus();
        return;
      case "confirm":
        return this.execute();
    }
  }

  async execute() {
    const input = this.root.querySelector(".dpr-number");
    if (!this.confirming || this.busy || this.saving || !canConfirm(this.selected.size, input?.value || "")) return;
    const selectedChanges = this.preview.changes.filter((item) => this.selected.has(item.id));
    this.plugin.indexCheckRun++;
    this.plugin.executing = this.busy = true;
    this.confirming = false;
    this.banner = "正在复核所选文档……";
    this.render();
    try {
      const latest = await scanDatePrefixes(this.config);
      if (this.plugin.unloaded) return;
      if (!verifySelectedChangesAgainstScan(selectedChanges, latest)) {
        this.setPreview(latest);
        this.banner = "所选文档已变化，未执行任何改名。预览已刷新，请重新核对并确认。";
        if (!this.root.isConnected) showMessage(this.banner, 6000, "error");
        return;
      }
      const progress = (done) => this.setBanner(`正在执行：${done} / ${selectedChanges.length}……`);
      progress(0);
      const result = await executeChanges(selectedChanges, progress);
      const skipped = result.changedSincePreview + result.verificationMissing;
      const summary = `执行完成：更新 ${result.renamed} 篇，跳过 ${skipped} 篇，失败 ${result.errors} 篇。`;
      const renamed = new Set(result.renamedItems.map((item) => item.id));
      this.preview = latest;
      this.preview.changes = latest.changes.filter((item) => !renamed.has(item.id));
      this.selected.clear();
      this.banner = [summary, ...result.details].join("\n");
      showMessage(summary, 6000, result.errors ? "error" : "info");
      const completion = this.banner;
      void this.plugin.startIndexCheck(result.renamedItems, (status) =>
        this.setBanner(`${completion}\n${status}`));
    } catch (error) {
      this.banner = `执行失败：${error.message}。请重新扫描。`;
      this.selected.clear();
      showMessage(escapeHtml(this.banner), 6000, "error");
    } finally {
      this.plugin.executing = this.busy = false;
      this.render();
    }
  }

  setBanner(message) {
    this.banner = message;
    const target = this.root.querySelector(".dpr-banner");
    if (target && this.root.isConnected && this.view === "main") target.textContent = message;
  }

  renderFooter() {
    this.root.querySelector(".dpr-footer").innerHTML =
      mainFooter(this.preview?.changes.length || 0, this.selected.size, this.confirming);
    this.updateSaveControls();
  }

  render() {
    const scope = this.view === "scope";
    const oldBody = this.root.querySelector(".dpr-body");
    const scroll = this.loading ? 0 : oldBody?.scrollTop || 0;
    const active = this.root.querySelector(":focus");
    const config = this.config;
    const message = scope ? this.scopeError : this.banner;
    let body = "";
    if (this.loading) {
      body = `<div class="dpr-empty">${scope ? "正在加载刷新范围……" : "正在扫描文档……"}</div>`;
    } else if (!scope) {
      body = mainBody(config, this.preview, this.selected);
    } else if (this.workspace) {
      this.resolved = resolveScopeConfig(config, this.workspace.docsById, this.workspace.openBoxes);
      body = renderTree(this.roots, this.expanded, this.resolved) + ruleSections(this.workspace, this.resolved);
    } else {
      body = `<div class="dpr-empty">${button("scope", "重试")}</div>`;
    }
    this.root.innerHTML = `${scope ? scopeHeader(config.mode) : mainHeader(config, this.preview, this.loading)}
      ${message ? `<div class="dpr-banner" role="status">${escapeHtml(message)}</div>` : ""}
      <div class="dpr-body">${body}</div>
      <footer class="dpr-footer">${scope
        ? `<span class="dpr-truncate">${scopeSummary(config)}</span>${button("clear", "清空规则", ruleCount(config) ? "" : "disabled")}`
        : mainFooter(this.preview?.changes.length || 0, this.selected.size, this.confirming)}</footer>`;
    this.root.querySelector(".dpr-body").scrollTop = scroll;
    for (const box of this.root.querySelectorAll('input[data-indeterminate="true"]')) {
      box.indeterminate = true;
    }
    if (this.busy) {
      for (const control of this.root.querySelectorAll("button, input")) control.disabled = true;
    } else {
      this.updateSaveControls();
      if (active) {
        const key = JSON.stringify(active.dataset);
        const control = Array.from(this.root.querySelectorAll("button, input"))
          .find((el) => JSON.stringify(el.dataset) === key);
        control?.focus({ preventScroll: true });
      }
    }
  }
}

DatePrefixRefreshPlugin._internals = {
  normalizeScopeConfig, resolveScopeConfig, matchesScopeConfig, matchesDirectory,
  documentDirectory, parentDirectory, sourceUpdatedExpression, buildDocumentsSql,
  buildWorkspace, loadWorkspace, buildTreeSql, buildScopeTree, toggleScopeNode,
  getCurrentDocumentId, buildPreview, scanDatePrefixes, verifySelectedChangesAgainstScan,
  executeChanges, loadCurrentDocuments, canConfirm, mainBody, mainFooter, renderTree,
  ruleSections, RefreshPanel
};

module.exports = DatePrefixRefreshPlugin;
