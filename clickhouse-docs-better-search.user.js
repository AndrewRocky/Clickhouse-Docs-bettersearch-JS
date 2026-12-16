// ==UserScript==
// @name         ClickHouse Docs: Better Search
// @namespace    https://github.com/ch-better-search
// @version      0.1.0
// @description  Adds a second search button to clickhouse.com/docs that finds functions, settings and engines by exact name (isNaN, is_nan, max_threads, ...).
// @match        https://clickhouse.com/docs
// @match        https://clickhouse.com/docs/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // Search core (no DOM; also loaded by test/eval.js under Node)
  // ---------------------------------------------------------------------------

  // Cloudflare "Search for Agents" endpoint that ClickHouse advertises in every
  // docs page's .md front matter. Hybrid (keyword + vector), returns Markdown.
  const ENDPOINT = '/docs/.well-known/search?q=';

  const RESULT_RE = /^## (.*)\n\nSource: (\S+)\nPath: (\S+)\nScore: ([\d.]+)\n/gm;

  function parseResults(markdown) {
    const matches = [...markdown.matchAll(RESULT_RE)];
    return matches.map((m, i) => {
      const end = i + 1 < matches.length ? matches[i + 1].index : markdown.length;
      const content = markdown.slice(m.index + m[0].length, end);
      const hash = m[2].indexOf('#');
      return {
        title: m[1].trim(),
        url: m[2],
        path: m[3],
        anchor: hash === -1 ? '' : safeDecode(m[2].slice(hash + 1)),
        score: Number(m[4]),
        aliases: parseAliases(content),
        syntax: parseSyntax(content),
        snippet: makeSnippet(content),
      };
    });
  }

  function safeDecode(s) {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  }

  function parseAliases(content) {
    const line = content.match(/^\*\*Aliases\*\*:\s*(.+)$/m);
    return line ? [...line[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]) : [];
  }

  function parseSyntax(content) {
    const block = content.match(/\*\*Syntax\*\*\s*```[^\n]*\n([^\n]+)/);
    return block ? block[1].trim() : '';
  }

  // Function sections are "description, **Syntax**, **Arguments**, ..."; only
  // the description makes a useful snippet.
  function makeSnippet(content) {
    return content
      .split(/^\*\*(?:Syntax|Aliases|Arguments|Parameters|Returned value|Examples?)\*\*/m)[0]
      // MDX component definitions that some chunks start with.
      .replace(/^export (?:const|function) [\s\S]*?^\};?$/gm, ' ')
      .replace(/^export (?:const|function) [\s\S]*$/m, ' ')
      .replace(/^import .*$/gm, ' ')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/<h\d[^>]*>[\s\S]*?<\/h\d>/g, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/^Introduced in:.*$/gm, ' ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/^[\s|:-]*-{3,}[\s|:-]*$/gm, ' ')
      .replace(/\*\*|`|^#+ |^\s*[*-] |\|/gm, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240);
  }

  // isNaN, is_nan, IS NAN, is-nan -> "isnan". Dots are kept so that
  // "system.parts" stays distinct from a hypothetical "systemparts".
  function normalize(s) {
    return s.toLowerCase().replace(/[\s_\-`()]+/g, '');
  }

  // The endpoint is case- and separator-sensitive in practice: "is nan",
  // "ReplacingMergeTree" and "to_date" miss, while "isnan",
  // "replacingmergetree" and "toDate" hit. For short identifier-like queries
  // we also send that second form.
  function queryVariant(query) {
    const q = query.trim();
    if (!/^[A-Za-z0-9_.\s-]+$/.test(q) || q.split(/\s+/).length > 3) return null;
    const v = /^\w+$/.test(q) && q.includes('_') ? camelCase(q) : normalize(q);
    return v.length >= 2 && v !== q ? v : null;
  }

  function camelCase(snake) {
    const [first = '', ...rest] = snake.split('_').filter(Boolean);
    return first.toLowerCase() + rest.map((p) => p[0].toUpperCase() + p.slice(1).toLowerCase()).join('');
  }

  // What a heading is about: "LowCardinality(T)" -> "LowCardinality",
  // "ReplacingMergeTree table engine" -> "ReplacingMergeTree". Settings groups
  // ("formatdatetime_* session settings") keep their "*" and match nothing.
  const TITLE_SUFFIX_RE =
    /\s+(table engine|engine|table function|functions?|data type|format|session settings|settings?|system table)$/i;

  function titleSubject(title) {
    return title.replace(/\(.*\)\s*$/, '').replace(TITLE_SUFFIX_RE, '');
  }

  // How well a result's own name matches the query:
  // 3 = a whole page about it, e.g. "LowCardinality(T)" at /data-types/lowcardinality
  // 2 = a section about it, e.g. "isNaN" at arithmetic-functions#isNaN (or an alias)
  // 1 = only the anchor or page slug matches
  // 0 = no name match
  function nameMatch(result, nq) {
    if (normalize(titleSubject(result.title)) === nq || result.aliases.some((a) => normalize(a) === nq)) {
      return result.anchor ? 2 : 3;
    }
    return normalize(result.anchor || result.path.split('/').pop()) === nq ? 1 : 0;
  }

  // Among name matches, prefer the reference over pages that mention a name
  // in passing. GRANT has a section per privilege, named after functions
  // (dictGet, ...).
  const LOW_PRIORITY_PATHS = [
    /^\/resources\/changelogs\//,
    /^\/concepts\/core-concepts\/glossary/,
    /^\/reference\/statements\/grant/,
  ];

  function pathPrior(path) {
    if (LOW_PRIORITY_PATHS.some((re) => re.test(path))) return -1;
    return path.startsWith('/reference/') ? 1 : 0;
  }

  // The original-case prefix of `anchor` that normalizes to `nq`, if any:
  // ("parseDateTimeBestEffortUSOrNull", "parsedatetimebesteffort") -> "parseDateTimeBestEffort"
  function anchorPrefix(anchor, nq) {
    let n = '';
    for (let i = 0; i < anchor.length; i++) {
      n += normalize(anchor[i]);
      if (n === nq) return anchor.slice(0, i + 1);
      if (!nq.startsWith(n)) return null;
    }
    return null;
  }

  // Function families (toDate/toDateOrNull/toDateOrZero, ...) live on one page
  // and the endpoint sometimes returns only the variants. Reference anchors
  // are the function names, so the base function's link can be inferred.
  function inferBaseFunction(query, results) {
    const nq = normalize(query);
    if (/\s/.test(query.trim()) || nq.length < 3) return null;
    for (const r of results) {
      if (!r.anchor || !r.path.startsWith('/reference/functions/')) continue;
      const name = anchorPrefix(r.anchor, nq);
      // Only at a camelCase/word boundary: toDate|OrNull, not arr|ayJoin.
      if (name && name !== r.anchor && /[A-Z0-9_]/.test(r.anchor[name.length])) {
        return {
          title: name,
          url: r.url.slice(0, r.url.indexOf('#') + 1) + encodeURIComponent(name),
          path: r.path,
          anchor: name,
          score: 0,
          aliases: [],
          syntax: '',
          snippet: `Inferred from ${r.title} on the same page.`,
          inferred: true,
        };
      }
    }
    return null;
  }

  // Name matches (from either list) first, then the primary list in the
  // endpoint's order, then whatever the variant found that the primary didn't.
  function rankResults(query, primary, variant) {
    const nq = normalize(query);
    const seen = new Map();
    const add = (r, order) => {
      const key = r.url.toLowerCase();
      if (!seen.has(key)) seen.set(key, { ...r, order, match: nameMatch(r, nq) });
    };
    primary.forEach((r, i) => add(r, i));
    variant.forEach((r, i) => add(r, primary.length + i));
    const entries = [...seen.values()];
    if (!entries.some((r) => r.match >= 2 && r.path.startsWith('/reference/'))) {
      const inferred = inferBaseFunction(query, entries);
      if (inferred) entries.push({ ...inferred, order: -1, match: 2 });
    }
    return entries.sort(
      (a, b) =>
        Math.sign(b.match) - Math.sign(a.match) ||
        b.match - a.match ||
        (b.match ? pathPrior(b.path) - pathPrior(a.path) : 0) ||
        a.order - b.order,
    );
  }

  async function fetchResults(query, { base = '', signal } = {}) {
    const res = await fetch(base + ENDPOINT + encodeURIComponent(query), { signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return parseResults(await res.text());
  }

  async function search(query, opts = {}) {
    const variant = queryVariant(query);
    const [primary, extra] = await Promise.all([
      fetchResults(query, opts),
      variant ? fetchResults(variant, opts).catch(() => []) : [],
    ]);
    return rankResults(query, primary, extra);
  }

  if (typeof window === 'undefined') {
    module.exports = { parseResults, normalize, queryVariant, rankResults, fetchResults, search };
    return;
  }

  // ---------------------------------------------------------------------------
  // UI: a button next to the site's own "Search..." button, opening a popup
  // ---------------------------------------------------------------------------

  // Desktop (#search-bar-entry) and mobile (#search-bar-entry-mobile) triggers.
  const SITE_TRIGGER_SELECTOR = 'button[data-search-item="trigger"]';
  const TRIGGER_CLASS = 'chbs-trigger';
  const DEBOUNCE_MS = 350;
  const MOD_KEY = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';

  // Lucide "search-code" (ISC).
  const ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/><path d="M9 8.5 7 11l2 2.5"/><path d="m13 13.5 2-2.5-2-2.5"/></svg>';

  // Lives in the page (the button sits in the site's flex row), so every
  // property the site's Tailwind preflight touches is set explicitly.
  const TRIGGER_CSS = `
    .${TRIGGER_CLASS} {
      box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; flex: none;
      width: 36px; height: 36px; margin: 0 0 0 8px; padding: 0; border: 0; border-radius: 12px;
      background: transparent; color: rgb(107 114 128); cursor: pointer; pointer-events: auto;
      box-shadow: inset 0 0 0 1px rgb(156 163 175 / .3);
    }
    .${TRIGGER_CLASS}:hover { color: rgb(17 24 39); box-shadow: inset 0 0 0 1px rgb(75 85 99 / .3); }
    .${TRIGGER_CLASS}:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
    html.dark .${TRIGGER_CLASS} { color: rgb(255 255 255 / .5); box-shadow: inset 0 0 0 1px rgb(255 255 255 / .12); }
    html.dark .${TRIGGER_CLASS}:hover { color: #fff; box-shadow: inset 0 0 0 1px rgb(255 255 255 / .25); }
    .${TRIGGER_CLASS}.chbs-compact { width: 32px; height: 32px; margin: 0; box-shadow: none; }
    .${TRIGGER_CLASS} svg { width: 18px; height: 18px; }
  `;

  const POPUP_CSS = `
    :host {
      all: initial;
      --bg: #fff; --fg: #18181b; --muted: #71717a; --border: rgb(0 0 0 / .1); --hover: #f4f4f5;
      --active-border: #a1a1aa; --accent: #18181b; --tag-fg: #3f6212; --tag-bg: #ecfccb;
      --code-bg: #f4f4f5; --backdrop: rgb(0 0 0 / .35);
      position: fixed; inset: 0; z-index: 2147483000;
      font: 14px/1.45 Inter, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif;
      color: var(--fg);
    }
    :host(.dark) {
      --bg: #1a1a1a; --fg: #f4f4f5; --muted: rgb(255 255 255 / .55); --border: rgb(255 255 255 / .1);
      --hover: rgb(255 255 255 / .06); --active-border: #faff69; --accent: #faff69;
      --tag-fg: #faff69; --tag-bg: rgb(250 255 105 / .1); --code-bg: rgb(255 255 255 / .07);
      --backdrop: rgb(0 0 0 / .6);
    }
    :host([hidden]) { display: none !important; }
    * { box-sizing: border-box; }
    .backdrop { position: absolute; inset: 0; background: var(--backdrop); }
    .panel {
      position: absolute; top: 10vh; left: 50%; transform: translateX(-50%);
      width: min(720px, calc(100vw - 32px)); max-height: 76vh; display: flex; flex-direction: column;
      background: var(--bg); border: 1px solid var(--border); border-radius: 14px;
      box-shadow: 0 24px 64px rgb(0 0 0 / .35); overflow: hidden;
    }
    .bar { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border-bottom: 1px solid var(--border); }
    .bar svg { width: 18px; height: 18px; color: var(--muted); flex: none; }
    input {
      flex: 1; min-width: 0; border: 0; outline: 0; padding: 4px 0;
      background: transparent; color: var(--fg); font: inherit; font-size: 16px;
    }
    input::placeholder { color: var(--muted); }
    kbd {
      font: 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace; padding: 3px 5px;
      border: 1px solid var(--border); border-radius: 5px; color: var(--muted);
    }
    .progress { height: 2px; overflow: hidden; flex: none; }
    .loading .progress::before {
      content: ''; display: block; width: 30%; height: 100%; background: var(--accent);
      animation: slide 1.1s ease-in-out infinite;
    }
    @keyframes slide { from { transform: translateX(-100%); } to { transform: translateX(340%); } }
    .loading .results { opacity: .55; }
    .status { padding: 14px 16px; color: var(--muted); }
    .status:empty, .results:empty { display: none; }
    .results { list-style: none; margin: 0; padding: 6px; overflow-y: auto; overscroll-behavior: contain; }
    li a {
      display: block; padding: 9px 12px; border: 1px solid transparent; border-radius: 10px;
      color: inherit; text-decoration: none;
    }
    li.active a { background: var(--hover); border-color: var(--active-border); }
    .crumbs { font-size: 12px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .title { display: flex; align-items: center; gap: 8px; margin-top: 2px; font-size: 15px; font-weight: 600; }
    .title > span:first-child { min-width: 0; overflow-wrap: anywhere; }
    .ident { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 14px; }
    .tag {
      padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 500; white-space: nowrap;
      color: var(--tag-fg); background: var(--tag-bg);
    }
    .tag.inferred { color: var(--muted); background: var(--code-bg); }
    .syntax {
      display: inline-block; max-width: 100%; margin-top: 4px; padding: 1px 6px; border-radius: 5px;
      background: var(--code-bg); font: 12.5px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .snippet {
      margin-top: 3px; font-size: 13px; color: var(--muted);
      display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
    }
    .footer {
      display: flex; flex-wrap: wrap; align-items: center; gap: 14px; padding: 8px 14px;
      border-top: 1px solid var(--border); font-size: 12px; color: var(--muted);
    }
    .footer .src { margin-left: auto; }
    @media (max-width: 640px) {
      .panel { top: 16px; max-height: calc(100vh - 32px); }
      .footer .keys { display: none; }
    }
    @media (prefers-reduced-motion: reduce) {
      .loading .progress::before { animation: none; width: 100%; opacity: .5; }
    }
  `;

  const HINT =
    'Exact names work in any spelling: isNaN, is_nan, max_threads, ReplacingMergeTree. Results take a second or two.';

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') node.className = v;
      else node.setAttribute(k, v);
    }
    node.append(...children.filter((c) => c != null && c !== false));
    return node;
  }

  function icon() {
    const span = el('span', { style: 'display:contents' });
    span.innerHTML = ICON;
    return span;
  }

  // "/reference/functions/regular-functions/arithmetic-functions"
  //   -> "Reference › Functions › Regular functions › Arithmetic functions"
  function breadcrumb(path) {
    return path
      .split('/')
      .filter(Boolean)
      .map((s) => s.replace(/[-_]+/g, ' '))
      .map((s) => s[0].toUpperCase() + s.slice(1))
      .join(' › ');
  }

  function createPopup() {
    const host = el('div', { id: 'chbs-host', hidden: '' });
    const root = host.attachShadow({ mode: 'open' });

    const input = el('input', {
      type: 'text',
      role: 'combobox',
      'aria-expanded': 'true',
      'aria-controls': 'results',
      'aria-autocomplete': 'list',
      'aria-label': 'Search the ClickHouse docs',
      placeholder: 'Function, setting, engine, type…',
      autocomplete: 'off',
      spellcheck: 'false',
    });
    const status = el('div', { class: 'status', role: 'status' });
    const list = el('ul', { class: 'results', id: 'results', role: 'listbox' });
    const panel = el(
      'div',
      { class: 'panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Better search' },
      el('div', { class: 'bar' }, icon(), input, el('kbd', {}, 'Esc')),
      el('div', { class: 'progress' }),
      status,
      list,
      el(
        'div',
        { class: 'footer' },
        el('span', { class: 'keys' }, el('kbd', {}, '↑'), ' ', el('kbd', {}, '↓'), ' select'),
        el('span', { class: 'keys' }, el('kbd', {}, '↵'), ' open'),
        el('span', { class: 'keys' }, el('kbd', {}, MOD_KEY), ' ', el('kbd', {}, '↵'), ' new tab'),
        el('span', { class: 'src' }, 'via clickhouse.com/docs/.well-known/search'),
      ),
    );
    const backdrop = el('div', { class: 'backdrop' });
    root.append(el('style', {}, POPUP_CSS), backdrop, panel);

    const cache = new Map();
    let results = [];
    let active = 0;
    let shownQuery = null; // query whose results are on screen
    let inflightQuery = null;
    let controller = null;
    let timer = 0;
    let pendingOpen = null; // Enter pressed before results arrived: { newTab }
    let opener = null;

    function renderItem(r, i) {
      const tag = r.inferred
        ? el(
            'span',
            { class: 'tag inferred', title: 'Not returned by the search API; inferred from a related function on the same page' },
            'inferred',
          )
        : r.match >= 2 && r.path.startsWith('/reference/')
          ? el('span', { class: 'tag' }, 'exact match')
          : null;
      // Monospace for names (isNaN, max_threads, system.parts), not for words
      // like "Example".
      const isIdent = /^[A-Za-z_][\w.]*$/.test(r.title) && (r.match > 0 || /[a-z][A-Z]|[_.]/.test(r.title));
      return el(
        'li',
        { role: 'option', id: `opt-${i}`, 'data-index': String(i) },
        el(
          'a',
          { href: r.url, tabindex: '-1' },
          el('div', { class: 'crumbs' }, breadcrumb(r.path)),
          el('div', { class: 'title' }, el('span', { class: isIdent ? 'ident' : '' }, r.title), tag),
          r.syntax ? el('code', { class: 'syntax' }, r.syntax) : null,
          r.snippet ? el('div', { class: 'snippet' }, r.snippet) : null,
        ),
      );
    }

    function updateActive(scroll = true) {
      [...list.children].forEach((li, i) => {
        li.classList.toggle('active', i === active);
        li.setAttribute('aria-selected', String(i === active));
      });
      const current = list.children[active];
      if (current) {
        input.setAttribute('aria-activedescendant', current.id);
        if (scroll) current.scrollIntoView({ block: 'nearest' });
      } else {
        input.removeAttribute('aria-activedescendant');
      }
    }

    function show(query, items) {
      shownQuery = query;
      results = items;
      active = 0;
      list.replaceChildren(...items.map(renderItem));
      list.scrollTop = 0;
      status.textContent = items.length ? '' : 'No results.';
      updateActive();
      const open = pendingOpen;
      pendingOpen = null;
      if (open && items[0]) navigate(items[0].url, open.newTab);
    }

    function showMessage(text) {
      shownQuery = null;
      results = [];
      list.replaceChildren();
      status.textContent = text;
      updateActive();
    }

    function cancelInflight() {
      if (controller) controller.abort();
      controller = null;
      inflightQuery = null;
      panel.classList.remove('loading');
    }

    async function run() {
      clearTimeout(timer);
      const query = input.value.trim();
      if (query === shownQuery || query === inflightQuery) return;
      cancelInflight();
      if (query.length < 2) {
        pendingOpen = null;
        showMessage(HINT);
        return;
      }
      if (cache.has(query)) {
        show(query, cache.get(query));
        return;
      }
      const ctrl = (controller = new AbortController());
      inflightQuery = query;
      panel.classList.add('loading');
      try {
        const items = await search(query, { signal: ctrl.signal });
        cache.set(query, items);
        if (controller === ctrl) show(query, items);
      } catch (err) {
        if (controller === ctrl) {
          pendingOpen = null;
          showMessage(`Search failed: ${err.message}`);
        }
      } finally {
        if (controller === ctrl) {
          controller = null;
          inflightQuery = null;
          panel.classList.remove('loading');
        }
      }
    }

    function navigate(url, newTab) {
      if (newTab) {
        window.open(url, '_blank', 'noopener');
        return;
      }
      close();
      location.assign(url);
    }

    function open(trigger) {
      opener = trigger;
      if (!host.isConnected) document.body.append(host);
      host.classList.toggle('dark', document.documentElement.classList.contains('dark'));
      host.hidden = false;
      input.focus();
      input.select();
      if (!input.value.trim()) showMessage(HINT);
    }

    function close() {
      host.hidden = true;
      clearTimeout(timer);
      pendingOpen = null;
      if (opener && opener.isConnected) opener.focus({ preventScroll: true });
    }

    input.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(run, DEBOUNCE_MS);
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!results.length) return;
        active = (active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
        updateActive();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const newTab = e.metaKey || e.ctrlKey;
        if (input.value.trim() !== shownQuery) {
          pendingOpen = { newTab };
          run();
        } else if (results[active]) {
          navigate(results[active].url, newTab);
        }
      }
    });

    panel.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
    });

    // Keep the site's own shortcuts from seeing keystrokes typed in the popup.
    for (const type of ['keydown', 'keyup', 'keypress']) host.addEventListener(type, (e) => e.stopPropagation());

    list.addEventListener('click', (e) => {
      const link = e.target.closest('a');
      if (!link || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      navigate(link.href, false);
    });

    list.addEventListener('mousemove', (e) => {
      const li = e.target.closest('li');
      if (li && Number(li.dataset.index) !== active) {
        active = Number(li.dataset.index);
        updateActive(false);
      }
    });

    backdrop.addEventListener('click', close);

    return { open };
  }

  let popup = null;

  function openPopup(trigger) {
    popup = popup || createPopup();
    popup.open(trigger);
  }

  function makeTrigger(compact) {
    const button = el('button', {
      type: 'button',
      class: compact ? `${TRIGGER_CLASS} chbs-compact` : TRIGGER_CLASS,
      title: 'Better search: exact function, setting and engine names',
      'aria-label': 'Better search',
    });
    button.innerHTML = ICON;
    button.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openPopup(button);
    });
    return button;
  }

  // The site re-renders its header on navigation, so this runs after every DOM
  // change and re-adds whatever went missing.
  function ensureTriggers() {
    if (!document.getElementById('chbs-style')) {
      document.head.append(el('style', { id: 'chbs-style' }, TRIGGER_CSS));
    }
    for (const siteTrigger of document.querySelectorAll(SITE_TRIGGER_SELECTOR)) {
      const next = siteTrigger.nextElementSibling;
      if (next && next.classList.contains(TRIGGER_CLASS)) continue;
      siteTrigger.after(makeTrigger(siteTrigger.id.endsWith('mobile')));
    }
  }

  let scheduled = false;
  new MutationObserver(() => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      ensureTriggers();
    });
  }).observe(document.body, { childList: true, subtree: true });
  ensureTriggers();
})();
