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

function pad2(value) {
  return String(value).padStart(2, "0");
}

function toTimestamp(date) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}000000`;
}

function subtractCalendarMonths(date, months) {
  const result = new Date(date);
  const originalDay = result.getDate();
  result.setDate(1);
  result.setMonth(result.getMonth() - months);
  const lastDay = new Date(result.getFullYear(), result.getMonth() + 1, 0).getDate();
  result.setDate(Math.min(originalDay, lastDay));
  return result;
}

function cutoffForScope(scope) {
  if (scope.kind === "recent") {
    return toTimestamp(new Date(Date.now() - scope.days * 24 * 60 * 60 * 1000));
  }
  if (scope.kind === "recentMonths") {
    return toTimestamp(subtractCalendarMonths(new Date(), scope.months));
  }
  return "";
}

function sourceUpdatedExpression() {
  // renameDoc updates the document row. Descendant blocks are not touched, so
  // their newest timestamp is a stable source for the content date prefix.
  return "COALESCE(MAX(CASE WHEN b.id <> d.id AND b.type <> 'd' THEN b.updated END), d.created)";
}

function buildDocumentsSql(scope, limit = QUERY_PAGE_SIZE, offset = 0) {
  const where = ["d.type = 'd'"];
  if (scope.kind === "notebook" && scope.box) {
    where.push(`d.box = '${escapeSql(scope.box)}'`);
  }

  const sourceUpdated = sourceUpdatedExpression();
  const cutoff = cutoffForScope(scope);
  const having = cutoff ? `HAVING ${sourceUpdated} >= '${cutoff}'` : "";

  return `
SELECT d.id, d.box, d.path, d.hpath, d.content,
       ${sourceUpdated} AS source_updated
