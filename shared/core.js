(() => {
  'use strict';

  const STORAGE_KEY = 'siteTabSidebarState';
  const SCHEMA_VERSION = 1;

  const MATCH_MODES = {
    SMART: 'smart',
    IGNORE_QUERY: 'ignore-query',
    STRICT: 'strict'
  };

  const DEDUPE_ACTIONS = {
    MARK: 'mark',
    KEEP_NEWEST: 'keep-newest',
    KEEP_OLDEST_SILENT: 'keep-oldest-silent',
    KEEP_OLDEST_SWITCH: 'keep-oldest-switch'
  };

  const VALID_MATCH_MODES = new Set(Object.values(MATCH_MODES));
  const VALID_DEDUPE_ACTIONS = new Set(Object.values(DEDUPE_ACTIONS));

  const TRACKING_PARAMS = new Set([
    'utm_source',
    'utm_medium',
    'utm_campaign',
    'utm_term',
    'utm_content',
    'utm_id',
    'fbclid',
    'gclid',
    'yclid',
    'mc_cid',
    'mc_eid',
    'si',
    'ref',
    'ref_src',
    'ref_url',
    'spm',
    '_ga',
    '_gl',
    'feature',
    'pp'
  ]);

  function createDefaultState() {
    return {
      version: SCHEMA_VERSION,
      sites: [],
      collapsedSiteIds: []
    };
  }

  function normalizeDomainInput(raw) {
    if (!raw || typeof raw !== 'string') return '';
    let input = raw.trim();
    if (!input) return '';

    // Add scheme if missing so URL parser works for bare domains like "github.com" or "example.com:8080/path"
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input)) {
      input = `https://${input}`;
    }

    try {
      const parsed = new URL(input);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return '';
      }
      let host = parsed.hostname.toLowerCase();
      if (!host) return '';
      if (host.startsWith('www.')) {
        host = host.slice(4);
      }
      return host;
    } catch (_) {
      return '';
    }
  }

  function extractHostFromUrl(url) {
    if (!url || typeof url !== 'string') return '';
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return '';
      }
      return parsed.hostname.toLowerCase();
    } catch (_) {
      return '';
    }
  }

  function hostMatchesDomain(host, domain) {
    if (!host || !domain) return false;
    const h = host.toLowerCase();
    const d = domain.toLowerCase();
    return h === d || h.endsWith(`.${d}`);
  }

  function findMatchingSite(url, sites) {
    const host = extractHostFromUrl(url);
    if (!host || !Array.isArray(sites)) return null;

    // Prefer the most specific (longest domain) match when subdomains overlap
    let best = null;
    for (const site of sites) {
      if (!site || !site.domain) continue;
      if (hostMatchesDomain(host, site.domain)) {
        if (!best || site.domain.length > best.domain.length) {
          best = site;
        }
      }
    }
    return best;
  }

  function normalizeUrlForDedupe(url, matchMode = MATCH_MODES.SMART) {
    if (!url || typeof url !== 'string') return '';

    if (matchMode === MATCH_MODES.STRICT) {
      return url.trim();
    }

    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return url.trim();
      }

      const host = parsed.hostname.toLowerCase();
      const port = parsed.port ? `:${parsed.port}` : '';
      let pathname = parsed.pathname || '/';
      if (pathname.length > 1 && pathname.endsWith('/')) {
        pathname = pathname.slice(0, -1);
      }

      if (matchMode === MATCH_MODES.IGNORE_QUERY) {
        return `${parsed.protocol}//${host}${port}${pathname}`;
      }

      // SMART mode: strip hash, normalize host/path, remove tracking/time params, sort remaining query params
      const isYoutubeWatch =
        (host === 'youtube.com' || host.endsWith('.youtube.com')) && pathname === '/watch';

      const params = [];
      for (const [k, v] of parsed.searchParams.entries()) {
        const lowerKey = k.toLowerCase();
        if (TRACKING_PARAMS.has(lowerKey) || lowerKey.startsWith('utm_')) continue;
        if (isYoutubeWatch && (lowerKey === 't' || lowerKey === 'index' || lowerKey === 'start_radio')) {
          continue;
        }
        params.push([k, v]);
      }

      params.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
      const query = params
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');

      return `${parsed.protocol}//${host}${port}${pathname}${query ? `?${query}` : ''}`;
    } catch (_) {
      return url.trim();
    }
  }

  function makeSiteId(domain) {
    return `site_${domain}`;
  }

  function defaultSiteName(domain) {
    if (!domain) return '';
    const known = {
      'youtube.com': 'YouTube',
      'github.com': 'GitHub',
      'gitlab.com': 'GitLab',
      'google.com': 'Google',
      'docs.google.com': 'Google Docs',
      'stackoverflow.com': 'Stack Overflow',
      'reddit.com': 'Reddit',
      'notion.so': 'Notion'
    };
    if (known[domain]) return known[domain];
    return domain;
  }

  function normalizeSite(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const domain = normalizeDomainInput(raw.domain || raw.url || '');
    if (!domain) return null;

    const matchMode = VALID_MATCH_MODES.has(raw.matchMode) ? raw.matchMode : MATCH_MODES.SMART;
    const dedupeAction = VALID_DEDUPE_ACTIONS.has(raw.dedupeAction)
      ? raw.dedupeAction
      : DEDUPE_ACTIONS.MARK;

    return {
      id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : makeSiteId(domain),
      domain,
      name:
        typeof raw.name === 'string' && raw.name.trim()
          ? raw.name.trim()
          : defaultSiteName(domain),
      matchMode,
      dedupeAction,
      createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now()
    };
  }

  function normalizeState(raw) {
    const base = createDefaultState();
    if (!raw || typeof raw !== 'object') return base;

    const sites = [];
    const seenDomains = new Set();
    if (Array.isArray(raw.sites)) {
      for (const item of raw.sites) {
        const site = normalizeSite(item);
        if (!site || seenDomains.has(site.domain)) continue;
        seenDomains.add(site.domain);
        sites.push(site);
      }
    }

    const validIds = new Set(sites.map((s) => s.id));
    const collapsedSiteIds = Array.isArray(raw.collapsedSiteIds)
      ? Array.from(new Set(raw.collapsedSiteIds.filter((id) => validIds.has(id))))
      : [];

    return {
      version: SCHEMA_VERSION,
      sites,
      collapsedSiteIds
    };
  }

  async function getState() {
    const res = await chrome.storage.local.get(STORAGE_KEY);
    return normalizeState(res[STORAGE_KEY]);
  }

  async function saveState(state) {
    const normalized = normalizeState(state);
    await chrome.storage.local.set({ [STORAGE_KEY]: normalized });
    return normalized;
  }

  async function updateState(mutator) {
    const state = await getState();
    const next = (await mutator(state)) || state;
    return saveState(next);
  }

  async function addSite({ domain, name, matchMode, dedupeAction }) {
    const normalizedDomain = normalizeDomainInput(domain);
    if (!normalizedDomain) {
      throw new Error('請輸入有效的網域或網址（例如 youtube.com 或 https://github.com/）');
    }

    let created = false;
    let targetSite = null;
    const state = await updateState((s) => {
      const existing = s.sites.find((item) => item.domain === normalizedDomain);
      if (existing) {
        targetSite = existing;
        return s;
      }
      targetSite = normalizeSite({
        id: makeSiteId(normalizedDomain),
        domain: normalizedDomain,
        name: name || defaultSiteName(normalizedDomain),
        matchMode: matchMode || MATCH_MODES.SMART,
        dedupeAction: dedupeAction || DEDUPE_ACTIONS.MARK,
        createdAt: Date.now()
      });
      s.sites.push(targetSite);
      created = true;
      return s;
    });

    return { state, site: targetSite, created };
  }

  async function updateSite(siteId, patch) {
    return updateState((s) => {
      const site = s.sites.find((item) => item.id === siteId);
      if (!site) return s;
      if (typeof patch.name === 'string' && patch.name.trim()) {
        site.name = patch.name.trim();
      }
      if (VALID_MATCH_MODES.has(patch.matchMode)) {
        site.matchMode = patch.matchMode;
      }
      if (VALID_DEDUPE_ACTIONS.has(patch.dedupeAction)) {
        site.dedupeAction = patch.dedupeAction;
      }
      return s;
    });
  }

  async function removeSite(siteId) {
    return updateState((s) => {
      s.sites = s.sites.filter((item) => item.id !== siteId);
      s.collapsedSiteIds = s.collapsedSiteIds.filter((id) => id !== siteId);
      return s;
    });
  }

  async function moveSite(siteId, direction) {
    return updateState((s) => {
      const idx = s.sites.findIndex((item) => item.id === siteId);
      if (idx === -1) return s;
      const targetIdx = idx + direction;
      if (targetIdx < 0 || targetIdx >= s.sites.length) return s;
      const copy = [...s.sites];
      [copy[idx], copy[targetIdx]] = [copy[targetIdx], copy[idx]];
      s.sites = copy;
      return s;
    });
  }

  async function toggleSiteCollapsed(siteId) {
    return updateState((s) => {
      if (s.collapsedSiteIds.includes(siteId)) {
        s.collapsedSiteIds = s.collapsedSiteIds.filter((id) => id !== siteId);
      } else {
        s.collapsedSiteIds.push(siteId);
      }
      return s;
    });
  }

  function analyzeSiteTabs(site, allTabs) {
    const matchedTabs = [];
    for (const tab of allTabs) {
      const url = tab.url || tab.pendingUrl || '';
      if (!url) continue;
      const best = findMatchingSite(url, [site]);
      if (best) {
        matchedTabs.push(tab);
      }
    }

    const keyMap = new Map();
    for (const tab of matchedTabs) {
      const url = tab.url || tab.pendingUrl || '';
      const key = normalizeUrlForDedupe(url, site.matchMode);
      if (!keyMap.has(key)) {
        keyMap.set(key, []);
      }
      keyMap.get(key).push(tab);
    }

    const duplicateTabIds = new Set();
    const duplicateKeyCounts = new Map();
    let extraDuplicateCount = 0;

    for (const [key, group] of keyMap.entries()) {
      if (group.length > 1) {
        duplicateKeyCounts.set(key, group.length);
        extraDuplicateCount += group.length - 1;
        for (const t of group) {
          duplicateTabIds.add(t.id);
        }
      }
    }

    return {
      tabs: matchedTabs,
      keyMap,
      duplicateTabIds,
      duplicateKeyCounts,
      extraDuplicateCount
    };
  }

  function analyzeAllSites(sites, allTabs) {
    const bySiteId = new Map();
    for (const site of sites) {
      bySiteId.set(site.id, []);
    }

    // Assign each tab to its single most-specific matching site
    for (const tab of allTabs) {
      const url = tab.url || tab.pendingUrl || '';
      const matched = findMatchingSite(url, sites);
      if (matched) {
        bySiteId.get(matched.id).push(tab);
      }
    }

    const results = [];
    let totalTrackedTabs = 0;
    let totalExtraDuplicates = 0;

    for (const site of sites) {
      const siteTabs = bySiteId.get(site.id) || [];
      const keyMap = new Map();
      for (const tab of siteTabs) {
        const url = tab.url || tab.pendingUrl || '';
        const key = normalizeUrlForDedupe(url, site.matchMode);
        if (!keyMap.has(key)) keyMap.set(key, []);
        keyMap.get(key).push(tab);
      }

      const duplicateTabIds = new Set();
      const duplicateKeyCounts = new Map();
      let extraDuplicateCount = 0;

      for (const [key, group] of keyMap.entries()) {
        if (group.length > 1) {
          duplicateKeyCounts.set(key, group.length);
          extraDuplicateCount += group.length - 1;
          for (const t of group) {
            duplicateTabIds.add(t.id);
          }
        }
      }

      totalTrackedTabs += siteTabs.length;
      totalExtraDuplicates += extraDuplicateCount;

      results.push({
        site,
        tabs: siteTabs,
        keyMap,
        duplicateTabIds,
        duplicateKeyCounts,
        extraDuplicateCount
      });
    }

    return {
      results,
      totalTrackedTabs,
      totalExtraDuplicates
    };
  }

  async function exportBackupJson() {
    const state = await getState();
    return JSON.stringify(
      {
        app: 'sitetab-sidebar',
        exportedAt: new Date().toISOString(),
        ...state
      },
      null,
      2
    );
  }

  async function importBackupJson(jsonText, mode = 'merge') {
    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch (_) {
      throw new Error('JSON 格式不正確，請確認備份檔案內容。');
    }

    const incoming = normalizeState(parsed);
    if (mode === 'replace') {
      return saveState(incoming);
    }

    return updateState((current) => {
      const merged = [...current.sites];
      const existingByDomain = new Map(merged.map((s) => [s.domain, s]));
      for (const site of incoming.sites) {
        if (!existingByDomain.has(site.domain)) {
          merged.push(site);
          existingByDomain.set(site.domain, site);
        }
      }
      return {
        version: SCHEMA_VERSION,
        sites: merged,
        collapsedSiteIds: current.collapsedSiteIds
      };
    });
  }

  function subscribe(callback) {
    const listener = (changes, areaName) => {
      if (areaName !== 'local' || !changes[STORAGE_KEY]) return;
      callback(normalizeState(changes[STORAGE_KEY].newValue));
    };
    chrome.storage.onChanged.addListener(listener);
    return () => chrome.storage.onChanged.removeListener(listener);
  }

  globalThis.SiteTabCore = {
    STORAGE_KEY,
    MATCH_MODES,
    DEDUPE_ACTIONS,
    createDefaultState,
    normalizeDomainInput,
    extractHostFromUrl,
    hostMatchesDomain,
    findMatchingSite,
    normalizeUrlForDedupe,
    defaultSiteName,
    normalizeState,
    getState,
    saveState,
    updateState,
    addSite,
    updateSite,
    removeSite,
    moveSite,
    toggleSiteCollapsed,
    analyzeSiteTabs,
    analyzeAllSites,
    exportBackupJson,
    importBackupJson,
    subscribe
  };
})();
