// ==UserScript==
// @name         hh.ru — отклики и скрытые детали вакансий
// @namespace    hh-responses-counter
// @version      2.1.0
// @description  Показывает в выдаче и на странице вакансии: число откликов, перевыкладывание, рекрутер онлайн, ИИ-разбор откликов, тест, обязательное письмо, IT-аккредитацию, зарплату на руки
// @match        https://hh.ru/*
// @match        https://*.hh.ru/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  /**
   * vacancyId -> {
   *   total, online, managerOnline, created, published,
   *   ai, test, letter, itAccredited, comp
   * }
   */
  const stats = new Map();
  const pending = new Set();
  const fetched = new Set();
  let active = 0;
  const queue = [];
  let renderTimer = null;
  let saveTimer = null;

  // ---------- кэш между страницами ----------
  // Часть полей (дата создания, тест, письмо, рекрутер онлайн) есть только в выдаче —
  // запоминаем их, чтобы показать и на странице вакансии.
  const CACHE_KEY = 'hhrc-cache-v2';
  const CACHE_MAX = 1500;
  let cache = {};
  try { cache = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}') || {}; } catch (_) { cache = {}; }

  function saveCache() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try {
        const keys = Object.keys(cache);
        if (keys.length > CACHE_MAX) {
          keys.sort((a, b) => (cache[a].ts || 0) - (cache[b].ts || 0));
          for (const k of keys.slice(0, keys.length - CACHE_MAX)) delete cache[k];
        }
        localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
      } catch (_) { /* приватный режим / переполнение — не страшно */ }
    }, 500);
  }

  // ---------- разбор полей ----------
  function propertyTypes(vp) {
    const out = new Set();
    (function walk(o) {
      if (!o || typeof o !== 'object') return;
      if (Array.isArray(o)) { o.forEach(walk); return; }
      if (typeof o.propertyType === 'string') out.add(o.propertyType);
      for (const k in o) if (o[k] && typeof o[k] === 'object') walk(o[k]);
    })(vp);
    return out;
  }

  function parseComp(c) {
    if (!c || c.noCompensation || (c.from == null && c.to == null)) return null;
    return {
      from: c.perModeFrom ?? c.from ?? null,
      to: c.perModeTo ?? c.to ?? null,
      gross: c.gross === true,
      currency: c.currencyCode || 'RUR',
      mode: c.mode || 'MONTH',
    };
  }

  function ts(t) {
    if (!t) return null;
    if (typeof t === 'string') return Date.parse(t) || null;
    if (t.$) return Date.parse(t.$) || null;
    if (t['@timestamp']) return t['@timestamp'] * 1000;
    return null;
  }

  // карточка из выдачи
  function fromSerpItem(v) {
    const props = propertyTypes(v.vacancyProperties);
    return {
      total: v.totalResponsesCount,
      online: v.online_users_count,
      managerOnline: v.employerManager && v.employerManager.latestActivity
        ? v.employerManager.latestActivity === 'online' : undefined,
      created: ts(v.creationTime),
      published: ts(v.publicationTime),
      ai: props.size ? props.has('HH_NEURO_RESPONSE_ANALYZER') : undefined,
      test: v.userTestPresent,
      letter: v['@responseLetterRequired'],
      itAccredited: v.company ? v.company.accreditedITEmployer : undefined,
      comp: parseComp(v.compensation),
    };
  }

  // vacancyView.vacancyFull = { vacancy: {...}, extraVacancyFields: {...} }
  function fromVacancyFull(full, fallbackId) {
    const v = full.vacancy || {};
    const extra = full.extraVacancyFields || {};
    const props = propertyTypes(v.vacancyProperties);
    return {
      id: v.vacancyId ?? fallbackId,
      data: {
        total: extra.totalResponsesCount ?? extra.vacancyResponsesCount,
        published: ts(v.publicationTimeIso),
        ai: props.size ? props.has('HH_NEURO_RESPONSE_ANALYZER') : undefined,
        test: v.userTestPresent ?? (v.test ? true : undefined),
        letter: v.responseLetterRequired,
        itAccredited: v.company ? v.company.accreditedITEmployer : undefined,
        comp: v.compensation ? parseComp(v.compensation) : undefined,
      },
    };
  }

  function harvest(obj, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 12) return;
    if (Array.isArray(obj)) { for (const x of obj) harvest(x, depth + 1); return; }

    if (obj.vacancyId != null && 'totalResponsesCount' in obj) {
      put(obj.vacancyId, fromSerpItem(obj), true);
    } else if (obj.vacancyId != null && (obj.creationTime || obj.creationTimeIso)) {
      // любая другая вакансия в данных страницы (главная, рекомендации, похожие и т.п.)
      put(obj.vacancyId, {
        created: ts(obj.creationTime || obj.creationTimeIso),
        published: ts(obj.publicationTime || obj.publicationTimeIso),
      }, true);
    }
    // страница вакансии: { applicantVacancyResponseStatuses: { [id]: { shortVacancy: { creationTimeIso } } } }
    if (obj.applicantVacancyResponseStatuses && typeof obj.applicantVacancyResponseStatuses === 'object') {
      for (const [id, st] of Object.entries(obj.applicantVacancyResponseStatuses)) {
        const sv = st && st.shortVacancy;
        if (sv && sv.creationTimeIso) {
          put(sv.vacancyId ?? id, { created: ts(sv.creationTimeIso), published: ts(sv.publicationTimeIso) }, true);
        }
      }
    }
    if (obj.extraVacancyFields && typeof obj.extraVacancyFields === 'object' && obj.vacancy) {
      const urlId = location.pathname.match(/^\/vacancy\/(\d+)/);
      const r = fromVacancyFull(obj, urlId && urlId[1]);
      if (r.id != null) put(r.id, r.data, false);
    }
    if (obj.vacancyOnlineUsersCounters && typeof obj.vacancyOnlineUsersCounters === 'object') {
      for (const [id, c] of Object.entries(obj.vacancyOnlineUsersCounters)) {
        if (c && c.includingCurrent != null) put(id, { online: c.includingCurrent }, false);
      }
    }
    for (const k in obj) {
      const v = obj[k];
      if (v && typeof v === 'object') harvest(v, depth + 1);
    }
  }

  function put(id, data, persist) {
    id = String(id);
    const next = { ...(cache[id] || {}), ...(stats.get(id) || {}) };
    for (const [k, v] of Object.entries(data)) if (v !== undefined && v !== null) next[k] = v;
    delete next.ts;
    stats.set(id, next);
    if (persist) {
      const { online, managerOnline, ...keep } = next; // «онлайн» быстро устаревает — не кэшируем
      cache[id] = { ...keep, ts: Date.now() };
      saveCache();
    }
    scheduleRender();
  }

  function harvestText(text) {
    if (!text || text.length < 2) return;
    const c = text.trimStart()[0];
    if (c !== '{' && c !== '[') return;
    try { harvest(JSON.parse(text)); } catch (_) { /* не JSON */ }
  }

  function readInitialState(doc = document) {
    const t = doc.querySelector('#HH-Lux-InitialState');
    if (!t) return false;
    harvestText(t.innerHTML || t.textContent);
    return true;
  }

  // ---------- перехват SPA-запросов (фильтры, пагинация без перезагрузки) ----------
  const origFetch = window.fetch;
  window.fetch = function (...args) {
    const p = origFetch.apply(this, args);
    p.then((res) => {
      const ct = res.headers.get('content-type') || '';
      if (ct.includes('json')) res.clone().text().then(harvestText).catch(() => {});
    }).catch(() => {});
    return p;
  };
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (...args) {
    this.addEventListener('load', () => {
      try {
        if (this.responseType === '' || this.responseType === 'text') harvestText(this.responseText);
        else if (this.responseType === 'json') harvest(this.response);
      } catch (_) {}
    });
    return origOpen.apply(this, args);
  };

  // ---------- запасной вариант: загрузить страницу вакансии ----------
  const FALLBACK_LIMIT = 80; // не больше стольких догрузок страниц вакансий за один заход
  function requestFallback(id) {
    if (fetched.has(id) || pending.has(id)) return;
    if (fetched.size + pending.size >= FALLBACK_LIMIT) return;
    pending.add(id);
    queue.push(id);
    pump();
  }
  function pump() {
    while (active < 3 && queue.length) {
      const id = queue.shift();
      active++;
      origFetch.call(window, `/vacancy/${id}`, { credentials: 'include' })
        .then((r) => r.text())
        .then((html) => {
          // содержимое <template> в сыром HTML экранировано — разбираем через DOMParser
          readInitialState(new DOMParser().parseFromString(html, 'text/html'));
        })
        .catch(() => {})
        .finally(() => {
          fetched.add(id);
          pending.delete(id);
          active--;
          scheduleRender();
          pump();
        });
    }
  }

  // ---------- форматирование ----------
  function plural(n, one, few, many) {
    const a = Math.abs(n) % 100, b = a % 10;
    if (a > 10 && a < 20) return many;
    if (b > 1 && b < 5) return few;
    if (b === 1) return one;
    return many;
  }

  const MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
  function fmtDate(ms) {
    const d = new Date(ms);
    const s = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
    return d.getFullYear() === new Date().getFullYear() ? s : `${s} ${d.getFullYear()}`;
  }

  // НДФЛ для резидентов РФ: 13% до 2,4 млн/год (200 тыс./мес), 15% сверху.
  // Более высокие ступени (18%+ с 5 млн/год) игнорируем — это оценка.
  function netMonthly(gross) {
    const LIMIT = 200000;
    return gross <= LIMIT ? gross * 0.87 : LIMIT * 0.87 + (gross - LIMIT) * 0.85;
  }
  function fmtMoney(n) {
    if (n >= 1000) return Math.round(n / 1000).toLocaleString('ru-RU') + ' тыс.';
    return Math.round(n).toLocaleString('ru-RU');
  }
  const CUR = { RUR: '₽', USD: '$', EUR: '€', KZT: '₸', BYR: 'Br', UZS: 'сум' };

  function netText(c) {
    if (!c || !c.gross) return null;
    const conv = c.currency === 'RUR' && c.mode === 'MONTH' ? netMonthly : (x) => x * 0.87;
    const cur = CUR[c.currency] || c.currency;
    const f = c.from != null ? fmtMoney(conv(c.from)) : null;
    const t = c.to != null ? fmtMoney(conv(c.to)) : null;
    const range = f && t ? (f === t ? f : `${f.replace(' тыс.', '')}–${t}`) : f ? `от ${f}` : `до ${t}`;
    return `${range} ${cur}`;
  }

  // ---------- отрисовка ----------
  const STYLE = `
    .hhrc-badge{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0 4px;font:500 13px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif}
    .hhrc-chip{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:10px;background:#eef2f6;color:#333;white-space:nowrap;cursor:help}
    .hhrc-chip.low{background:#e3f6e8;color:#1a7f37}
    .hhrc-chip.mid{background:#fff4d6;color:#8a6100}
    .hhrc-chip.high{background:#fde8e8;color:#b42318}
    .hhrc-chip.good{background:#e3f6e8;color:#1a7f37}
    .hhrc-chip.warn{background:#fff4d6;color:#8a6100}
    .hhrc-chip.info{background:#e8f0fe;color:#1a56b8}
    .hhrc-chip.muted{background:#f2f3f5;color:#6a6f76}
    .hhrc-page{margin:8px 0 12px;font-size:14px}
    .hhrc-inline{display:inline-flex;margin:4px 0 0 6px;font:500 12px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;vertical-align:middle}
  `;

  function level(n) { return n < 30 ? 'low' : n < 150 ? 'mid' : 'high'; }

  function chip(wrap, cls, text, title) {
    const c = document.createElement('span');
    c.className = 'hhrc-chip ' + cls;
    c.textContent = text;
    if (title) c.title = title;
    wrap.appendChild(c);
  }

  // «📅 открыта 20 окт (16)» — дата создания и сколько дней прошло.
  // Если вакансию перевыкладывали (опубликована заметно позже создания) — 🔁 и жёлтый цвет.
  function dateChip(s) {
    const start = s.created || s.published;
    if (!start) return null;
    const days = Math.max(0, Math.floor((Date.now() - start) / 86400e3));
    const reposted = s.created && s.published && s.published - s.created > 2 * 86400e3;
    const c = document.createElement('span');
    c.className = 'hhrc-chip hhrc-date ' + (reposted ? 'warn' : 'muted');
    c.textContent = `${reposted ? '🔁' : '📅'} открыта ${fmtDate(start)} (${days})`;
    c.title = (s.created ? `Создана ${fmtDate(s.created)}` : `Опубликована ${fmtDate(start)}`) +
      ` — ${days} ${plural(days, 'день', 'дня', 'дней')} назад.` +
      (reposted ? ` Перевыложена ${fmtDate(s.published)}: hh показывает дату перевыкладки, а висит она дольше.` : '');
    return c;
  }

  function buildBadge(s, onPage) {
    const wrap = document.createElement('div');
    wrap.className = 'hhrc-badge' + (onPage ? ' hhrc-page' : '');

    if (s.total != null) {
      chip(wrap, level(s.total), `📨 ${s.total} ${plural(s.total, 'отклик', 'отклика', 'откликов')}`,
        'Всего откликов на вакансию');
    }
    const d = dateChip(s);
    if (d) wrap.appendChild(d);
    if (s.managerOnline === true) {
      chip(wrap, 'good', '🟢 рекрутер онлайн', 'Менеджер вакансии сейчас на сайте');
    }
    if (s.ai === true) {
      chip(wrap, 'info', '🤖 ИИ-разбор',
        'Отклики первично анализирует нейросеть hh. Важны ключевые слова из вакансии в резюме.');
    }
    if (s.test === true) chip(wrap, 'warn', '📝 тест', 'Перед откликом нужно пройти тест работодателя');
    if (s.letter === true) chip(wrap, 'warn', '✉️ письмо обязательно', 'Без сопроводительного письма откликнуться нельзя');
    if (s.itAccredited === true) chip(wrap, 'good', '🏛 IT-аккредитация', 'Компания аккредитована Минцифры как IT');
    const net = netText(s.comp);
    if (net) {
      chip(wrap, 'muted', `💰 на руки ≈ ${net}`,
        'Зарплата указана до вычета НДФЛ. Пересчёт: 13% до 200 тыс./мес, 15% с суммы выше (оценка для резидента РФ).');
    }
    if (onPage && s.online != null && s.online > 0) {
      chip(wrap, 'muted', `👀 смотрят сейчас: ${s.online}`, 'Сколько человек сейчас открыли эту вакансию');
    }
    return wrap.childNodes.length ? wrap : null;
  }

  function sig(s) { return JSON.stringify(s); }

  function place(container, existingSel, s, onPage, insert) {
    const existing = container.querySelector(existingSel);
    const sg = sig(s);
    if (existing && existing.dataset.sig === sg) return;
    const badge = buildBadge(s, onPage);
    if (!badge) return;
    badge.dataset.sig = sg;
    if (existing) existing.replaceWith(badge);
    else insert(badge);
  }

  function renderCards() {
    document.querySelectorAll('[data-qa="vacancy-serp__vacancy"]').forEach((card) => {
      const link = card.querySelector('[data-qa="serp-item__title"]');
      const href = link && link.getAttribute('href');
      const m = href && href.match(/\/vacancy\/(\d+)/);
      if (!m) return;
      const id = m[1];
      const s = stats.get(id);
      if (!s || s.total == null) { requestFallback(id); if (!s) return; }
      // заголовок внутри flex-строки — ставим бейдж отдельной строкой под блоком заголовка
      const titleBlock = link.closest('h2, h3') || link.parentElement || link;
      place(card, '.hhrc-badge', s, false, (b) => titleBlock.insertAdjacentElement('afterend', b));
    });
  }

  function renderVacancyPage() {
    const m = location.pathname.match(/^\/vacancy\/(\d+)/);
    if (!m) return;
    const title = document.querySelector('[data-qa="vacancy-title"]');
    if (!title) return;
    const s = stats.get(m[1]);
    if (!s) return;
    place(document, '.hhrc-page', s, true, (b) => title.insertAdjacentElement('afterend', b));
  }

  // Все остальные ссылки на вакансии (главная, рекомендации, похожие, отклики, избранное…):
  // дописываем в конец ссылки маленькую плашку с датой.
  const VAC_PATH = /^\/vacancy\/(\d+)\/?$/;
  function renderOtherLinks() {
    const pageId = (location.pathname.match(VAC_PATH) || [])[1];
    document.querySelectorAll('a[href*="/vacancy/"]').forEach((a) => {
      if (a.closest('[data-qa="vacancy-serp__vacancy"], .hhrc-badge')) return;
      let path;
      try { path = new URL(a.getAttribute('href'), location.href).pathname; } catch (_) { return; }
      const m = path.match(VAC_PATH);
      if (!m || m[1] === pageId) return;
      if (!a.textContent.trim()) return; // иконки и пустые ссылки
      const id = m[1];
      if (!stats.has(id) && cache[id]) stats.set(id, { ...cache[id] });
      const s = stats.get(id);
      if (!s || !(s.created || s.published)) { requestFallback(id); return; }
      const existing = a.querySelector(':scope > .hhrc-date');
      const sg = `${s.created}|${s.published}`;
      if (existing && existing.dataset.sig === sg) return;
      const c = dateChip(s);
      c.classList.add('hhrc-inline');
      c.dataset.sig = sg;
      if (existing) existing.replaceWith(c); else a.appendChild(c);
    });
  }

  function scheduleRender() {
    if (renderTimer || !document.body) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      try { renderCards(); renderVacancyPage(); renderOtherLinks(); } catch (e) { console.warn('[hh-responses]', e); }
    }, 60);
  }

  function init() {
    const st = document.createElement('style');
    st.textContent = STYLE;
    document.head.appendChild(st);
    // на странице вакансии сначала подставляем то, что запомнили из выдачи
    const m = location.pathname.match(/^\/vacancy\/(\d+)/);
    if (m && cache[m[1]]) put(m[1], cache[m[1]], false);
    readInitialState();
    scheduleRender();
    new MutationObserver(scheduleRender).observe(document.body, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();

