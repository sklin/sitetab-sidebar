importScripts('shared/core.js');

'use strict';

const processingTabIds = new Set();
let badgeTimer = null;

async function configureSidePanel() {
  try {
    if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    }
  } catch (err) {
    console.warn('[SiteTab Sidebar] Failed to configure side panel:', err);
  }
}

async function refreshBadgeNow() {
  try {
    const [state, allTabs] = await Promise.all([
      SiteTabCore.getState(),
      chrome.tabs.query({})
    ]);

    const { totalTrackedTabs, totalExtraDuplicates } = SiteTabCore.analyzeAllSites(
      state.sites,
      allTabs
    );

    if (totalExtraDuplicates > 0) {
      await chrome.action.setBadgeText({ text: String(totalExtraDuplicates) });
      await chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
    } else {
      await chrome.action.setBadgeText({ text: '' });
    }

    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ color: '#ffffff' });
    }

    const title =
      totalExtraDuplicates > 0
        ? `SiteTab Sidebar（追蹤分頁 ${totalTrackedTabs} · 重複 ${totalExtraDuplicates}）`
        : totalTrackedTabs > 0
          ? `SiteTab Sidebar（追蹤分頁 ${totalTrackedTabs}）`
          : '開啟 SiteTab Sidebar';
    await chrome.action.setTitle({ title });
  } catch (err) {
    console.warn('[SiteTab Sidebar] Badge refresh error:', err);
  }
}

function scheduleBadgeRefresh() {
  if (badgeTimer) clearTimeout(badgeTimer);
  badgeTimer = setTimeout(() => {
    badgeTimer = null;
    refreshBadgeNow();
  }, 150);
}

async function focusTab(tab) {
  if (!tab || typeof tab.id !== 'number') return;
  if (typeof tab.windowId === 'number') {
    try {
      await chrome.windows.update(tab.windowId, { focused: true });
    } catch (_) {
      // ignore window focus failure
    }
  }
  await chrome.tabs.update(tab.id, { active: true });
}

