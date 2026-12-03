(() => {
  const token = document.querySelector('meta[name="ome-token"]')?.getAttribute("content") || "";
  const PHASES = ["inspect", "edit", "verify", "deliver", "communicate"];
  const STATE_LABELS = {
    pending: "待确认",
    decision_pending_apply: "待应用决定",
    draft_ready: "草稿",
    needs_reconciliation: "需核实归属",
    rejected: "已跳过",
  };
  const SCOPE_LABELS = {
    global: "全局可用",
    project: "指定项目",
    "project-family": "项目族",
    workflow: "跨仓库流程",
  };
  const SCOPE_SHORT = {
    global: "全局",
    project: "项目",
    "project-family": "项目族",
    workflow: "跨仓库流程",
  };
  const POLICY_LABELS = {
    should: "建议提醒",
    must: "强制提醒",
    summary: "仅摘要",
    off: "关闭召回",
  };
  const RISK_LABELS = { low: "低风险", medium: "中风险", high: "高风险" };

  const ui = {
    scope: "global",
    tab: "pending", // pending | active
    pendingFilter: "open", // open | rejected
    activeFilter: "active", // active | archived
    providerFilter: "all",
    query: "",
    selectedKey: null,
    mobileDetail: false,
    drafts: new Map(), // rowKey -> edited fields
    dirty: new Set(),
    probes: new Map(), // rowKey -> { open, prompt, loading, result, error }
    contexts: new Map(), // anchorKey -> { loading, open, data, error }
    expandedQuotes: new Set(), // itemKey -> show all anchors
    openSimilar: new Set(), // itemKey -> expanded similar cards
    validationErrors: new Map(),
    armedArchive: new Set(),
    busyKeys: new Set(),
    data: null,
    toastTimer: null,
  };

  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };

  function autoGrow(textarea) {
    textarea.style.height = "auto";
    textarea.style.height = `${textarea.scrollHeight}px`;
  }

  async function api(method, url, body) {
    const headers = { "X-OME-Token": token };
    const init = { method, headers, credentials: "same-origin" };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetch(url, init);
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok) {
      const err = new Error(data.error || `请求失败 (${res.status})`);
      err.data = data;
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function showToast(message, options = {}) {
    const toast = document.getElementById("toast");
    const text = document.getElementById("toastText");
    const undoBtn = document.getElementById("toastUndo");
    clearTimeout(ui.toastTimer);
    toast.className = "toast" + (options.error ? " err" : "");
    text.textContent = message;
    if (options.onUndo) {
      undoBtn.hidden = false;
      undoBtn.onclick = async () => {
        undoBtn.disabled = true;
        try {
          await options.onUndo();
        } catch (err) {
          showToast(err.message, { error: true });
        } finally {
          undoBtn.disabled = false;
        }
      };
    } else {
      undoBtn.hidden = true;
      undoBtn.onclick = null;
    }
    toast.hidden = false;
    if (!options.sticky) {
      ui.toastTimer = setTimeout(() => { toast.hidden = true; }, options.onUndo ? 9000 : 4200);
    }
  }

  document.getElementById("toastClose").onclick = () => {
    document.getElementById("toast").hidden = true;
  };

  function captureFocusState() {
    const active = document.activeElement;
    if (!active || !active.dataset || !active.dataset.focusId) return null;
    return {
      focusId: active.dataset.focusId,
      start: typeof active.selectionStart === "number" ? active.selectionStart : null,
      end: typeof active.selectionEnd === "number" ? active.selectionEnd : null,
    };
  }

  function restoreFocusState(state) {
    if (!state) return;
    const target = document.querySelector(`[data-focus-id="${CSS.escape(state.focusId)}"]`);
    if (!target) return;
    target.focus({ preventScroll: true });
    if (state.start !== null && typeof target.setSelectionRange === "function") {
      try { target.setSelectionRange(state.start, state.end); } catch {}
    }
  }

  function cloneFields(f) {
    return {
      title: f.title || "",
      category: f.category || "未分类",
      summary: f.summary || "",
      rule: f.rule || "",
      triggersText: (f.triggers || []).join("\n"),
      negativeTriggersText: (f.negativeTriggers || []).join("\n"),
      topicsText: (f.topics || []).join(", "),
      level: f.applicability?.level || "global",
      projectKey: f.applicability?.projectKey || "",
      projectKeysText: (f.applicability?.projectKeys || []).join(", "),
      workflowProjectsText: (f.applicability?.workflowProjects || []).join(", "),
      modulePath: f.applicability?.modulePath || "",
      excludeProjectsText: (f.applicability?.excludeProjects || []).join(", "),
      applicabilityConfidence: f.applicability?.confidence,
      applicabilityRationale: f.applicability?.rationale,
      appliesTo: [...(f.appliesTo || [])],
      recallPolicy: f.recallPolicy || "should",
      risk: f.risk || "medium",
      requiredSignalsText: (f.requiredSignals || []).join(", "),
      requiredAllSignalsText: (f.requiredAllSignals || []).join(", "),
      blockedSignalsText: (f.blockedSignals || []).join(", "),
    };
  }

  function splitLines(text) {
    return String(text || "").split(/\r?\n|,|，|;/).map((s) => s.trim()).filter(Boolean);
  }

  function splitTags(text) {
    return String(text || "").split(/,|，|\r?\n/).map((s) => s.trim()).filter(Boolean);
  }

  function draftToPatch(d) {
    const scope = {
      level: d.level,
      projectKey: d.level === "project" || d.level === "project-family" ? (d.projectKey.trim() || null) : null,
      projectKeys: d.level === "project" || d.level === "project-family" ? splitTags(d.projectKeysText) : [],
      workflowProjects: d.level === "workflow" ? splitTags(d.workflowProjectsText) : [],
      modulePath: d.level === "project" || d.level === "project-family" ? (d.modulePath.trim() || null) : null,
      excludeProjects: splitTags(d.excludeProjectsText),
      confidence: d.applicabilityConfidence,
      rationale: d.applicabilityRationale,
    };
    return {
      title: d.title.trim(),
      category: d.category.trim() || "未分类",
      summary: d.summary.trim(),
      rule: d.rule.trim(),
      triggers: splitLines(d.triggersText),
      negativeTriggers: splitLines(d.negativeTriggersText),
      topics: splitTags(d.topicsText),
      scope,
      appliesTo: [...d.appliesTo],
      recallPolicy: d.recallPolicy,
      risk: d.risk,
      requiredSignals: splitTags(d.requiredSignalsText),
      requiredAllSignals: splitTags(d.requiredAllSignalsText),
      blockedSignals: splitTags(d.blockedSignalsText),
    };
  }

  function getDraft(item) {
    if (!ui.drafts.has(item.key)) {
      ui.drafts.set(item.key, cloneFields(item.fields));
    }
    return ui.drafts.get(item.key);
  }

  function formatTime(iso) {
    if (!iso) return "";
    const date = new Date(iso);
    if (!Number.isFinite(date.getTime())) return String(iso).slice(0, 10);
    return date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  }

  function shortScopeLabel(s) {
    if (s.scope === "global") return "全局库";
    const match = /\(([^)]+)\)/.exec(s.label || "");
    const raw = match ? match[1] : s.label;
    const tail = raw.split("/").pop() || raw;
    return `项目 · ${tail}`;
  }

  function formatScopeShort(app) {
    const level = app?.level || "global";
    if (level === "global") return "全局";
    if (level === "workflow") return "跨仓库流程";
    const target = app?.projectKey || (app?.projectKeys || [])[0] || "";
    const tail = target.split("/").pop() || target;
    return `${level === "project-family" ? "项目族" : "项目"}${tail ? ` · ${tail}` : ""}`;
  }

  function shortPath(p) {
    if (!p) return "";
    const parts = String(p).split("/").filter(Boolean);
    return parts.length <= 2 ? p : parts.slice(-2).join("/");
  }

  async function loadState(preserveDrafts = true) {
    const data = await api("GET", `/api/state?scope=${encodeURIComponent(ui.scope)}`);
    ui.data = data;
    if (!preserveDrafts) {
      ui.drafts.clear();
      ui.dirty.clear();
    } else {
      for (const item of [...data.pending, ...data.rejected]) {
        if (!ui.dirty.has(item.key)) ui.drafts.set(item.key, cloneFields(item.fields));
      }
    }
    render();
  }

  async function ensureAnchorContext(anchor, scope, autoOpen = false, skipInitialRender = false) {
    const current = ui.contexts.get(anchor.anchorKey);
    if (current && current.data) {
      if (autoOpen) current.open = !current.open;
      render();
      return;
    }
    if (current && current.loading) {
      if (autoOpen) {
        current.open = !current.open;
        render();
      }
      return;
    }
    const state = { loading: true, open: autoOpen, data: null, error: null };
    ui.contexts.set(anchor.anchorKey, state);
    if (!skipInitialRender) render();
    try {
      state.data = await api("GET", `/api/evidence/context?anchorKey=${encodeURIComponent(anchor.anchorKey)}&scope=${encodeURIComponent(scope)}`);
      state.loading = false;
    } catch (err) {
      state.loading = false;
      state.error = err.message;
    }
    render();
  }

  function verifyVisibleAnchors(item) {
    const anchors = item.anchors || [];
    const limit = ui.expandedQuotes.has(item.key) ? anchors.length : Math.min(2, anchors.length);
    for (const anchor of anchors.slice(0, limit)) {
      if (anchor.kind === "note") continue;
      if (!ui.contexts.has(anchor.anchorKey)) {
        void ensureAnchorContext(anchor, item.scope, false, true);
      }
    }
  }

  function matchesSearch(fields, id, query) {
    if (!query) return true;
    const q = query.toLowerCase();
    const hay = [
      id,
      fields.title,
      fields.summary,
      fields.category,
      ...(fields.triggers || []),
      ...(fields.negativeTriggers || []),
    ].join(" ").toLowerCase();
    return q.split(/\s+/).filter(Boolean).every((term) => hay.includes(term));
  }

  function visiblePendingItems() {
    const list = ui.pendingFilter === "rejected" ? ui.data.rejected : ui.data.pending;
    return list.filter((item) => {
      if (ui.providerFilter === "similar") {
        if (!item.similarCards || !item.similarCards.length) return false;
      } else if (ui.providerFilter !== "all" && item.sourceProvider !== ui.providerFilter) {
        return false;
      }
      return matchesSearch(item.fields, item.cardId, ui.query);
    });
  }

  function visibleLibraryCards() {
    const list = ui.activeFilter === "archived" ? ui.data.archived : ui.data.active;
    return list.filter((card) => matchesSearch(card, card.id, ui.query));
  }

  function currentEntries() {
    if (!ui.data) return [];
    if (ui.tab === "pending") {
      return visiblePendingItems().map((item) => ({ kind: "pending", key: item.key, item }));
    }
    return visibleLibraryCards().map((card) => ({
      kind: "library",
      key: `lib:${ui.scope}:${card.status}:${card.id}`,
      card,
    }));
  }

  function syncSelection(entries) {
    if (!entries.length) {
      ui.selectedKey = null;
      return null;
    }
    const found = entries.find((e) => e.key === ui.selectedKey);
    if (found) return found;
    ui.selectedKey = entries[0].key;
    return entries[0];
  }

  function renderTopbar() {
    const data = ui.data;
    if (!data) return;

    const scopeSwitch = document.getElementById("scopeSwitch");
    scopeSwitch.textContent = "";
    for (const s of data.availableScopes) {
      const short = shortScopeLabel(s);
      if (data.availableScopes.length === 1) {
        const span = el("span", "scope-pill on scope-static", short);
        span.title = s.label;
        scopeSwitch.append(span);
      } else {
        const btn = el("button", "scope-pill" + (ui.scope === s.scope ? " on" : ""), short);
        btn.type = "button";
        btn.title = s.label;
        btn.onclick = () => {
          if (ui.scope === s.scope) return;
          ui.scope = s.scope;
          ui.selectedKey = null;
          ui.mobileDetail = false;
          ui.armedArchive.clear();
          void loadState(false);
        };
        scopeSwitch.append(btn);
      }
    }

    document.getElementById("pendingCount").textContent = String(data.pending.length);
    document.getElementById("activeCount").textContent = String(data.active.length);
    for (const btn of document.querySelectorAll(".seg-btn")) {
      const on = btn.dataset.tab === ui.tab;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-selected", String(on));
    }

    const sweep = document.getElementById("sweepSummary");
    if (data.lastSweep?.error) {
      sweep.className = "sweep-summary err";
      sweep.textContent = `扫描异常：${data.lastSweep.error}`;
      sweep.title = data.lastSweep.error;
    } else if (data.lastSweep?.updatedAt) {
      sweep.className = "sweep-summary";
      sweep.textContent = `${formatTime(data.lastSweep.updatedAt)} 扫描 · ${data.lastSweep.advanced} 会话`;
      sweep.title = `最近扫描 ${formatTime(data.lastSweep.updatedAt)}，推进 ${data.lastSweep.advanced} 个会话`;
    } else {
      sweep.className = "sweep-summary";
      sweep.textContent = "尚未增量扫描";
      sweep.title = "运行 ome source sweep 后这里显示最近扫描摘要";
    }

    const issuesBanner = document.getElementById("issuesBanner");
    if (data.issues && data.issues.length) {
      issuesBanner.hidden = false;
      issuesBanner.textContent = `发现 ${data.issues.length} 张损坏卡片文件（${data.issues.map((i) => i.path).join("、")}），修复前跳过能力受限。`;
    } else {
      issuesBanner.hidden = true;
    }
  }

  function renderSubfilters() {
    const group = document.getElementById("subfilterGroup");
    group.textContent = "";
    const providerWrap = document.getElementById("providerFilter").closest(".select-compact");
    if (!ui.data) return;
    if (ui.tab === "pending") {
      if (providerWrap) providerWrap.hidden = false;
      const opts = [
        ["open", `待审核 ${ui.data.pending.length}`],
        ["rejected", `已跳过 ${ui.data.rejected.length}`],
      ];
      for (const [val, label] of opts) {
        const b = el("button", "filter-pill" + (ui.pendingFilter === val ? " on" : ""), label);
        b.type = "button";
        b.onclick = () => {
          ui.pendingFilter = val;
          ui.selectedKey = null;
          ui.mobileDetail = false;
          render();
        };
        group.append(b);
      }
    } else {
      if (providerWrap) providerWrap.hidden = true;
      const opts = [
        ["active", `使用中 ${ui.data.active.length}`],
        ["archived", `已归档 ${ui.data.archived.length}`],
      ];
      for (const [val, label] of opts) {
        const b = el("button", "filter-pill" + (ui.activeFilter === val ? " on" : ""), label);
        b.type = "button";
        b.onclick = () => {
          ui.activeFilter = val;
          ui.selectedKey = null;
          ui.mobileDetail = false;
          render();
        };
        group.append(b);
      }
    }
  }

  function renderList(entries) {
    const container = document.getElementById("listItems");
    container.textContent = "";

    if (!ui.data) {
      container.append(el("div", "empty-state", "加载中…"));
      return;
    }
    if (!entries.length) {
      const empty = el("div", "empty-state");
      if (ui.tab === "pending") {
        empty.append(el("strong", null, ui.pendingFilter === "rejected" ? "没有已跳过的经验" : "待确认列表已清空"));
        empty.append(el("span", null, ui.query || ui.providerFilter !== "all" ? "换个关键词或来源筛选条件试试。" : "新的增量提取候选会出现在这里。"));
      } else {
        empty.append(el("strong", null, ui.activeFilter === "archived" ? "没有已归档卡片" : "没有使用中的卡片"));
        empty.append(el("span", null, ui.query ? "没有符合搜索条件的卡片。" : "在「待确认」中批准启用经验后会出现在这里。"));
      }
      container.append(empty);
      return;
    }

    for (const entry of entries) {
      const isSelected = entry.key === ui.selectedKey;
      const row = el("button", "list-row" + (isSelected ? " selected" : ""));
      row.type = "button";
      row.setAttribute("role", "listitem");
      row.setAttribute("aria-current", isSelected ? "true" : "false");
      row.onclick = () => {
        ui.armedArchive.clear();
        ui.selectedKey = entry.key;
        ui.mobileDetail = true;
        if (entry.kind === "pending") verifyVisibleAnchors(entry.item);
        render();
      };

      const top = el("div", "row-top");
      if (entry.kind === "pending") {
        const item = entry.item;
        const draft = getDraft(item);
        top.append(el("span", "row-title", draft.title || item.fields.title));
        const dot = el("span", "dirty-dot");
        dot.dataset.dirtyFor = item.key;
        dot.hidden = !ui.dirty.has(item.key);
        dot.title = "有未保存修改";
        top.append(dot);
        row.append(top);

        row.append(el("div", "row-summary", draft.summary || item.fields.summary));

        const meta = el("div", "row-meta");
        meta.append(el("span", null, draft.category || item.fields.category));
        meta.append(el("span", "meta-dot", "·"));
        meta.append(el("span", null, item.sourceProvider));
        if (item.createdAt) {
          meta.append(el("span", "meta-dot", "·"));
          meta.append(el("span", null, formatTime(item.createdAt)));
        }
        if (item.status !== "pending" && item.status !== "rejected") {
          meta.append(el("span", "meta-dot", "·"));
          meta.append(el("span", item.status === "needs_reconciliation" ? "meta-err" : "meta-accent", STATE_LABELS[item.status] || item.status));
        }
        if ((ui.validationErrors.get(item.key) || []).length) {
          meta.append(el("span", "meta-dot", "·"));
          meta.append(el("span", "meta-err", "门禁待修"));
        }
        if (item.similarCards?.length) {
          meta.append(el("span", "meta-dot", "·"));
          meta.append(el("span", "meta-sim", `相似 ${item.similarCards.length}`));
        }
        row.append(meta);
      } else {
        const card = entry.card;
        top.append(el("span", "row-title", card.title));
        row.append(top);
        row.append(el("div", "row-summary", card.summary));

        const meta = el("div", "row-meta");
        meta.append(el("span", null, card.category || "未分类"));
        meta.append(el("span", "meta-dot", "·"));
        meta.append(el("span", null, formatScopeShort(card.applicability)));
        if (card.baseline) {
          meta.append(el("span", "meta-dot", "·"));
          meta.append(el("span", "meta-accent", "常驻"));
        }
        if (card.recallPolicy === "off") {
          meta.append(el("span", "meta-dot", "·"));
          meta.append(el("span", null, "已停用召回"));
        }
        row.append(meta);
      }

      container.append(row);
    }
  }

  function makeInput(value, focusId, onChange, cls = "input", tag = "input") {
    const node = document.createElement(tag);
    node.className = cls;
    node.value = value;
    node.dataset.focusId = focusId;
    node.oninput = () => {
      onChange(node.value);
      if (tag === "textarea" && (cls.includes("doc-title-input") || cls.includes("doc-summary-input"))) {
        autoGrow(node);
      }
    };
    return node;
  }

  function updateDirtyIndicator(key) {
    const dot = document.querySelector(`[data-dirty-for="${CSS.escape(key)}"]`);
    if (dot) dot.hidden = !ui.dirty.has(key);
    const detailDot = document.querySelector(`[data-detail-dirty="${CSS.escape(key)}"]`);
    if (detailDot) detailDot.hidden = !ui.dirty.has(key);
  }

  async function runCandidateAction(item, action) {
    if (ui.busyKeys.has(item.key)) return;
    ui.busyKeys.add(item.key);
    ui.validationErrors.delete(item.key);
    render();
    try {
      const draft = getDraft(item);
      const patch = draftToPatch(draft);
      const res = await api("POST", "/api/candidates/action", {
        scope: item.scope,
        runId: item.runId,
        candidateId: item.candidateId,
        cardId: item.cardId,
        action,
        patch,
      });
      if (action === "skip") {
        ui.dirty.delete(item.key);
        ui.selectedKey = null;
        ui.mobileDetail = false;
        await loadState(true);
        showToast(`已跳过「${patch.title || item.fields.title}」`, {
          onUndo: async () => {
            await api("POST", "/api/candidates/undo-skip", {
              scope: item.scope,
              runId: item.runId,
              candidateId: item.candidateId,
              expectedDecisionId: res.decision?.id,
            });
            await loadState(true);
            showToast("已恢复到待确认");
          },
        });
        return;
      }
      if (!res.ok && res.stage === "enable_validation") {
        ui.validationErrors.set(item.key, res.errors || ["启用校验失败"]);
        ui.dirty.delete(item.key);
        await loadState(true);
        showToast("门禁校验未通过，已保留草稿，请修复后重试", { error: true });
        return;
      }
      ui.dirty.delete(item.key);
      if (action === "approve_and_enable") {
        ui.selectedKey = null;
        ui.mobileDetail = false;
      }
      await loadState(true);
      showToast(action === "approve_and_enable" ? `已启用「${res.card?.title || patch.title}」` : `已保存草稿「${res.card?.title || patch.title}」`);
    } catch (err) {
      ui.validationErrors.set(item.key, [err.message]);
      showToast(err.message, { error: true });
    } finally {
      ui.busyKeys.delete(item.key);
      render();
    }
  }

  async function runArchiveCard(scope, cardId, key, title) {
    if (ui.busyKeys.has(key)) return;
    if (!ui.armedArchive.has(key)) {
      ui.armedArchive.add(key);
      render();
      return;
    }
    ui.busyKeys.add(key);
    render();
    try {
      await api("POST", "/api/cards/archive", { scope, cardId });
      ui.armedArchive.delete(key);
      ui.dirty.delete(key);
      ui.selectedKey = null;
      ui.mobileDetail = false;
      await loadState(true);
      showToast(`已归档「${title}」`);
    } catch (err) {
      showToast(err.message, { error: true });
    } finally {
      ui.busyKeys.delete(key);
      render();
    }
  }

  function buildEvidenceBlock(item) {
    const block = el("div", "block");
    const head = el("div", "block-head");
    const anchors = item.anchors || [];
    head.append(el("span", "block-label", `原话依据 (${anchors.length})`));
    head.append(el("span", "block-hint", "基于授权本地会话核实"));
    block.append(head);

    if (!anchors.length) {
      block.append(el("div", "block-hint", "这条记录没有附带可回放的会话原话引文。"));
      return block;
    }

    const showAll = ui.expandedQuotes.has(item.key);
    const visible = showAll ? anchors : anchors.slice(0, 2);
    const list = el("div", "quote-list");

    for (const anchor of visible) {
      const q = el("div", "quote-item");
      q.append(el("div", "quote-text", anchor.quote));

      const foot = el("div", "quote-foot");
      const metaParts = [];
      if (anchor.provider) metaParts.push(anchor.provider);
      if (anchor.sessionId) metaParts.push(anchor.sessionId.slice(0, 8));
      if (anchor.createdAt) metaParts.push(formatTime(anchor.createdAt));
      if (anchor.cwd) metaParts.push(shortPath(anchor.cwd));
      const metaSpan = el("span", null, metaParts.join(" · ") || "附加说明");
      if (anchor.cwd || anchor.sessionId) metaSpan.title = [anchor.sessionId, anchor.cwd].filter(Boolean).join(" · ");
      foot.append(metaSpan);

      if (anchor.kind !== "note") {
        const right = el("div", "quote-actions");
        const ctxState = ui.contexts.get(anchor.anchorKey);
        if (ctxState?.loading) {
          right.append(el("span", null, "核实中…"));
        } else if (ctxState?.data?.verified) {
          right.append(el("span", "status-text-ok", "✓ 已核实"));
        } else if (ctxState?.data && !ctxState.data.replayable) {
          right.append(el("span", "status-text-warn", "不可回放"));
        } else if (ctxState?.error) {
          right.append(el("span", "status-text-err", "核实失败"));
        }

        const btn = el("button", "btn-text", ctxState?.open ? "收起上下文" : "看上下文");
        btn.type = "button";
        btn.onclick = () => void ensureAnchorContext(anchor, item.scope, true);
        right.append(btn);
        foot.append(right);
      }

      q.append(foot);

      const ctxState = ui.contexts.get(anchor.anchorKey);
      if (ctxState?.open) {
        const ctxBox = el("div", "ctx-box");
        if (ctxState.loading) {
          ctxBox.append(el("div", "block-hint", "正在读取原会话上下文…"));
        } else if (ctxState.error) {
          ctxBox.append(el("div", "banner banner-err", ctxState.error));
        } else if (!ctxState.data?.replayable) {
          ctxBox.append(el("div", "banner banner-warn", ctxState.data?.reason || "原会话不可回放"));
        } else {
          for (const turn of ctxState.data.turns || []) {
            const turnDiv = el("div", "ctx-turn" + (turn.isHit ? " hit" : ""));
            turnDiv.append(el("div", "ctx-role", `${turn.role === "user" ? "用户" : "助手"}${turn.isHit ? " · 原话所在轮" : ""}${turn.createdAt ? " · " + formatTime(turn.createdAt) : ""}`));
            turnDiv.append(el("div", null, turn.text));
            ctxBox.append(turnDiv);
          }
        }
        q.append(ctxBox);
      }

      list.append(q);
    }

    block.append(list);

    if (anchors.length > 2) {
      const moreBtn = el("button", "btn-text", showAll ? "收起其余原话" : `展开全部 ${anchors.length} 条原话`);
      moreBtn.type = "button";
      moreBtn.onclick = () => {
        if (showAll) ui.expandedQuotes.delete(item.key);
        else ui.expandedQuotes.add(item.key);
        render();
      };
      block.append(moreBtn);
    }

    return block;
  }

  function buildSimilarBlock(item) {
    if (!item.similarCards || !item.similarCards.length) return null;
    const isOpen = ui.openSimilar.has(item.key);
    const box = el("div", "sim-banner");
    const top = el("div", "block-head");
    top.append(el("span", null, `发现 ${item.similarCards.length} 张相似使用中卡片（最接近：${item.similarCards[0].title}，相似度 ${Math.round(item.similarCards[0].score)}）`));
    const toggle = el("button", "btn-text", isOpen ? "收起对照" : "对照规则");
    toggle.type = "button";
    toggle.onclick = () => {
      if (isOpen) ui.openSimilar.delete(item.key);
      else ui.openSimilar.add(item.key);
      render();
    };
    top.append(toggle);
    box.append(top);

    if (isOpen) {
      box.append(el("div", "block-hint", "若需合并到已有卡，请先「存为草稿」，再到终端运行 ome reflect apply（会更新目标 active 卡及其适用范围）。"));
      for (const sim of item.similarCards) {
        const row = el("div", "sim-item");
        const head = el("div", "sim-item-head");
        head.append(el("span", null, `${sim.title}`));
        head.append(el("span", "badge badge-warn", `相似 ${Math.round(sim.score)} · ${sim.libraryScope === "project" ? "项目库" : "全局库"}`));
        row.append(head);
        row.append(el("div", "block-hint", `${sim.scopeLabel} · 触发词：${(sim.triggers || []).join(" / ") || "无"} · 忽略：${(sim.negativeTriggers || []).join(" / ") || "无"}`));
        row.append(el("div", "sim-item-rule", sim.ruleSummary));
        box.append(row);
      }
    }

    return box;
  }

  function buildProbeDisclosure(key, scope, cardPayload, triggers, negativeTriggers) {
    if (!ui.probes.has(key)) ui.probes.set(key, { open: false, prompt: "", loading: false, result: null, error: null });
    const probe = ui.probes.get(key);

    const details = document.createElement("details");
    details.className = "disclosure";
    if (probe.open || probe.result || probe.error) details.open = true;
    details.ontoggle = () => { probe.open = details.open; };

    const summary = el("summary", null, "词法召回测试（验证任务话术是否命中，不记录日志）");
    details.append(summary);

    const body = el("div", "block");
    const bar = el("div", "probe-bar");
    const input = makeInput(probe.prompt, `${key}:probe`, (v) => { probe.prompt = v; }, "input");
    input.placeholder = "输入一条用户任务话术试试是否召回…";
    bar.append(input);

    const runBtn = el("button", "btn btn-small", probe.loading ? "测试中…" : "测试");
    runBtn.type = "button";
    runBtn.disabled = probe.loading;
    runBtn.onclick = async () => {
      if (!probe.prompt.trim()) {
        showToast("先输入一段测试话术", { error: true });
        return;
      }
      probe.open = true;
      probe.loading = true;
      probe.error = null;
      render();
      try {
        probe.result = await api("POST", "/api/match-preview", {
          scope,
          prompt: probe.prompt,
          card: cardPayload(),
        });
      } catch (err) {
        probe.error = err.message;
      } finally {
        probe.loading = false;
        render();
      }
    };
    bar.append(runBtn);

    if (triggers[0]) {
      const posBtn = el("button", "btn btn-small btn-ghost", "填正例");
      posBtn.type = "button";
      posBtn.onclick = () => { probe.open = true; probe.prompt = triggers[0]; render(); };
      bar.append(posBtn);
    }
    if (negativeTriggers[0]) {
      const negBtn = el("button", "btn btn-small btn-ghost", "填反例");
      negBtn.type = "button";
      negBtn.onclick = () => { probe.open = true; probe.prompt = negativeTriggers[0]; render(); };
      bar.append(negBtn);
    }
    body.append(bar);
    body.append(el("div", "block-hint", "按当前目录与词法阈值预演主召回通道（不启动语义模型，不含常驻卡通道）。"));

    if (probe.error) {
      body.append(el("div", "banner banner-err", probe.error));
    } else if (probe.result) {
      const r = probe.result;
      const box = el("div", "probe-result");
      const kv = el("div", "probe-kv");
      const scoreVal = r.scored ? `${r.scored.score} (raw ${r.scored.rawScore})` : "未评分";
      const badge = r.rendered ? el("span", "badge badge-ok", "✓ 会注入上下文")
        : r.selected ? el("span", "badge badge-warn", "已入选但超出渲染预算")
        : el("span", "badge badge-err", `✗ 未注入 (${r.rejectionReason || "未过阈值"})`);
      kv.append(
        badge,
        el("span", null, `适用: ${r.applicable ? "是" : "否"}`),
        el("span", null, `得分/阈值: ${scoreVal} / ${r.threshold}`),
        el("span", null, `强锚点: ${r.scored?.strongAnchor ? "是" : "否"}`),
      );
      box.append(kv);

      if (r.scored?.reasons?.length) {
        const ul = el("ul", "probe-reasons");
        for (const reason of r.scored.reasons) {
          ul.append(el("li", null, `[${reason.field}] ${reason.term} (${reason.kind}, 权重 ${reason.weight})`));
        }
        box.append(ul);
      }
      const fmtKey = (k) => String(k || "").replace(/\u0000/g, " · ");
      box.append(el("div", "block-hint", `入选预算卡片 (${(r.renderedCardKeys || []).length}/${r.limit})：${(r.renderedCardKeys || []).map(fmtKey).join("、") || "无"}`));
      if (r.competingCardKeys?.length) {
        box.append(el("div", "block-hint", `靠前竞争卡：${r.competingCardKeys.map(fmtKey).join("、")}`));
      }
      body.append(box);
    }

    details.append(body);
    return details;
  }

  function renderPendingDetail(pane, item) {
    const draft = getDraft(item);
    const readOnly = item.status === "rejected" || item.status === "needs_reconciliation";
    const busy = ui.busyKeys.has(item.key);
    const errs = ui.validationErrors.get(item.key) || [];

    const markDirty = () => {
      ui.dirty.add(item.key);
      updateDirtyIndicator(item.key);
    };

    // Sticky Decision Header
    const sticky = el("div", "detail-sticky");
    const stickyInner = el("div", "detail-sticky-inner");

    const crumb = el("div", "detail-crumb");
    const back = el("button", "btn btn-small back-btn", "← 列表");
    back.type = "button";
    back.onclick = () => { ui.mobileDetail = false; render(); };
    crumb.append(back);

    const statusBadge = el("span", item.status === "needs_reconciliation" ? "badge badge-err"
      : item.status === "draft_ready" ? "badge badge-accent"
      : item.status === "rejected" ? "badge badge-warn" : "badge",
      STATE_LABELS[item.status] || item.status);
    crumb.append(statusBadge);
    crumb.append(el("span", null, `${item.scope === "project" ? "项目库" : "全局库"} · ${item.sourceProvider}`));

    const detailDirty = el("span", "dirty-dot");
    detailDirty.dataset.detailDirty = item.key;
    detailDirty.hidden = !ui.dirty.has(item.key);
    detailDirty.title = "有未保存修改";
    crumb.append(detailDirty);

    const actions = el("div", "detail-actions");
    if (item.status === "rejected") {
      if (item.canUndoSkip && item.decision?.id) {
        const undoBtn = el("button", "btn btn-primary", busy ? "恢复中…" : "撤销跳过");
        undoBtn.type = "button";
        undoBtn.disabled = busy;
        undoBtn.onclick = async () => {
          ui.busyKeys.add(item.key);
          render();
          try {
            await api("POST", "/api/candidates/undo-skip", {
              scope: item.scope,
              runId: item.runId,
              candidateId: item.candidateId,
              expectedDecisionId: item.decision.id,
            });
            ui.selectedKey = null;
            ui.mobileDetail = false;
            await loadState(true);
            showToast("已恢复到待确认");
          } catch (err) {
            showToast(err.message, { error: true });
          } finally {
            ui.busyKeys.delete(item.key);
            render();
          }
        };
        actions.append(undoBtn);
      }
    } else if (item.status !== "needs_reconciliation") {
      if (item.canSkip) {
        const skipBtn = el("button", "btn btn-ghost", "跳过");
        skipBtn.type = "button";
        skipBtn.disabled = busy;
        skipBtn.onclick = () => void runCandidateAction(item, "skip");
        actions.append(skipBtn);
      } else if (item.status === "draft_ready") {
        const armed = ui.armedArchive.has(item.key);
        const archBtn = el("button", "btn btn-danger" + (armed ? " armed" : ""), armed ? "确认归档草稿？" : "归档草稿");
        archBtn.type = "button";
        archBtn.disabled = busy;
        archBtn.onclick = () => void runArchiveCard(item.scope, item.cardId, item.key, draft.title || item.fields.title);
        actions.append(archBtn);
      }
      if (item.decision?.action !== "merge") {
        const saveBtn = el("button", "btn", busy ? "保存中…" : "存为草稿");
        saveBtn.type = "button";
        saveBtn.disabled = busy;
        saveBtn.onclick = () => void runCandidateAction(item, "save_draft");
        actions.append(saveBtn);

        const approveBtn = el("button", "btn btn-primary", busy ? "启用中…" : "批准并启用");
        approveBtn.type = "button";
        approveBtn.disabled = busy;
        approveBtn.onclick = () => void runCandidateAction(item, "approve_and_enable");
        actions.append(approveBtn);
      }
    }

    stickyInner.append(crumb, actions);
    sticky.append(stickyInner);
    pane.append(sticky);

    // Body
    const body = el("div", "detail-body");

    if (errs.length) {
      body.append(el("div", "banner banner-err", `门禁校验未通过（已保留草稿，请调整触发边界或高级信号后重试）：${errs.join("；")}`));
    }
    if (item.status === "needs_reconciliation") {
      body.append(el("div", "banner banner-warn", "该候选关联旧版未对账记录，为防状态冲突已禁止跳过或自动覆盖，请通过 CLI 核实。"));
    }
    if (item.decision?.action === "merge") {
      body.append(el("div", "banner banner-warn", `CLI 已记录合并决定（目标卡：${item.decision.targetCardId || "未指定"}），请通过 ome reflect apply 执行合并。`));
    }

    const simBanner = buildSimilarBlock(item);
    if (simBanner) body.append(simBanner);

    // Document header: Title & Summary
    const head = el("div", "doc-head");
    const iTitle = makeInput(draft.title, `${item.key}:title`, (v) => { draft.title = v; markDirty(); }, "doc-title-input", "textarea");
    iTitle.rows = 1;
    iTitle.disabled = readOnly;
    iTitle.placeholder = "经验标题";
    head.append(iTitle);

    const iSum = makeInput(draft.summary, `${item.key}:summary`, (v) => { draft.summary = v; markDirty(); }, "doc-summary-input", "textarea");
    iSum.rows = 1;
    iSum.disabled = readOnly;
    iSum.placeholder = "一句话说明何时、为什么适用这条经验";
    head.append(iSum);
    body.append(head);

    // Executable rule
    const ruleBlock = el("div", "block");
    const rHead = el("div", "block-head");
    rHead.append(el("span", "block-label", "可执行规则"));
    rHead.append(el("span", "block-hint", "启用后命中时直接注入 Agent 上下文"));
    ruleBlock.append(rHead);
    const iRule = makeInput(draft.rule, `${item.key}:rule`, (v) => { draft.rule = v; markDirty(); }, "rule-editor", "textarea");
    iRule.disabled = readOnly;
    ruleBlock.append(iRule);
    body.append(ruleBlock);

    // Triggers & Ignore boundaries
    const trigGrid = el("div", "grid-2");
    const fTrig = el("div", "field");
    fTrig.append(el("label", null, "触发条件（每行一条或逗号分隔）"));
    const iTrig = makeInput(draft.triggersText, `${item.key}:triggers`, (v) => { draft.triggersText = v; markDirty(); }, "textarea", "textarea");
    iTrig.disabled = readOnly;
    fTrig.append(iTrig);

    const fNeg = el("div", "field");
    fNeg.append(el("label", null, "忽略边界（不该命中的相近场景）"));
    const iNeg = makeInput(draft.negativeTriggersText, `${item.key}:neg`, (v) => { draft.negativeTriggersText = v; markDirty(); }, "textarea", "textarea");
    iNeg.disabled = readOnly;
    fNeg.append(iNeg);
    trigGrid.append(fTrig, fNeg);
    body.append(trigGrid);

    // Compact 4-column attributes row
    const attrRow = el("div", "grid-4");
    const fCat = el("div", "field");
    fCat.append(el("label", null, "分类"));
    const iCat = makeInput(draft.category, `${item.key}:category`, (v) => { draft.category = v; markDirty(); });
    iCat.disabled = readOnly;
    fCat.append(iCat);

    const fLevel = el("div", "field");
    fLevel.append(el("label", null, "适用范围"));
    const sLevel = el("select", "select");
    sLevel.dataset.focusId = `${item.key}:level`;
    for (const [val, label] of Object.entries(SCOPE_LABELS)) {
      const opt = el("option", null, label);
      opt.value = val;
      if (draft.level === val) opt.selected = true;
      sLevel.append(opt);
    }
    sLevel.disabled = readOnly;
    sLevel.onchange = () => { draft.level = sLevel.value; markDirty(); render(); };
    fLevel.append(sLevel);

    const fPolicy = el("div", "field");
    fPolicy.append(el("label", null, "召回方式"));
    const sPolicy = el("select", "select");
    sPolicy.dataset.focusId = `${item.key}:policy`;
    for (const [val, label] of Object.entries(POLICY_LABELS)) {
      const opt = el("option", null, label);
      opt.value = val;
      if (draft.recallPolicy === val) opt.selected = true;
      sPolicy.append(opt);
    }
    sPolicy.disabled = readOnly;
    sPolicy.onchange = () => { draft.recallPolicy = sPolicy.value; markDirty(); };
    fPolicy.append(sPolicy);

    const fRisk = el("div", "field");
    fRisk.append(el("label", null, "风险级别"));
    const sRisk = el("select", "select");
    sRisk.dataset.focusId = `${item.key}:risk`;
    for (const [val, label] of Object.entries(RISK_LABELS)) {
      const opt = el("option", null, label);
      opt.value = val;
      if (draft.risk === val) opt.selected = true;
      sRisk.append(opt);
    }
    sRisk.disabled = readOnly;
    sRisk.onchange = () => { draft.risk = sRisk.value; markDirty(); };
    fRisk.append(sRisk);

    attrRow.append(fCat, fLevel, fPolicy, fRisk);
    body.append(attrRow);

    if (draft.level === "project" || draft.level === "project-family") {
      const rowProj = el("div", "grid-2");
      const fPk = el("div", "field");
      fPk.append(el("label", null, "目标项目 key（多个用逗号分隔）"));
      const iPk = makeInput(draft.projectKey || draft.projectKeysText, `${item.key}:pk`, (v) => {
        if (v.includes(",")) { draft.projectKey = ""; draft.projectKeysText = v; }
        else { draft.projectKey = v; draft.projectKeysText = ""; }
        markDirty();
      }, "input mono");
      iPk.disabled = readOnly;
      fPk.append(iPk);

      const fMod = el("div", "field");
      fMod.append(el("label", null, "模块子路径（可选）"));
      const iMod = makeInput(draft.modulePath, `${item.key}:mod`, (v) => { draft.modulePath = v; markDirty(); }, "input mono");
      iMod.disabled = readOnly;
      fMod.append(iMod);
      rowProj.append(fPk, fMod);
      body.append(rowProj);
    } else if (draft.level === "workflow") {
      const fWf = el("div", "field");
      fWf.append(el("label", null, "关联仓库记录（仅供展示，不限制工作目录召回）"));
      const iWf = makeInput(draft.workflowProjectsText, `${item.key}:wf`, (v) => { draft.workflowProjectsText = v; markDirty(); }, "input mono");
      iWf.disabled = readOnly;
      fWf.append(iWf);
      body.append(fWf);
    }

    // Phases
    const fPhase = el("div", "field");
    fPhase.append(el("span", "field-label", "适用阶段（标注供模型识别）"));
    const pRow = el("div", "phase-row");
    for (const phase of PHASES) {
      const on = draft.appliesTo.includes(phase);
      const pBtn = el("button", "phase-toggle" + (on ? " on" : ""), phase);
      pBtn.type = "button";
      pBtn.disabled = readOnly;
      pBtn.setAttribute("aria-pressed", String(on));
      pBtn.onclick = () => {
        if (on) draft.appliesTo = draft.appliesTo.filter((p) => p !== phase);
        else draft.appliesTo = [...draft.appliesTo, phase];
        markDirty();
        render();
      };
      pRow.append(pBtn);
    }
    fPhase.append(pRow);
    body.append(fPhase);

    body.append(el("hr", "divider"));

    // Evidence quotes
    body.append(buildEvidenceBlock(item));

    // Advanced signals disclosure
    const hasSignals = Boolean(draft.requiredSignalsText || draft.requiredAllSignalsText || draft.blockedSignalsText);
    const hasSignalErr = errs.some((e) => /signal|required|blocked/i.test(e));
    const adv = document.createElement("details");
    adv.className = "disclosure";
    if (hasSignals || hasSignalErr) adv.open = true;
    adv.append(el("summary", null, "高级信号门禁与排除项目"));

    const advBody = el("div", "block");
    const rowSig = el("div", "grid-2");
    const fReq = el("div", "field");
    fReq.append(el("label", null, "requiredSignals（任一信号满足）"));
    const iReq = makeInput(draft.requiredSignalsText, `${item.key}:reqsig`, (v) => { draft.requiredSignalsText = v; markDirty(); }, "input mono");
    iReq.disabled = readOnly;
    fReq.append(iReq);

    const fBlk = el("div", "field");
    fBlk.append(el("label", null, "blockedSignals（排除信号）"));
    const iBlk = makeInput(draft.blockedSignalsText, `${item.key}:blksig`, (v) => { draft.blockedSignalsText = v; markDirty(); }, "input mono");
    iBlk.disabled = readOnly;
    fBlk.append(iBlk);
    rowSig.append(fReq, fBlk);
    advBody.append(rowSig);

    const rowExtra = el("div", "grid-2");
    const fReqAll = el("div", "field");
    fReqAll.append(el("label", null, "requiredAllSignals（全部满足）"));
    const iReqAll = makeInput(draft.requiredAllSignalsText, `${item.key}:reqall`, (v) => { draft.requiredAllSignalsText = v; markDirty(); }, "input mono");
    iReqAll.disabled = readOnly;
    fReqAll.append(iReqAll);

    const fExcl = el("div", "field");
    fExcl.append(el("label", null, "exclude_projects（排除项目）"));
    const iExcl = makeInput(draft.excludeProjectsText, `${item.key}:excl`, (v) => { draft.excludeProjectsText = v; markDirty(); }, "input mono");
    iExcl.disabled = readOnly;
    fExcl.append(iExcl);
    rowExtra.append(fReqAll, fExcl);
    advBody.append(rowExtra);

    const fTopics = el("div", "field");
    fTopics.append(el("label", null, "topics（标签词）"));
    const iTopics = makeInput(draft.topicsText, `${item.key}:topics`, (v) => { draft.topicsText = v; markDirty(); }, "input mono");
    iTopics.disabled = readOnly;
    fTopics.append(iTopics);
    advBody.append(fTopics);

    adv.append(advBody);
    body.append(adv);

    // Match preview sandbox
    body.append(buildProbeDisclosure(
      item.key,
      item.scope,
      () => ({
        id: item.cardId,
        intentModes: item.fields.intentModes,
        aliases: item.fields.aliases,
        baseline: item.fields.baseline,
        ...draftToPatch(draft),
      }),
      splitLines(draft.triggersText),
      splitLines(draft.negativeTriggersText),
    ));

    body.append(el("div", "tech-foot", `卡片 ID：${item.cardId}`));
    pane.append(body);

    autoGrow(iTitle);
    autoGrow(iSum);
  }

  function renderLibraryDetail(pane, entry) {
    const { key, card } = entry;
    const busy = ui.busyKeys.has(key);
    const armed = ui.armedArchive.has(key);

    const sticky = el("div", "detail-sticky");
    const stickyInner = el("div", "detail-sticky-inner");

    const crumb = el("div", "detail-crumb");
    const back = el("button", "btn btn-small back-btn", "← 列表");
    back.type = "button";
    back.onclick = () => { ui.mobileDetail = false; render(); };
    crumb.append(back);

    crumb.append(el("span", card.status === "archived" ? "badge" : "badge badge-ok", card.status === "archived" ? "已归档" : "使用中"));
    if (card.baseline) crumb.append(el("span", "badge badge-accent", "常驻"));
    crumb.append(el("span", null, `${card.category || "未分类"} · ${SCOPE_SHORT[card.applicability?.level || "global"] || "全局"} · ${POLICY_LABELS[card.recallPolicy] || card.recallPolicy} · ${RISK_LABELS[card.risk] || card.risk}`));

    const actions = el("div", "detail-actions");
    if (card.status === "active") {
      const archBtn = el("button", "btn btn-danger" + (armed ? " armed" : ""), armed ? "确认归档？不再召回" : "归档");
      archBtn.type = "button";
      archBtn.disabled = busy;
      archBtn.onclick = () => void runArchiveCard(ui.scope, card.id, key, card.title);
      actions.append(archBtn);
    }

    stickyInner.append(crumb, actions);
    sticky.append(stickyInner);
    pane.append(sticky);

    const body = el("div", "detail-body");

    const head = el("div", "doc-head");
    head.append(el("h1", "doc-title-static", card.title));
    head.append(el("p", "doc-summary-static", card.summary));
    body.append(head);

    if (card.archivedReason) {
      body.append(el("div", "banner banner-warn", `归档原因：${card.archivedReason}`));
    }

    const ruleBlock = el("div", "block");
    ruleBlock.append(el("span", "block-label", "可执行规则"));
    ruleBlock.append(el("pre", "rule-readonly", card.rule));
    body.append(ruleBlock);

    const metaGrid = el("div", "grid-2");
    const tBlock = el("div", "block");
    tBlock.append(el("span", "block-label", "触发条件"));
    tBlock.append(el("div", "block-hint", (card.triggers || []).join("；") || "未设置"));
    const nBlock = el("div", "block");
    nBlock.append(el("span", "block-label", "忽略边界"));
    nBlock.append(el("div", "block-hint", (card.negativeTriggers || []).join("；") || "未设置"));
    metaGrid.append(tBlock, nBlock);
    body.append(metaGrid);

    if (card.appliesTo?.length) {
      const pBlock = el("div", "block");
      pBlock.append(el("span", "block-label", "适用阶段"));
      pBlock.append(el("div", "block-hint", card.appliesTo.join(" · ")));
      body.append(pBlock);
    }

    if (card.status === "active") {
      body.append(buildProbeDisclosure(key, ui.scope, () => card, card.triggers || [], card.negativeTriggers || []));
    }

    body.append(el("div", "tech-foot", `卡片 ID：${card.id}`));
    pane.append(body);
  }

  function renderDetail(selected) {
    const pane = document.getElementById("detailPane");
    pane.textContent = "";

    if (!ui.data) {
      pane.append(el("div", "empty-state", "正在加载经验库…"));
      return;
    }
    if (!selected) {
      const empty = el("div", "empty-state");
      if (ui.tab === "pending" && ui.pendingFilter === "open" && !ui.query && ui.providerFilter === "all") {
        empty.append(el("strong", null, "全部待确认已处理"));
        empty.append(el("span", null, `当前有 ${ui.data.active.length} 张使用中的经验正在生效。`));
        const row = el("div", "empty-state-actions");
        const viewActive = el("button", "btn", `查看使用中 (${ui.data.active.length})`);
        viewActive.type = "button";
        viewActive.onclick = () => {
          ui.tab = "active";
          ui.selectedKey = null;
          ui.mobileDetail = false;
          render();
        };
        row.append(viewActive);
        empty.append(row);
      } else {
        empty.append(el("strong", null, "没有匹配的记录"));
        empty.append(el("span", null, "在左侧选择一条经验，或调整搜索与筛选条件。"));
      }
      pane.append(empty);
      return;
    }

    if (selected.kind === "pending") {
      renderPendingDetail(pane, selected.item);
    } else {
      renderLibraryDetail(pane, selected);
    }
  }

  function render() {
    const focus = captureFocusState();
    const listScrollEl = document.getElementById("listItems");
    const detailEl = document.getElementById("detailPane");
    const listScroll = listScrollEl.scrollTop;
    const detailScroll = detailEl.scrollTop;
    const winScroll = window.scrollY;

    renderTopbar();
    renderSubfilters();

    const entries = currentEntries();
    const selected = syncSelection(entries);
    const wb = document.getElementById("workbench");
    wb.classList.toggle("mobile-detail", Boolean(ui.mobileDetail && selected));

    renderList(entries);
    renderDetail(selected);

    listScrollEl.scrollTop = listScroll;
    detailEl.scrollTop = detailScroll;
    window.scrollTo(0, winScroll);
    restoreFocusState(focus);

    if (selected?.kind === "pending") {
      verifyVisibleAnchors(selected.item);
    }
  }

  for (const btn of document.querySelectorAll(".seg-btn")) {
    btn.onclick = () => {
      ui.tab = btn.dataset.tab;
      ui.selectedKey = null;
      ui.mobileDetail = false;
      ui.armedArchive.clear();
      render();
    };
  }

  document.getElementById("searchInput").oninput = (e) => {
    ui.query = e.target.value;
    ui.selectedKey = null;
    render();
  };

  document.getElementById("providerFilter").onchange = (e) => {
    ui.providerFilter = e.target.value;
    ui.selectedKey = null;
    render();
  };

  document.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = document.activeElement?.tagName;
    const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    if (e.key === "/" && !inInput) {
      e.preventDefault();
      document.getElementById("searchInput").focus();
      return;
    }
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !inInput) {
      const entries = currentEntries();
      if (!entries.length) return;
      e.preventDefault();
      const idx = entries.findIndex((item) => item.key === ui.selectedKey);
      const next = e.key === "ArrowDown"
        ? entries[Math.min(entries.length - 1, idx + 1)]
        : entries[Math.max(0, idx - 1)];
      if (next && next.key !== ui.selectedKey) {
        ui.armedArchive.clear();
        ui.selectedKey = next.key;
        render();
      }
    }
  });

  void loadState(false).catch((err) => showToast(err.message, { error: true, sticky: true }));
})();