FROM blocks d
LEFT JOIN blocks b ON b.root_id = d.id
WHERE ${where.join(" AND ")}
GROUP BY d.id, d.box, d.path, d.hpath, d.content, d.created
${having}
ORDER BY source_updated DESC, d.content ASC, d.id ASC
LIMIT ${limit} OFFSET ${offset};`;
}

function buildDocumentPathsSql(limit = QUERY_PAGE_SIZE, offset = 0) {
  return `SELECT path FROM blocks WHERE type = 'd' ORDER BY path ASC LIMIT ${limit} OFFSET ${offset};`;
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

function addSkip(result, reason) {
  result.skipped++;
  result.skippedReasons[reason] = (result.skippedReasons[reason] || 0) + 1;
}

function nowMs() {
  return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
}

async function scanDatePrefixes(scope) {
  const startedAt = nowMs();
  const [rows, documentPaths] = await Promise.all([
    loadAllPages((limit, offset) => buildDocumentsSql(scope, limit, offset)),
    loadAllPages((limit, offset) => buildDocumentPathsSql(limit, offset))
  ]);
  const containerDirectories = new Set(
    documentPaths.map((row) => parentDirectory(row.path)).filter(Boolean)
  );
  const result = {
    scanned: rows.length,
    skipped: 0,
    skippedReasons: {},
    changes: [],
    elapsedMs: 0
  };

  for (const row of rows) {
    const title = row.content || "";
    const sourceUpdated = row.source_updated || "";
    let reason = containerDirectories.has(documentDirectory(row.path)) ? "目录型文档" : "";

    if (!UPDATED_RE.test(sourceUpdated)) reason = "无有效正文更新时间";
    else if (DATE_ONLY_RE.test(title)) reason = "日期型日记";
    else if (!title || title === "未命名" || title === "未命名文档") reason = "未命名文档";

    if (reason) {
      addSkip(result, reason);
      continue;
    }

    const desiredPrefix = sourceUpdated.slice(2, 8);
    const bareTitle = title.replace(PREFIX_RE, "");
    const newTitle = `${desiredPrefix}-${bareTitle}`;
    if (newTitle === title) {
      addSkip(result, "前缀已正确");
      continue;
    }

    result.changes.push({
      id: row.id,
      box: row.box,
      path: row.path,
      title,
      newTitle,
      sourceUpdated
    });
  }

  result.elapsedMs = Math.round(nowMs() - startedAt);
  return result;
}

function previewSignature(result) {
  return result.changes.map((item) => [
    item.id,
    item.box,
    item.path,
    item.title,
    item.newTitle,
    item.sourceUpdated
  ].join("\u001f")).join("\u001e");
}

function cleanPreviewTitle(value) {
  return String(value || "").replace(/[\r\n]+/g, " ");
}

function previewText(result) {
  return result.changes.map((item, index) => (
    `${index + 1}. ${cleanPreviewTitle(item.title)}  ->  ${cleanPreviewTitle(item.newTitle)}`
  )).join("\n");
}

async function getCurrentNotebookId() {
  const active = document.querySelector(".layout-tab-container .protyle:not(.fn__none) .protyle-title")
    || document.querySelector(".protyle:not(.fn__none) .protyle-title")
    || document.querySelector(".protyle-title");
  const protyle = active && active.closest(".protyle");
  return protyle && protyle.dataset ? protyle.dataset.notebookId : "";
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
    const current = await loadCurrentDocuments(batch.map((item) => item.id));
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
    });

    if (onProgress) {
      onProgress(Math.min(index + batch.length, changes.length), result);
    }
  }

  return result;
}

function scopeLabel(scope) {
  if (scope.kind === "recent") return `最近 ${scope.days} 天`;
  if (scope.kind === "recentMonths") return `最近 ${scope.months} 个月`;
  if (scope.kind === "notebook") return "当前笔记本";
  return "全部笔记本";
}

class DatePrefixRefreshPlugin extends Plugin {
  onload() {
    this.indexCheckRun = (this.indexCheckRun || 0) + 1;
    this.addIcons(`<symbol id="iconDatePrefixRefresh" viewBox="0 0 32 32"><path d="M8 4h2v4H8V4zm14 0h2v4h-2V4z"/><path d="M6 7h20a2 2 0 0 1 2 2v17a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2zm0 7v12h20V14H6zm0-2h20V9H6v3z"/><path d="M10 17h5v2h-3v2h3v2h-5v-2h3v-2h-3v-2zm8 0h2v6h-2v-6zm3 0h2v6h-2v-6z"/></symbol>`);

    this.addTopBar({
      icon: "iconDatePrefixRefresh",
      title: "刷新文档日期前缀",
      position: "right",
      callback: () => this.openScopeDialog()
    });

    this.addCommand({
      langKey: "refreshDatePrefix",
      langText: "刷新文档日期前缀",
      hotkey: "",
      callback: () => this.openScopeDialog()
    });
  }

  onunload() {
    this.indexCheckRun += 1;
  }

  async openScopeDialog() {
    const dialog = new Dialog({
      title: "日期前缀扫描与预览",
      content: `<div class="date-prefix-refresh-dialog">
        <div class="date-prefix-refresh-scopes">
          <button class="b3-button b3-button--outline" data-scope="recent7">扫描最近 7 天</button>
          <button class="b3-button b3-button--outline" data-scope="recent30">扫描最近 30 天</button>
          <span class="date-prefix-refresh-months">
            <span>最近</span>
            <input class="b3-text-field" data-months type="number" min="1" max="120" step="1" value="3" aria-label="月份数">
            <span>个月</span>
            <button class="b3-button b3-button--outline" data-scope="recentMonths">扫描预览</button>
          </span>
          <button class="b3-button b3-button--outline" data-scope="notebook">扫描当前笔记本</button>
          <button class="b3-button b3-button--outline" data-scope="all">扫描全部笔记本</button>
        </div>
        <div class="date-prefix-refresh-status" data-status>选择范围后开始只读扫描。</div>
        <div class="date-prefix-refresh-preview fn__none" data-preview-panel>
          <textarea class="b3-text-field date-prefix-refresh-list" data-preview-list readonly spellcheck="false"></textarea>
          <div class="date-prefix-refresh-confirm" data-confirm-panel>
            <label>输入候选数量 <strong data-confirm-count></strong> 以确认：</label>
            <input class="b3-text-field" data-confirm-input inputmode="numeric" autocomplete="off">
            <button class="b3-button date-prefix-refresh-execute" data-execute disabled>确认执行改名</button>
          </div>
        </div>
      </div>`,
      width: "820px",
      height: "640px"
    });

    const statusEl = dialog.element.querySelector("[data-status]");
    const previewPanel = dialog.element.querySelector("[data-preview-panel]");
    const previewList = dialog.element.querySelector("[data-preview-list]");
    const confirmPanel = dialog.element.querySelector("[data-confirm-panel]");
    const confirmCount = dialog.element.querySelector("[data-confirm-count]");
    const confirmInput = dialog.element.querySelector("[data-confirm-input]");
    const executeButton = dialog.element.querySelector("[data-execute]");
    const scopeButtons = Array.from(dialog.element.querySelectorAll("button[data-scope]"));
    const monthsInput = dialog.element.querySelector("input[data-months]");
    let previewState = null;
    let busy = false;

    const cancelIndexCheck = () => {
      this.indexCheckRun += 1;
    };

    const renderIndexStatus = (runToken, target, message) => {
      if (this.indexCheckRun !== runToken || !target || !target.isConnected) return;
      target.textContent = message;
    };

    const startIndexCheck = (renamedItems, target) => {
      if (!renamedItems.length) return;
      const runToken = ++this.indexCheckRun;
      const ids = renamedItems.map((item) => item.id);
      const total = renamedItems.length;
      let converged = 0;

      void (async () => {
        for (let attempt = 1; attempt <= INDEX_VERIFY_MAX_ATTEMPTS; attempt++) {
          for (let remaining = INDEX_VERIFY_INTERVAL_SECONDS; remaining > 0; remaining--) {
            if (this.indexCheckRun !== runToken) return;
            renderIndexStatus(
              runToken,
              target,
              `思源索引后台同步中：${converged} / ${total} 已收敛，${remaining} 秒后复核。可关闭窗口或继续使用思源。`
            );
            await new Promise((resolve) => setTimeout(resolve, 1000));
          }

          if (this.indexCheckRun !== runToken) return;
          try {
            const current = await loadCurrentDocuments(ids);
            converged = renamedItems.reduce((count, item) => (
              current.get(item.id)?.content === item.newTitle ? count + 1 : count
            ), 0);
          } catch (error) {
            if (this.indexCheckRun !== runToken) return;
            const detail = error.message || String(error);
            if (attempt < INDEX_VERIFY_MAX_ATTEMPTS) {
              renderIndexStatus(
                runToken,
                target,
                `索引复核暂时失败，${INDEX_VERIFY_INTERVAL_SECONDS} 秒后重试：${detail}`
              );
              continue;
            }
            renderIndexStatus(runToken, target, `索引复核失败，已停止后台检查：${detail}`);
            showMessage("索引复核失败，可稍后重新扫描。插件没有再次改名。", 7000, "error");
            return;
          }

          if (this.indexCheckRun !== runToken) return;
          if (converged === total) {
            renderIndexStatus(runToken, target, `思源索引已收敛：${total} / ${total}。现在重新扫描不会再出现本批临时候选。`);
            showMessage(`思源索引已收敛：${total} / ${total}`, 5000, "info");
            return;
          }
        }

        renderIndexStatus(
          runToken,
          target,
          `等待约 30 秒后仍有 ${total - converged} 篇未进入索引；可稍后重新扫描，插件不会再次改名。`
        );
        showMessage(`思源索引仍在同步：${converged} / ${total} 已收敛，可稍后重扫。`, 8000, "info");
      })().catch((error) => {
        if (this.indexCheckRun !== runToken) return;
        const detail = error.message || String(error);
        renderIndexStatus(runToken, target, `索引复核异常，已停止后台检查：${detail}`);
        showMessage("索引复核异常，可稍后重新扫描。插件没有再次改名。", 7000, "error");
      });
    };

    const updateExecuteState = () => {
      const expected = previewState ? String(previewState.result.changes.length) : "";
      executeButton.disabled = busy || !expected || confirmInput.value.trim() !== expected;
    };

    const setBusy = (value) => {
      busy = value;
      scopeButtons.forEach((button) => { button.disabled = value; });
      monthsInput.disabled = value;
      confirmInput.disabled = value;
      updateExecuteState();
    };

    const clearPreview = (message) => {
      previewState = null;
      previewPanel.classList.add("fn__none");
      previewList.value = "";
      confirmInput.value = "";
      confirmCount.textContent = "";
      executeButton.disabled = true;
      if (message) statusEl.textContent = message;
    };

    const renderPreview = (result, label, warning = "") => {
      const reasonText = Object.entries(result.skippedReasons)
        .map(([reason, count]) => `${reason} ${count}`)
        .join("，") || "无";
      const warningHtml = warning
        ? `<div class="date-prefix-refresh-warning">${escapeHtml(warning)}</div>`
        : "";
      statusEl.innerHTML = `${warningHtml}<div><strong>${escapeHtml(label)}</strong>：扫描 ${result.scanned}，候选 ${result.changes.length}，跳过 ${result.skipped}，耗时 ${(result.elapsedMs / 1000).toFixed(2)} 秒</div><div class="date-prefix-refresh-reasons">跳过：${escapeHtml(reasonText)}</div>`;
      previewPanel.classList.remove("fn__none");
      previewList.value = previewText(result) || "没有需要改名的文档。";
      previewList.scrollTop = 0;
      confirmInput.value = "";
      confirmCount.textContent = String(result.changes.length);
      confirmPanel.classList.toggle("fn__none", result.changes.length === 0);
      updateExecuteState();
    };

    const resolveScope = async (key) => {
      if (key === "recent7") return { kind: "recent", days: 7 };
      if (key === "recent30") return { kind: "recent", days: 30 };
      if (key === "recentMonths") {
        const months = Number(monthsInput.value);
        if (!Number.isInteger(months) || months < 1 || months > 120) {
          throw new Error("请输入 1 到 120 之间的整数月份。");
        }
        return { kind: "recentMonths", months };
      }
      if (key === "notebook") {
        const box = await getCurrentNotebookId();
        if (!box) throw new Error("没拿到当前笔记本 ID，请先打开任意文档。");
        return { kind: "notebook", box };
      }
      return { kind: "all" };
    };

    monthsInput.addEventListener("input", () => {
      cancelIndexCheck();
      if (previewState) clearPreview("月份已变化，请重新扫描预览。");
    });
    confirmInput.addEventListener("input", updateExecuteState);

    scopeButtons.forEach((button) => {
      button.addEventListener("click", async () => {
        cancelIndexCheck();
        clearPreview();
        setBusy(true);
        statusEl.textContent = "正在只读扫描……";
        try {
          const scope = await resolveScope(button.dataset.scope);
          const result = await scanDatePrefixes(scope);
          previewState = { scope, result, signature: previewSignature(result) };
          renderPreview(result, scopeLabel(scope));
        } catch (error) {
          statusEl.innerHTML = `<code>${escapeHtml(error.stack || error.message || String(error))}</code>`;
          showMessage(error.message || "扫描失败，见弹窗详情。", 6000, "error");
        } finally {
          setBusy(false);
        }
      });
    });

    executeButton.addEventListener("click", async () => {
      if (!previewState) return;
      const expectedCount = String(previewState.result.changes.length);
      if (confirmInput.value.trim() !== expectedCount) {
        showMessage(`请输入候选数量 ${expectedCount} 后再执行。`, 5000, "error");
        return;
      }

      cancelIndexCheck();
      const savedState = previewState;
      setBusy(true);
      statusEl.textContent = "正在复核预览，尚未执行改名……";
      try {
        const latest = await scanDatePrefixes(savedState.scope);
        const latestSignature = previewSignature(latest);
        if (latestSignature !== savedState.signature) {
          previewState = {
            scope: savedState.scope,
            result: latest,
            signature: latestSignature
          };
          renderPreview(latest, scopeLabel(savedState.scope), "扫描结果已变化，未执行任何改名。请重新核对并再次确认。");
          showMessage("预览已失效，未执行任何改名。", 6000, "error");
          return;
        }

        statusEl.textContent = `正在执行：0 / ${latest.changes.length}`;
        const executed = await executeChanges(latest.changes, (processed, partial) => {
          statusEl.textContent = `正在执行：${processed} / ${latest.changes.length}，已改名 ${partial.renamed}，跳过变化 ${partial.changedSincePreview}，复核未返回 ${partial.verificationMissing}，错误 ${partial.errors}`;
        });

        previewState = null;
        confirmInput.value = "";
        executeButton.disabled = true;
        const detailText = executed.details.length
          ? `<code>${escapeHtml(executed.details.join("\n"))}</code>`
          : "";
        const indexStatusHtml = executed.renamedItems.length
          ? '<div class="date-prefix-refresh-index-status" data-index-status></div>'
          : "";
        statusEl.innerHTML = `<div><strong>执行完成</strong>：改名 ${executed.renamed}，因预览后变化跳过 ${executed.changedSincePreview}，复核未返回 ${executed.verificationMissing}，错误 ${executed.errors}</div>${detailText}${indexStatusHtml}`;
        showMessage(`日期前缀改名完成：${executed.renamed} 篇，错误 ${executed.errors}`, 6000, executed.errors ? "error" : "info");
        startIndexCheck(executed.renamedItems, statusEl.querySelector("[data-index-status]"));
      } catch (error) {
        statusEl.innerHTML = `<code>${escapeHtml(error.stack || error.message || String(error))}</code>`;
        showMessage("执行失败，见弹窗详情。", 6000, "error");
      } finally {
        setBusy(false);
      }
    });
  }
}

module.exports = DatePrefixRefreshPlugin;
