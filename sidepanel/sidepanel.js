(() => {
  'use strict';

  const MATCH_MODE_LABELS = {
    smart: '智慧比對',
    'ignore-query': '忽略 ? 參數',
    strict: '嚴格完整 URL'
  };

  const DEDUPE_ACTION_LABELS = {
    mark: '僅標記提醒',
    'keep-newest': '留新關舊（不跳轉）',
    'keep-oldest-silent': '留舊關新（不跳轉）',
    'keep-oldest-switch': '留舊並切換'
  };

  let currentState = SiteTabCore.createDefaultState();
  let allTabs = [];
  let windowLabels = new Map();
  let currentWindowId = null;
  let searchQuery = '';
  let filterDuplicatesOnly = false;
  let openSettingsSiteIds = new Set();
  let pendingImportMode = 'merge';
  let refreshTimer = null;
  let toastTimer = null;

  const els = {
    summaryText: document.getElementById('summaryText'),
    trackCurrentBtn: document.getElementById('trackCurrentBtn'),
    tabBtns: Array.from(document.querySelectorAll('.tab-btn')),
    tabPanels: {
      overview: document.getElementById('tab-overview'),
      sites: document.getElementById('tab-sites')
    },
    overviewTabCount: document.getElementById('overviewTabCount'),
    overviewDupBadge: document.getElementById('overviewDupBadge'),
    sitesCount: document.getElementById('sitesCount'),
    tabSearchInput: document.getElementById('tabSearchInput'),
    filterDupBtn: document.getElementById('filterDupBtn'),
    siteGroupsContainer: document.getElementById('siteGroupsContainer'),
    overviewEmpty: document.getElementById('overviewEmpty'),
    emptyGoSitesBtn: document.getElementById('emptyGoSitesBtn'),
    addSiteForm: document.getElementById('addSiteForm'),
    siteDomainInput: document.getElementById('siteDomainInput'),
    siteNameInput: document.getElementById('siteNameInput'),
    siteMatchModeSelect: document.getElementById('siteMatchModeSelect'),
    siteDedupeActionSelect: document.getElementById('siteDedupeActionSelect'),
    managedSitesList: document.getElementById('managedSitesList'),
    exportJsonBtn: document.getElementById('exportJsonBtn'),
    importMergeBtn: document.getElementById('importMergeBtn'),
    importReplaceBtn: document.getElementById('importReplaceBtn'),
    importFileInput: document.getElementById('importFileInput'),
    statusToast: document.getElementById('statusToast')
  };

  function showToast(text) {
    els.statusToast.textContent = text;
    els.statusToast.classList.add('is-visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.statusToast.classList.remove('is-visible');
    }, 2400);
  }

  function sendMessage(payload) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(payload, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(res || { ok: false });
      });
    });
  }

  function switchView(tabName) {
    els.tabBtns.forEach((btn) => {
      const isActive = btn.dataset.tab === tabName;
      btn.classList.toggle('is-active', isActive);
      btn.setAttribute('aria-selected', String(isActive));
    });
    Object.entries(els.tabPanels).forEach(([name, panel]) => {
      panel.classList.toggle('is-active', name === tabName);
    });
  }

  function formatTabPath(url) {
    if (!url) return '';
    try {
      const parsed = new URL(url);
      const pathAndQuery = `${parsed.pathname}${parsed.search}${parsed.hash}`;
      return pathAndQuery === '/' ? parsed.hostname : pathAndQuery;
    } catch (_) {
      return url;
    }
  }

  async function loadTabsAndWindows() {
    const [tabs, windows, lastFocused] = await Promise.all([
      chrome.tabs.query({}),
      chrome.windows.getAll({ populate: false }),
      chrome.windows.getLastFocused({ populate: false, windowTypes: ['normal'] }).catch(() => null)
    ]);

    allTabs = tabs;
    currentWindowId = lastFocused?.id ?? null;

    const tabWindowIds = new Set(tabs.map((t) => t.windowId));
    const normalWindows = windows
      .filter((win) => win.type === 'normal' && tabWindowIds.has(win.id))
      .sort((a, b) => a.id - b.id);

    windowLabels = new Map();
    normalWindows.forEach((win, idx) => {
      windowLabels.set(win.id, `視窗 ${idx + 1}`);
    });
  }

  function scheduleRefresh() {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(async () => {
      refreshTimer = null;
      await loadTabsAndWindows();
      render();
    }, 90);
  }

  function createFavicon(tab) {
    const fallbackChar = (tab.title || '#').trim().slice(0, 1).toUpperCase() || '#';
    if (tab.favIconUrl && /^https?:\/\//i.test(tab.favIconUrl)) {
      const img = document.createElement('img');
      img.className = 'tab-favicon';
      img.src = tab.favIconUrl;
      img.alt = '';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', () => {
        const div = document.createElement('div');
        div.className = 'tab-favicon-fallback';
        div.textContent = fallbackChar;
        img.replaceWith(div);
      });
      return img;
    }
    const div = document.createElement('div');
    div.className = 'tab-favicon-fallback';
    div.textContent = fallbackChar;
    return div;
  }

  function createMatchSelect(selectedValue, onChange) {
    const sel = document.createElement('select');
    sel.className = 'select';
    for (const [val, label] of Object.entries(MATCH_MODE_LABELS)) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      if (val === selectedValue) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.addEventListener('change', () => onChange(sel.value));
    return sel;
  }

  function createDedupeSelect(selectedValue, onChange) {
    const sel = document.createElement('select');
    sel.className = 'select';
    const fullLabels = {
      mark: '僅標記提醒',
      'keep-newest': '保留新分頁、關舊分頁（不跳轉）',
      'keep-oldest-silent': '保留舊分頁、關新分頁（不跳轉）',
      'keep-oldest-switch': '保留舊分頁並切換過去'
    };
    for (const [val, label] of Object.entries(fullLabels)) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      if (val === selectedValue) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.addEventListener('change', () => onChange(sel.value));
    return sel;
  }

  function renderOverview() {
    const { results, totalTrackedTabs, totalExtraDuplicates } = SiteTabCore.analyzeAllSites(
      currentState.sites,
      allTabs
    );

    els.overviewTabCount.textContent = String(totalTrackedTabs);
    els.overviewDupBadge.textContent = `${totalExtraDuplicates}重複`;
    els.overviewDupBadge.classList.toggle('hidden', totalExtraDuplicates === 0);

    els.summaryText.textContent =
      totalExtraDuplicates > 0
        ? `追蹤分頁 ${totalTrackedTabs} · 重複 ${totalExtraDuplicates}`
        : windowLabels.size > 1
          ? `追蹤分頁 ${totalTrackedTabs} · 跨 ${windowLabels.size} 個視窗`
          : `追蹤分頁 ${totalTrackedTabs}`;

    els.filterDupBtn.classList.toggle('is-active', filterDuplicatesOnly);
    els.filterDupBtn.textContent =
      totalExtraDuplicates > 0 ? `僅看重複 (${totalExtraDuplicates})` : '僅看重複';

    els.siteGroupsContainer.innerHTML = '';

    const hasSites = currentState.sites.length > 0;
    els.overviewEmpty.classList.toggle('hidden', hasSites);
    if (!hasSites) return;

    const query = searchQuery.trim().toLowerCase();
    const multiWindow = windowLabels.size > 1;
    let renderedCards = 0;

    for (const entry of results) {
      const { site, tabs, duplicateTabIds, duplicateKeyCounts, extraDuplicateCount } = entry;

      let displayTabs = [...tabs].sort((a, b) => {
        // Stable order: fixed by windowId, then original tab bar index
        if (a.windowId !== b.windowId) return a.windowId - b.windowId;
        return a.index - b.index;
      });

      if (filterDuplicatesOnly) {
        displayTabs = displayTabs.filter((t) => duplicateTabIds.has(t.id));
        if (displayTabs.length === 0) continue;
      }

      if (query) {
        const ruleDisplay = SiteTabCore.formatSiteRule(site).toLowerCase();
        const siteNameMatches =
          site.name.toLowerCase().includes(query) || ruleDisplay.includes(query);
        if (!siteNameMatches) {
          displayTabs = displayTabs.filter((t) => {
            const title = (t.title || '').toLowerCase();
            const url = (t.url || t.pendingUrl || '').toLowerCase();
            return title.includes(query) || url.includes(query);
          });
          if (displayTabs.length === 0) continue;
        }
      }

      renderedCards += 1;
      const isCollapsed = currentState.collapsedSiteIds.includes(site.id) && !query && !filterDuplicatesOnly;
      const showInlineSettings = openSettingsSiteIds.has(site.id);

      const card = document.createElement('div');
      card.className = `site-card ${extraDuplicateCount > 0 ? 'has-duplicates' : ''}`;

      // Header
      const header = document.createElement('div');
      header.className = 'site-card-header';
      header.addEventListener('click', async () => {
        currentState = await SiteTabCore.toggleSiteCollapsed(site.id);
        renderOverview();
      });

      const left = document.createElement('div');
      left.className = 'site-card-left';

      const chevron = document.createElement('span');
      chevron.className = 'chevron';
      chevron.textContent = isCollapsed ? '▸' : '▾';
      left.appendChild(chevron);

      const titleWrap = document.createElement('div');
      titleWrap.className = 'site-title-wrap';

      const nameEl = document.createElement('span');
      nameEl.className = 'site-name';
      nameEl.textContent = site.name;
      titleWrap.appendChild(nameEl);

      const ruleLabel = SiteTabCore.formatSiteRule(site);
      if (site.name.toLowerCase() !== ruleLabel.toLowerCase()) {
        const domEl = document.createElement('span');
        domEl.className = 'site-domain-sub';
        domEl.textContent = ruleLabel;
        titleWrap.appendChild(domEl);
      }

      left.appendChild(titleWrap);
      header.appendChild(left);

      const right = document.createElement('div');
      right.className = 'site-card-right';

      if (extraDuplicateCount > 0) {
        const dupPill = document.createElement('span');
        dupPill.className = 'pill pill-dup';
        dupPill.textContent = `重複 ${extraDuplicateCount}`;
        right.appendChild(dupPill);

        const dedupeBtn = document.createElement('button');
        dedupeBtn.type = 'button';
        dedupeBtn.className = 'btn btn-xs btn-danger';
        dedupeBtn.textContent = '清理重複';
        dedupeBtn.title = '僅關閉此網站多餘的重複分頁（保留每個網址 1 個分頁）';
        dedupeBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const res = await sendMessage({ type: 'DEDUPE_SITE', siteId: site.id });
          if (res?.ok) {
            showToast(`已清理「${site.name}」共 ${res.closedCount} 個重複分頁`);
            scheduleRefresh();
          }
        });
        right.appendChild(dedupeBtn);
      }

      const countPill = document.createElement('span');
      countPill.className = 'pill pill-count';
      countPill.textContent = `${tabs.length}`;
      countPill.title = `目前開啟 ${tabs.length} 個分頁`;
      right.appendChild(countPill);

      const gearBtn = document.createElement('button');
      gearBtn.type = 'button';
      gearBtn.className = 'btn btn-xs btn-ghost';
      gearBtn.textContent = '⚙';
      gearBtn.title = '調整此網站的比對與防重複規則';
      gearBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (openSettingsSiteIds.has(site.id)) {
          openSettingsSiteIds.delete(site.id);
        } else {
          openSettingsSiteIds.add(site.id);
        }
        renderOverview();
      });
      right.appendChild(gearBtn);

      header.appendChild(right);
      card.appendChild(header);

      // Inline per-site settings drawer
      if (showInlineSettings) {
        const drawer = document.createElement('div');
        drawer.className = 'site-inline-settings';

        const row1 = document.createElement('div');
        row1.className = 'site-inline-row';
        const l1 = document.createElement('label');
        l1.textContent = '重複判定';
        row1.appendChild(l1);
        row1.appendChild(
          createMatchSelect(site.matchMode, async (val) => {
            currentState = await SiteTabCore.updateSite(site.id, { matchMode: val });
            render();
            showToast(`已更新「${site.name}」比對規則`);
          })
        );
        drawer.appendChild(row1);

        const row2 = document.createElement('div');
        row2.className = 'site-inline-row';
        const l2 = document.createElement('label');
        l2.textContent = '防重複策略';
        row2.appendChild(l2);
        row2.appendChild(
          createDedupeSelect(site.dedupeAction, async (val) => {
            currentState = await SiteTabCore.updateSite(site.id, { dedupeAction: val });
            render();
            showToast(`已更新「${site.name}」防重複策略`);
          })
        );
        drawer.appendChild(row2);

        card.appendChild(drawer);
      }

      if (!isCollapsed) {
        const ruleBar = document.createElement('div');
        ruleBar.className = 'site-rule-bar';
        ruleBar.textContent = `${MATCH_MODE_LABELS[site.matchMode] || site.matchMode} · ${
          DEDUPE_ACTION_LABELS[site.dedupeAction] || site.dedupeAction
        }`;
        card.appendChild(ruleBar);

        if (displayTabs.length === 0) {
          const emptyTabs = document.createElement('div');
          emptyTabs.className = 'site-empty-tabs';
          emptyTabs.textContent = '目前沒有開啟中的分頁';
          card.appendChild(emptyTabs);
        } else {
          const list = document.createElement('div');
          list.className = 'tab-list';

          for (const tab of displayTabs) {
            const tabUrl = tab.url || tab.pendingUrl || '';
            const normKey = SiteTabCore.normalizeUrlForDedupe(tabUrl, site.matchMode);
            const dupCount = duplicateKeyCounts.get(normKey) || 1;
            const isDup = dupCount > 1;
            const isCurrentActive = Boolean(tab.active && tab.windowId === currentWindowId);

            const row = document.createElement('div');
            row.className = `tab-row ${isDup ? 'is-duplicate' : ''} ${
              isCurrentActive ? 'is-active-tab' : ''
            }`;

            const main = document.createElement('div');
            main.className = 'tab-main';
            main.title = `${tab.title || '(無標題)'}\n${tabUrl}`;
            main.addEventListener('click', async () => {
              await sendMessage({ type: 'FOCUS_TAB', tabId: tab.id });
            });

            main.appendChild(createFavicon(tab));

            const info = document.createElement('div');
            info.className = 'tab-info';

            const titleEl = document.createElement('div');
            titleEl.className = 'tab-title';
            titleEl.textContent = tab.title || tabUrl || '(載入中...)';
            info.appendChild(titleEl);

            const pathEl = document.createElement('div');
            pathEl.className = 'tab-path';
            pathEl.textContent = formatTabPath(tabUrl);
            info.appendChild(pathEl);

            const meta = document.createElement('div');
            meta.className = 'tab-meta';

            if (isDup) {
              const p = document.createElement('span');
              p.className = 'pill pill-dup';
              p.textContent = `重複 ×${dupCount}`;
              meta.appendChild(p);
            }
            if (isCurrentActive) {
              const p = document.createElement('span');
              p.className = 'pill pill-active';
              p.textContent = '目前分頁';
              meta.appendChild(p);
            }
            if (tab.pinned) {
              const p = document.createElement('span');
              p.className = 'pill pill-pin';
              p.textContent = '釘選';
              meta.appendChild(p);
            }
            if (multiWindow || !windowLabels.has(tab.windowId)) {
              const p = document.createElement('span');
              p.className = 'pill pill-win';
              p.textContent = windowLabels.get(tab.windowId) || '獨立視窗';
              meta.appendChild(p);
            }

            if (meta.childElementCount > 0) {
              info.appendChild(meta);
            }

            main.appendChild(info);
            row.appendChild(main);

            const closeBtn = document.createElement('button');
            closeBtn.type = 'button';
            closeBtn.className = 'tab-close-btn';
            closeBtn.textContent = '×';
            closeBtn.title = '關閉此分頁';
            closeBtn.setAttribute('aria-label', `關閉分頁：${tab.title || ''}`);
            closeBtn.addEventListener('click', async (e) => {
              e.stopPropagation();
              const res = await sendMessage({ type: 'CLOSE_TAB', tabId: tab.id });
              if (res?.ok) {
                scheduleRefresh();
              }
            });
            row.appendChild(closeBtn);

            list.appendChild(row);
          }

          card.appendChild(list);
        }
      }

      els.siteGroupsContainer.appendChild(card);
    }

    if (renderedCards === 0) {
      const noMatch = document.createElement('div');
      noMatch.className = 'empty-state';
      noMatch.textContent = filterDuplicatesOnly
        ? '目前追蹤的網站沒有重複分頁'
        : '找不到符合搜尋條件的分頁';
      els.siteGroupsContainer.appendChild(noMatch);
    }
  }

  function renderManagedSites() {
    els.sitesCount.textContent = String(currentState.sites.length);
    els.managedSitesList.innerHTML = '';

    if (currentState.sites.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = '尚未新增任何追蹤網站';
      els.managedSitesList.appendChild(empty);
      return;
    }

    currentState.sites.forEach((site, idx) => {
      const card = document.createElement('div');
      card.className = 'managed-site-card';

      const top = document.createElement('div');
      top.className = 'managed-site-top';

      const titleWrap = document.createElement('div');
      titleWrap.className = 'site-title-wrap';

      const nameEl = document.createElement('span');
      nameEl.className = 'site-name';
      nameEl.textContent = site.name;
      titleWrap.appendChild(nameEl);

      const ruleLabel = SiteTabCore.formatSiteRule(site);
      const domEl = document.createElement('span');
      domEl.className = 'site-domain-sub';
      domEl.textContent = ruleLabel;
      titleWrap.appendChild(domEl);

      top.appendChild(titleWrap);

      const actions = document.createElement('div');
      actions.className = 'managed-site-actions';

      if (idx > 0) {
        const upBtn = document.createElement('button');
        upBtn.type = 'button';
        upBtn.className = 'btn btn-xs btn-ghost';
        upBtn.textContent = '↑';
        upBtn.title = '上移';
        upBtn.addEventListener('click', async () => {
          currentState = await SiteTabCore.moveSite(site.id, -1);
          render();
        });
        actions.appendChild(upBtn);
      }

      if (idx < currentState.sites.length - 1) {
        const downBtn = document.createElement('button');
        downBtn.type = 'button';
        downBtn.className = 'btn btn-xs btn-ghost';
        downBtn.textContent = '↓';
        downBtn.title = '下移';
        downBtn.addEventListener('click', async () => {
          currentState = await SiteTabCore.moveSite(site.id, 1);
          render();
        });
        actions.appendChild(downBtn);
      }

      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'btn btn-xs btn-secondary';
      renameBtn.textContent = '改名';
      renameBtn.addEventListener('click', async () => {
        const nextName = prompt(`修改「${ruleLabel}」的顯示名稱：`, site.name);
        if (nextName && nextName.trim()) {
          currentState = await SiteTabCore.updateSite(site.id, { name: nextName.trim() });
          render();
          showToast('已更新顯示名稱');
        }
      });
      actions.appendChild(renameBtn);

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'btn btn-xs btn-danger-outline';
      removeBtn.textContent = '移除';
      removeBtn.title = '停止追蹤此網站（不會關閉任何分頁）';
      removeBtn.addEventListener('click', async () => {
        currentState = await SiteTabCore.removeSite(site.id);
        openSettingsSiteIds.delete(site.id);
        render();
        showToast(`已停止追蹤：${site.name}`);
      });
      actions.appendChild(removeBtn);

      top.appendChild(actions);
      card.appendChild(top);

      const row = document.createElement('div');
      row.className = 'form-row-2';

      const g1 = document.createElement('div');
      g1.className = 'form-group';
      const l1 = document.createElement('label');
      l1.className = 'form-label';
      l1.textContent = '重複判定';
      g1.appendChild(l1);
      g1.appendChild(
        createMatchSelect(site.matchMode, async (val) => {
          currentState = await SiteTabCore.updateSite(site.id, { matchMode: val });
          render();
        })
      );
      row.appendChild(g1);

      const g2 = document.createElement('div');
      g2.className = 'form-group';
      const l2 = document.createElement('label');
      l2.className = 'form-label';
      l2.textContent = '防重複策略';
      g2.appendChild(l2);
      g2.appendChild(
        createDedupeSelect(site.dedupeAction, async (val) => {
          currentState = await SiteTabCore.updateSite(site.id, { dedupeAction: val });
          render();
        })
      );
      row.appendChild(g2);

      card.appendChild(row);
      els.managedSitesList.appendChild(card);
    });
  }

  function render() {
    renderOverview();
    renderManagedSites();
  }

  function bindEvents() {
    els.tabBtns.forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.tab));
    });

    els.emptyGoSitesBtn.addEventListener('click', () => {
      switchView('sites');
      els.siteDomainInput.focus();
    });

    els.trackCurrentBtn.addEventListener('click', async () => {
      const res = await sendMessage({ type: 'TRACK_CURRENT_SITE' });
      if (!res?.ok) {
        showToast(res?.error || '無法追蹤目前分頁');
        return;
      }
      currentState = await SiteTabCore.getState();
      await loadTabsAndWindows();
      render();
      const ruleLabel = SiteTabCore.formatSiteRule(res.site);
      showToast(
        res.created
          ? `已新增追蹤：${res.site.name} (${ruleLabel})`
          : `「${res.site.name}」已在追蹤清單中`
      );
    });

    els.tabSearchInput.addEventListener('input', (e) => {
      searchQuery = e.target.value || '';
      renderOverview();
    });

    els.filterDupBtn.addEventListener('click', () => {
      filterDuplicatesOnly = !filterDuplicatesOnly;
      renderOverview();
    });

    els.addSiteForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const { state, site, created } = await SiteTabCore.addSite({
          domain: els.siteDomainInput.value,
          name: els.siteNameInput.value,
          matchMode: els.siteMatchModeSelect.value,
          dedupeAction: els.siteDedupeActionSelect.value
        });
        currentState = state;
        els.siteDomainInput.value = '';
        els.siteNameInput.value = '';
        els.siteMatchModeSelect.value = SiteTabCore.MATCH_MODES.SMART;
        els.siteDedupeActionSelect.value = SiteTabCore.DEDUPE_ACTIONS.MARK;
        await loadTabsAndWindows();
        render();
        const ruleLabel = SiteTabCore.formatSiteRule(site);
        showToast(
          created
            ? `已新增追蹤：${site.name} (${ruleLabel})`
            : `「${ruleLabel}」已在追蹤清單中`
        );
      } catch (err) {
        showToast(err.message || '新增失敗');
      }
    });

    els.exportJsonBtn.addEventListener('click', async () => {
      const json = await SiteTabCore.exportBackupJson();
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      a.href = url;
      a.download = `sitetab-sidebar-backup-${stamp}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast('已匯出設定備份 JSON');
    });

    els.importMergeBtn.addEventListener('click', () => {
      pendingImportMode = 'merge';
      els.importFileInput.value = '';
      els.importFileInput.click();
    });

    els.importReplaceBtn.addEventListener('click', () => {
      if (!confirm('「覆蓋匯入」會取代目前的追蹤網站清單與設定，確定要繼續嗎？')) {
        return;
      }
      pendingImportMode = 'replace';
      els.importFileInput.value = '';
      els.importFileInput.click();
    });

    els.importFileInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        currentState = await SiteTabCore.importBackupJson(text, pendingImportMode);
        await loadTabsAndWindows();
        render();
        showToast(pendingImportMode === 'replace' ? '已完成覆蓋匯入' : '已完成合併匯入');
      } catch (err) {
        showToast(err.message || '匯入失敗');
      }
    });
  }

  async function init() {
    bindEvents();
    currentState = await SiteTabCore.getState();
    await loadTabsAndWindows();
    render();

    SiteTabCore.subscribe((nextState) => {
      currentState = nextState;
      render();
    });

    chrome.tabs.onCreated.addListener(scheduleRefresh);
    chrome.tabs.onRemoved.addListener(scheduleRefresh);
    chrome.tabs.onActivated.addListener(scheduleRefresh);
    chrome.tabs.onMoved.addListener(scheduleRefresh);
    chrome.tabs.onAttached.addListener(scheduleRefresh);
    chrome.tabs.onDetached.addListener(scheduleRefresh);
    chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
      if (
        changeInfo.url ||
        changeInfo.title ||
        changeInfo.status === 'complete' ||
        changeInfo.pinned !== undefined ||
        changeInfo.favIconUrl
      ) {
        scheduleRefresh();
      }
    });
    chrome.windows.onFocusChanged.addListener(scheduleRefresh);
    chrome.windows.onRemoved.addListener(scheduleRefresh);
  }

  init().catch((err) => {
    console.error('[SiteTab Sidebar] Side panel init error:', err);
  });
})();