async function handleAutoDedupeForTab(tabId, url) {
  if (!tabId || !url || processingTabIds.has(tabId)) return;
  if (!/^https?:\/\//i.test(url)) return;

  processingTabIds.add(tabId);
  try {
    const state = await SiteTabCore.getState();
    const site = SiteTabCore.findMatchingSite(url, state.sites);
    if (!site || site.dedupeAction === SiteTabCore.DEDUPE_ACTIONS.MARK) {
      return;
    }

    const targetKey = SiteTabCore.normalizeUrlForDedupe(url, site.matchMode);
    if (!targetKey) return;

    const allTabs = await chrome.tabs.query({});
    const currentTab = allTabs.find((t) => t.id === tabId);
    if (!currentTab) return;

    const duplicates = allTabs
      .filter((t) => {
        if (t.id === tabId) return false;
        const otherUrl = t.url || t.pendingUrl || '';
        if (!otherUrl) return false;
        const otherSite = SiteTabCore.findMatchingSite(otherUrl, state.sites);
        if (!otherSite || otherSite.id !== site.id) return false;
        return SiteTabCore.normalizeUrlForDedupe(otherUrl, site.matchMode) === targetKey;
      })
      .sort((a, b) => {
        // Prefer pinned tabs first, then older tab id
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        return a.id - b.id;
      });

    if (duplicates.length === 0) return;

    if (site.dedupeAction === SiteTabCore.DEDUPE_ACTIONS.KEEP_NEWEST) {
      // Close older unpinned duplicate tabs silently without stealing focus
      const toClose = duplicates.filter((t) => !t.pinned).map((t) => t.id);
      if (toClose.length > 0) {
        await chrome.tabs.remove(toClose).catch(() => {});
      }
      return;
    }

    if (site.dedupeAction === SiteTabCore.DEDUPE_ACTIONS.KEEP_OLDEST_SILENT) {
      if (!currentTab.pinned) {
        await chrome.tabs.remove(tabId).catch(() => {});
      }
      return;
    }

    if (site.dedupeAction === SiteTabCore.DEDUPE_ACTIONS.KEEP_OLDEST_SWITCH) {
      const targetOldTab = duplicates[0];
      await focusTab(targetOldTab);
      if (!currentTab.pinned) {
        await chrome.tabs.remove(tabId).catch(() => {});
      }
    }
  } finally {
    processingTabIds.delete(tabId);
    scheduleBadgeRefresh();
  }
}

async function dedupeSiteNow(siteId) {
  const [state, allTabs] = await Promise.all([
    SiteTabCore.getState(),
    chrome.tabs.query({})
  ]);

  const { results } = SiteTabCore.analyzeAllSites(state.sites, allTabs);
  const entry = results.find((r) => r.site.id === siteId);
  if (!entry) {
    return { ok: false, error: '找不到指定的網站設定' };
  }

  const preferNewest = entry.site.dedupeAction === SiteTabCore.DEDUPE_ACTIONS.KEEP_NEWEST;
  const toClose = [];

  for (const group of entry.keyMap.values()) {
    if (group.length <= 1) continue;

    const sorted = [...group].sort((a, b) => {
      // Always protect pinned tabs first
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      // Next prefer active tab so user's current view isn't unexpectedly closed
      if (Boolean(a.active) !== Boolean(b.active)) return a.active ? -1 : 1;
      // Then obey newest vs oldest preference
      return preferNewest ? b.id - a.id : a.id - b.id;
    });

    // Keep sorted[0], close the rest if not pinned
    for (let i = 1; i < sorted.length; i += 1) {
      if (!sorted[i].pinned) {
        toClose.push(sorted[i].id);
      }
    }
  }

  if (toClose.length > 0) {
    await chrome.tabs.remove(toClose).catch(() => {});
  }

  scheduleBadgeRefresh();
  return { ok: true, closedCount: toClose.length };
}

chrome.runtime.onInstalled.addListener(() => {
  configureSidePanel();
  refreshBadgeNow();
});

chrome.runtime.onStartup.addListener(() => {
  configureSidePanel();
  refreshBadgeNow();
});

SiteTabCore.subscribe(() => {
  scheduleBadgeRefresh();
});

chrome.tabs.onCreated.addListener((tab) => {
  scheduleBadgeRefresh();
  const initialUrl = tab.url || tab.pendingUrl || '';
  if (initialUrl) {
    handleAutoDedupeForTab(tab.id, initialUrl);
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    handleAutoDedupeForTab(tabId, changeInfo.url);
    scheduleBadgeRefresh();
  } else if (changeInfo.status === 'complete' || changeInfo.pinned !== undefined) {
    scheduleBadgeRefresh();
  }
});

chrome.tabs.onRemoved.addListener(() => {
  scheduleBadgeRefresh();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  (async () => {
    switch (message.type) {
      case 'FOCUS_TAB': {
        const tab = await chrome.tabs.get(message.tabId);
        await focusTab(tab);
        sendResponse({ ok: true });
        break;
      }

      case 'CLOSE_TAB': {
        await chrome.tabs.remove(message.tabId);
        scheduleBadgeRefresh();
        sendResponse({ ok: true });
        break;
      }

      case 'DEDUPE_SITE': {
        const res = await dedupeSiteNow(message.siteId);
        sendResponse(res);
        break;
      }

      case 'TRACK_CURRENT_SITE': {
        const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        const tab = activeTabs[0];
        const url = tab?.url || '';
        const domain = SiteTabCore.normalizeDomainInput(url);
        if (!domain) {
          sendResponse({ ok: false, error: '目前分頁不是可追蹤的網頁（http/https）' });
          break;
        }
        const { site, created } = await SiteTabCore.addSite({ domain, pathPrefix: '' });
        scheduleBadgeRefresh();
        sendResponse({ ok: true, site, created });
        break;
      }

      default:
        sendResponse({ ok: false, error: `Unknown message: ${message.type}` });
    }
  })().catch((err) => {
    console.error('[SiteTab Sidebar] Message error:', err);
    sendResponse({ ok: false, error: String(err) });
  });

  return true;
});

configureSidePanel();
refreshBadgeNow();
