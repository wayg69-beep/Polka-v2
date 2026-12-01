/* ═══════════════════════════════════════════════════════════════
   OfflineCache — кэш манги в памяти устройства (IndexedDB).
   Два независимых кэша на мангу: ru (SlashLib) и en (Comizy).

   Как это работает:
   • при скачивании главы/списки/HTML Comizy записываются «как есть»
     (через хук в nativeFetch), картинки — отдельным хранилищем;
   • читалка и карточка ходят теми же функциями, что и всегда, а
     nativeFetch / _fetchImageBlob / _probeImageInfo сами подставляют
     данные из кэша, поэтому поведение читалки не меняется;
   • причины любых сбоев пишутся в console (Eruda): префикс [Cache].
   ═══════════════════════════════════════════════════════════════ */
(function () {
  const LOG = '[Cache]';
  const DB_NAME = 'polka_offline';
  const CDN_RE = /^https?:\/\/img3\.(?:cdnlibs\.org|cdnlibs\.link|hentaicdn\.org)\//i;

  /* ───────── хранилища ───────── */
  function idbStore() {
    let dbp = null;
    function open() {
      if (dbp) return dbp;
      dbp = new Promise((res, rej) => {
        const rq = indexedDB.open(DB_NAME, 1);
        rq.onupgradeneeded = () => {
          const db = rq.result;
          db.createObjectStore('kv', { keyPath: 'k' }).createIndex('owner', 'owner');
          db.createObjectStore('img', { keyPath: 'k' }).createIndex('owner', 'owner');
          db.createObjectStore('meta', { keyPath: 'id' });
        };
        rq.onsuccess = () => res(rq.result);
        rq.onerror = () => rej(rq.error || new Error('IndexedDB недоступна'));
      });
      return dbp;
    }
    const wrap = (rq) => new Promise((res, rej) => { rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error); });
    async function tx(store, mode, fn) {
      const db = await open();
      const t = db.transaction(store, mode);
      const out = fn(t.objectStore(store));
      await new Promise((res, rej) => { t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error('abort')); });
      return out && out.result !== undefined ? out.result : undefined;
    }
    return {
      async get(s, k) { const db = await open(); return wrap(db.transaction(s).objectStore(s).get(k)); },
      async put(s, v) { await tx(s, 'readwrite', (o) => o.put(v)); },
      async del(s, k) { await tx(s, 'readwrite', (o) => o.delete(k)); },
      async keys(s) { const db = await open(); return wrap(db.transaction(s).objectStore(s).getAllKeys()); },
      async all(s) { const db = await open(); return wrap(db.transaction(s).objectStore(s).getAll()); },
      async clear(s) { await tx(s, 'readwrite', (o) => o.clear()); },
      async delByOwner(s, owner) {
        const db = await open();
        await new Promise((res, rej) => {
          const t = db.transaction(s, 'readwrite');
          const rq = t.objectStore(s).index('owner').openKeyCursor(IDBKeyRange.only(owner));
          rq.onsuccess = () => {
            const c = rq.result;
            if (c) { t.objectStore(s).delete(c.primaryKey); c.continue(); }
          };
          t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
        });
      },
    };
  }

  function memStore() {
    const d = { kv: new Map(), img: new Map(), meta: new Map() };
    const keyOf = (s) => (s === 'meta' ? 'id' : 'k');
    return {
      async get(s, k) { return d[s].get(k); },
      async put(s, v) { d[s].set(v[keyOf(s)], v); },
      async del(s, k) { d[s].delete(k); },
      async clear(s) { d[s].clear(); },
      async keys(s) { return [...d[s].keys()]; },
      async all(s) { return [...d[s].values()]; },
      async delByOwner(s, owner) { for (const [k, v] of [...d[s]]) if (v.owner === owner) d[s].delete(k); },
    };
  }

  /* ───────── состояние ───────── */
  const OC = {
    _store: null,
    _urls: new Set(),        // какие URL лежат в kv (для быстрой проверки)
    _meta: new Map(),        // id -> meta
    _jobs: new Map(),        // id -> {cancel, progress...}
    _recorders: [],
    _listeners: new Set(),
    ready: null,

    _init(store) {
      this._store = store || idbStore();
      this.ready = (async () => {
        try {
          (await this._store.keys('kv')).forEach((k) => this._urls.add(k));
          (await this._store.all('meta')).forEach((m) => this._meta.set(m.id, m));
        } catch (e) {
          console.error(LOG, 'не удалось открыть хранилище:', e && e.message);
        }
      })();
    },

    onChange(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); },
    _emit() { this._listeners.forEach((f) => { try { f(); } catch (e) {} }); },

    /* ───────── идентификаторы ───────── */
    ids(it) {
      const out = { ru: null, en: null };
      const l1 = it && it.link && String(it.link).match(/shlib\.life\/(?:[a-z]{2}\/)?manga\/([^\/?#]+)/i);
      if (l1) out.ru = { id: 'slashlib:' + l1[1], slug: l1[1] };
      const l2 = it && it.link_comizy && String(it.link_comizy).match(/comizy\.io\/([^\/?#]+)/i);
      if (l2) out.en = { id: 'comizy:' + l2[1], slug: l2[1] };
      return out;
    },

    /* Состояние одного языка: none | partial | done | loading */
    state(it, lang) {
      const t = this.ids(it)[lang];
      if (!t) return { state: 'none', unavailable: true };
      const job = this._jobs.get(t.id);
      const m = this._meta.get(t.id);
      if (job && job.running) return { state: 'loading', job, bytes: (m && m.bytes) || job.bytes || 0 };
      if (!m) return { state: 'none' };
      return { state: m.done ? 'done' : 'partial', bytes: m.bytes || 0, pages: m.pages || 0, chapters: m.chapters || 0 };
    },
    isCached(it) {
      return this.state(it, 'ru').state === 'done' || this.state(it, 'en').state === 'done';
    },

    /* ───────── ключи картинок ───────── */
    imgKey(urlOrPath) {
      const s = String(urlOrPath || '').trim();
      if (!s) return '';
      if (CDN_RE.test(s)) return s.replace(CDN_RE, '');
      return s.replace(/^\/+/, '');
    },
    async getImage(urlOrPath) {
      try {
        await this.ready;
        const rec = await this._store.get('img', this.imgKey(urlOrPath));
        return rec ? rec.blob : null;
      } catch (e) {
        console.warn(LOG, 'чтение картинки:', e && e.message);
        return null;
      }
    },

    /* ───────── nativeFetch: запись / подмена ───────── */
    hasUrl(url) { return this._urls.has(url); },

    async replay(url) {
      await this.ready;
      const rec = await this._store.get('kv', url);
      if (!rec) return null;
      const text = rec.text;
      return {
        ok: true,
        status: 200,
        fromCache: true,
        text: async () => text,
        json: async () => {
          if (!String(text).trim()) throw new Error('Пустой кэшированный ответ');
          return JSON.parse(text);
        },
      };
    },

    // вызывается из nativeFetch после успешного ответа
    onResponse(url, status, data) {
      if (!this._recorders.length || status < 200 || status >= 300) return;
      const rec = this._recorders.find((r) => r.match(url));
      if (!rec) return;
      let text = typeof data === 'string' ? data : JSON.stringify(data);
      if (!text) return;
      if (/^https?:\/\/(?:www\.)?comizy\.io\//i.test(url)) {
        const m = text.match(/<script[^>]*id=["']__NEXT_DATA__["'][^>]*>[\s\S]*?<\/script>/i);
        if (!m) return; // страница без данных — не сохраняем
        text = '<!DOCTYPE html><html><body>' + m[0] + '</body></html>';
      }
      rec.pending.push(
        this._store.put('kv', { k: url, owner: rec.owner, text }).then(() => { this._urls.add(url); })
          .catch((e) => { rec.errors.push(e); console.error(LOG, 'не удалось сохранить ответ', url, e && e.message); })
      );
    },

    /* ───────── удаление ───────── */
    async remove(it, lang) {
      const t = this.ids(it)[lang];
      if (!t) return;
      const job = this._jobs.get(t.id);
      if (job && job.running) { job.cancelled = true; await job.done; }
      try {
        await this.ready;
        const keys = (await this._store.all('kv')).filter((r) => r.owner === t.id).map((r) => r.k);
        await this._store.delByOwner('kv', t.id);
        keys.forEach((k) => this._urls.delete(k));
        await this._store.delByOwner('img', t.id);
        await this._store.del('meta', t.id);
        this._meta.delete(t.id);
        this._jobs.delete(t.id);
        console.log(LOG, 'кэш удалён:', t.id);
      } catch (e) {
        console.error(LOG, 'ошибка удаления кэша', t.id, e && e.message);
        if (typeof toast === 'function') toast('Не удалось удалить кэш: ' + (e && e.message), 'error');
      }
      this._emit();
    },

    /* ───────── общий кэш ───────── */
    totals() {
      let bytes = 0, mangas = 0, pages = 0;
      this._meta.forEach((m) => { bytes += m.bytes || 0; pages += m.pages || 0; mangas++; });
      return { bytes, mangas, pages };
    },
    async clearAll() {
      await this.ready;
      for (const j of this._jobs.values()) { if (j.running) { j.cancelled = true; await j.done; } }
      try {
        for (const s of ['kv', 'img', 'meta']) await this._store.clear(s);
        this._urls.clear(); this._meta.clear(); this._jobs.clear();
        console.log(LOG, 'весь кэш очищен');
      } catch (e) {
        console.error(LOG, 'ошибка очистки кэша:', e && e.message);
        if (typeof toast === 'function') toast('Не удалось очистить кэш: ' + (e && e.message), 'error');
      }
      this._emit();
    },
    initSettingsUI() {
      const info = document.getElementById('cacheTotalInfo');
      const btn = document.getElementById('cacheClearAll');
      if (!info || !btn) return;
      const mb = (b) => (b >= 1073741824 ? (b / 1073741824).toFixed(2) + ' ГБ' : (b / 1048576).toFixed(1) + ' МБ');
      const paint = () => {
        const t = this.totals();
        info.textContent = t.mangas ? `Манг в кэше: ${t.mangas} · страниц: ${t.pages} · ${mb(t.bytes)}` : 'Кэш пуст';
        btn.disabled = !t.mangas;
      };
      btn.onclick = async () => {
        const t = this.totals();
        if (!t.mangas) return;
        if (!confirm(`Удалить весь кэш манг (${mb(t.bytes)})? Читать без интернета будет нельзя, пока не скачаешь заново.`)) return;
        btn.disabled = true;
        await this.clearAll();
        paint();
        if (typeof toast === 'function') toast('Кэш очищен', 'success');
      };
      this.ready.then(paint);
      this.onChange(paint);
      const m = document.getElementById('catSettingsModal');
      if (m) new MutationObserver(paint).observe(m, { attributes: true, attributeFilter: ['class'] });
      paint();
    },

    cancel(it, lang) {
      const t = this.ids(it)[lang];
      const job = t && this._jobs.get(t.id);
      if (job && job.running) job.cancelled = true;
    },

    /* ───────── скачивание ───────── */
    download(it, lang) {
      const t = this.ids(it)[lang];
      if (!t) return null;
      const old = this._jobs.get(t.id);
      if (old && old.running) return old;
      const job = { running: true, cancelled: false, phase: 'Подготовка…', chap: 0, chaps: 0, pages: 0, bytes: 0, error: null };
      this._jobs.set(t.id, job);
      job.done = this._run(it, lang, t, job).catch((e) => {
        job.error = (e && e.message) || String(e);
        console.error(LOG, `загрузка ${t.id} прервана:`, job.error);
      }).then(() => { job.running = false; this._emit(); });
      this._emit();
      return job;
    },

    async _run(it, lang, t, job) {
      await this.ready;
      if (!navigator.onLine) throw new Error('Нет интернета');
      const prev = this._meta.get(t.id) || {};
      const rec = {
        owner: t.id, pending: [], errors: [],
        match: lang === 'ru'
          ? (u) => u.indexOf('/api/manga/' + t.slug + '/') >= 0
          : (u) => {
              if (u.indexOf('https://comizy.io/' + t.slug) === 0) return true;
              if (u.indexOf('https://api.comizy.io/titles/') === 0) return true;
              // список глав SlashLib, по которому Comizy нумерует главы
              const m = it.link && String(it.link).match(/\/manga\/([^\/?#]+)/);
              return !!(m && u.indexOf('/api/manga/' + m[1] + '/chapters') >= 0);
            },
      };
      this._recorders.push(rec);
      const flush = async () => { const p = rec.pending.splice(0); await Promise.all(p); };
      const meta = { id: t.id, lang, slug: t.slug, cardId: it.id, done: false, chapters: 0, pages: prev.pages || 0, bytes: prev.bytes || 0, ts: Date.now() };
      try {
        const chapters = lang === 'ru' ? await this._listRu(t, job) : await this._listEn(it, t, job);
        job.chaps = chapters.length;
        let fails = 0, lost = 0;
        for (let i = 0; i < chapters.length; i++) {
          if (job.cancelled) break;
          const ch = chapters[i];
          job.chap = i;
          job.phase = `Глава ${i + 1}/${chapters.length}`;
          const pages = await (lang === 'ru' ? this._pagesRu(t, ch) : this._pagesEn(t, ch));
          await flush();
          const res = await this._images(t, lang, pages, job, meta);
          fails += res.fails; lost += res.lost;
          if (res.abort) throw new Error(res.abort);
          meta.chapters = i + 1;
          await this._saveMeta(meta);
          this._emit();
        }
        job.chap = chapters.length;
        await flush();
        if (rec.errors.length) throw new Error('Ошибка записи в хранилище: ' + (rec.errors[0].message || rec.errors[0]));
        if (job.cancelled) { console.log(LOG, 'загрузка отменена, частичный кэш сохранён'); }
        else if (lost) {
          job.error = `Не скачано страниц: ${lost}`;
          console.error(LOG, job.error, '(причины выше)');
        } else {
          meta.done = true;
          console.log(LOG, `готово ${t.id}: глав ${chapters.length}, страниц ${meta.pages}, ${(meta.bytes / 1048576).toFixed(1)} МБ`);
        }
        await this._saveMeta(meta);
      } catch (e) {
        await flush().catch(() => {});
        await this._saveMeta(meta).catch(() => {});
        throw e;
      } finally {
        this._recorders = this._recorders.filter((r) => r !== rec);
      }
    },

    async _saveMeta(meta) {
      meta.ts = Date.now();
      await this._store.put('meta', Object.assign({}, meta));
      this._meta.set(meta.id, Object.assign({}, meta));
    },

    /* ── SlashLib ── */
    _slHeaders() {
      return {
        Authorization: 'Bearer ' + localStorage.getItem('slashlib_token'),
        'Site-Id': '2', Origin: 'https://v2.shlib.life', Referer: 'https://v2.shlib.life/',
      };
    },
    async _listRu(t, job) {
      if (!localStorage.getItem('slashlib_token')) throw new Error('Нужно войти в SlashLib (нет токена)');
      job.phase = 'Список глав…';
      const r = await nativeFetch(`https://api.cdnlibs.org/api/manga/${t.slug}/chapters`, this._slHeaders());
      if (!r.ok) throw new Error('SlashLib: список глав, HTTP ' + r.status + (r.status === 401 || r.status === 403 ? ' (токен истёк)' : ''));
      const j = await r.json();
      const list = j.data || [];
      if (!list.length) throw new Error('SlashLib: глав не найдено');
      return list;
    },
    async _pagesRu(t, ch) {
      const url = `https://api.cdnlibs.org/api/manga/${t.slug}/chapter?volume=${ch.volume}&number=${ch.number}`;
      let lastErr;
      for (let a = 0; a < 3; a++) {
        try {
          const r = await nativeFetch(url, this._slHeaders());
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const j = await r.json();
          const pages = (j.data && j.data.pages) || [];
          if (!pages.length) throw new Error('нет страниц');
          const short = t.slug.split('--').pop();
          return pages.map((p) => {
            const raw = String(p.url || '').trim();
            let path;
            if (raw) path = /^https?:\/\//i.test(raw) ? raw : raw.replace(/^\/+/, '');
            else path = `manga/${short}/chapters/${p.chapterId || ch.id}/${String(p.image || '').replace(/^\/+/, '')}`;
            return { key: this.imgKey(path), urls: /^https?:\/\//i.test(path) ? [path] : ['https://img3.hentaicdn.org', 'https://img3.cdnlibs.link', 'https://img3.cdnlibs.org'].map((b) => b + '/' + path), mode: 'ru' };
          });
        } catch (e) {
          lastErr = e;
          await new Promise((r) => setTimeout(r, 600 * (a + 1)));
        }
      }
      console.error(LOG, `глава т${ch.volume} №${ch.number}: не удалось получить страницы:`, lastErr && lastErr.message);
      return [];
    },

    /* ── Comizy ── */
    async _listEn(it, t, job) {
      job.phase = 'Список глав…';
      const det = await ComizyParser.getMangaDetails(t.slug);
      if (!det || !det.hid) throw new Error('Comizy недоступен: нет данных о манге');
      const chapters = await ComizyParser.getChaptersFor(det.hid, t.slug, it.link);
      if (!chapters || !chapters.length) throw new Error('Comizy: глав не найдено');
      return chapters.slice().sort((a, b) => a.number - b.number);
    },
    async _pagesEn(t, ch) {
      let lastErr;
      for (let a = 0; a < 3; a++) {
        const raw = await ComizyParser.getChapterPages(t.slug, ch.slug);
        if (raw && raw.length) {
          return raw
            .filter((p) => !(p.width && p.height && p.width / p.height > 1.2)) // как в читалке
            .map((p) => ({ key: this.imgKey(p.url), urls: [p.url], mode: 'en' }));
        }
        lastErr = 'пустой ответ';
        await new Promise((r) => setTimeout(r, 600 * (a + 1)));
      }
      console.error(LOG, `глава ${ch.number}: нет страниц (${lastErr})`);
      return [];
    },

    /* ── картинки ── */
    _imgHeaders(mode) {
      return mode === 'en'
        ? { Referer: 'https://comizy.io/', Origin: 'https://comizy.io', 'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36', Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8' }
        : { Authorization: 'Bearer ' + localStorage.getItem('slashlib_token'), Origin: 'https://v2.shlib.life', Referer: 'https://v2.shlib.life/', 'Site-Id': '2', Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8' };
    },
    async _fetchImg(pg) {
      const CHttp = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.CapacitorHttp;
      if (!CHttp) throw new Error('CapacitorHttp недоступен');
      let reason = '';
      for (let round = 0; round < 3; round++) {
        let permanent = true;
        for (const u of pg.urls) {
          try {
            const r = await Promise.race([
              CHttp.get({ url: u, headers: this._imgHeaders(pg.mode), responseType: 'arraybuffer', connectTimeout: 12000, readTimeout: 30000 }),
              new Promise((_, rej) => setTimeout(() => rej(new Error('таймаут')), 35000)),
            ]);
            if (r.status === 200 && r.data) {
              let b64 = r.data;
              if (typeof b64 === 'string' && b64.startsWith('data:image')) b64 = b64.split(',')[1];
              const bin = atob(b64);
              const bytes = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
              return new Blob([bytes], { type: pg.mode === 'en' ? 'image/webp' : 'image/png' });
            }
            reason = `HTTP ${r.status} ${u}`;
            if (![404, 401, 410].includes(r.status)) permanent = false;
          } catch (e) {
            reason = `${(e && e.message) || e} ${u}`;
            permanent = false;
          }
        }
        if (permanent) break;
        await new Promise((r) => setTimeout(r, 700 * (round + 1)));
      }
      throw new Error(reason || 'неизвестная ошибка');
    },
    async _images(t, lang, pages, job, meta) {
      const out = { fails: 0, lost: 0, abort: null };
      let idx = 0, consecutive = 0;
      const worker = async () => {
        while (idx < pages.length && !job.cancelled && !out.abort) {
          const pg = pages[idx++];
          if (!pg.key) continue;
          try {
            const have = await this._store.get('img', pg.key);
            if (have) continue;
            const blob = await this._fetchImg(pg);
            await this._store.put('img', { k: pg.key, owner: t.id, blob, size: blob.size });
            meta.pages++; meta.bytes += blob.size; job.pages = meta.pages; job.bytes = meta.bytes;
            consecutive = 0;
            this._emit();
          } catch (e) {
            out.fails++; out.lost++; consecutive++;
            console.error(LOG, `страница не скачана (${t.id}): ${(e && e.message) || e}`);
            if (/quota/i.test(String(e && (e.name + e.message)))) out.abort = 'Не хватает места на устройстве';
            else if (!navigator.onLine) out.abort = 'Пропал интернет';
            else if (consecutive >= 5) out.abort = 'Слишком много ошибок подряд, остановлено (см. сообщения выше)';
          }
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      return out;
    },

    /* ───────── интерфейс ───────── */
    openModal(it) {
      const old = document.getElementById('cacheModal');
      if (old) old.remove();
      const ov = document.createElement('div');
      ov.id = 'cacheModal';
      ov.className = 'cache-modal';
      ov.innerHTML = `<div class="cache-panel" role="dialog">
        <div class="cache-title">Кэш для чтения без интернета</div>
        <div class="cache-rows"></div>
        <div class="cache-hint">Версии кэшируются отдельно — вторую можно добавить позже.</div>
        <button class="btn ghost cache-close">Закрыть</button></div>`;
      document.body.appendChild(ov);
      const rows = ov.querySelector('.cache-rows');
      const ICON_DL = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><polyline points="7 11 12 16 17 11"/><path d="M5 20h14"/></svg>';
      const ICON_X = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>';
      const ICON_STOP = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';
      const mb = (b) => (b / 1048576).toFixed(b > 1e8 ? 0 : 1) + ' МБ';
      const LABEL = { ru: 'Русский · SlashLib', en: 'English · Comizy' };

      const render = () => {
        rows.innerHTML = '';
        ['ru', 'en'].forEach((lang) => {
          const s = this.state(it, lang);
          const row = document.createElement('div');
          row.className = 'cache-row';
          let sub = '', action = '', extra = '';
          if (s.unavailable) {
            sub = 'нет ссылки на источник';
            row.classList.add('disabled');
          } else if (s.state === 'loading') {
            const j = s.job;
            const pct = j.chaps ? Math.round((j.chap / j.chaps) * 100) : 0;
            sub = `${j.phase}${j.bytes ? ' · ' + mb(j.bytes) : ''}`;
            extra = `<div class="cache-bar"><i style="width:${pct}%"></i></div>`;
            action = `<button class="cache-act" data-a="stop" title="Остановить">${ICON_STOP}</button>`;
          } else if (s.state === 'done') {
            sub = `в кэше · ${mb(s.bytes)}`;
            action = `<button class="cache-act x" data-a="del" title="Удалить из кэша">${ICON_X}</button>`;
          } else if (s.state === 'partial') {
            sub = `частично · ${mb(s.bytes)}`;
            action = `<button class="cache-act" data-a="dl" title="Докачать">${ICON_DL}</button><button class="cache-act x" data-a="del" title="Удалить из кэша">${ICON_X}</button>`;
          } else {
            sub = 'не в кэше';
            action = `<button class="cache-act" data-a="dl" title="Скачать в кэш">${ICON_DL}</button>`;
          }
          const err = !s.unavailable && s.state !== 'loading' && this._jobs.get(this.ids(it)[lang].id);
          if (err && err.error) extra += `<div class="cache-err">${String(err.error).replace(/</g, '&lt;')}</div>`;
          row.innerHTML = `<div class="cache-main"><div class="cache-lang">${LABEL[lang]}</div><div class="cache-sub">${sub}</div>${extra}</div><div class="cache-acts">${action}</div>`;
          row.querySelectorAll('.cache-act').forEach((b) => {
            b.onclick = (e) => {
              e.stopPropagation();
              const a = b.dataset.a;
              if (a === 'dl') this.download(it, lang);
              else if (a === 'stop') this.cancel(it, lang);
              else if (a === 'del') this.remove(it, lang);
              render();
            };
          });
          rows.appendChild(row);
        });
      };
      render();
      const off = this.onChange(() => { if (document.body.contains(ov)) render(); });
      const close = () => { off(); ov.remove(); };
      ov.querySelector('.cache-close').onclick = close;
      ov.onclick = (e) => { if (e.target === ov) close(); };
    },
  };

  OC._init();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => OC.initSettingsUI());
  else setTimeout(() => OC.initSettingsUI(), 0);
  OC._memStore = memStore;
  window.OfflineCache = OC;
})();
