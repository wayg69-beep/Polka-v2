'use strict';
/* ==========================================================
   updates.js — Проверка онгоингов/анонсов и уведомления

   • Потянуть вниз на вкладке «Всё» → проверка ВСЕХ онгоингов и анонсов:
     статус (завершён / онгоинг / анонс) и, у комиксов, число глав.
   • Изменения пишутся в карточку и в уведомления (колокольчик в сайдбаре).
   • Если изменений нет — updatedAt НЕ трогаем (карточки не прыгают вверх).
   ========================================================== */
(function () {
  const KEY = 'polka_notifs';
  const UNREAD_KEY = 'polka_notifs_unread';
  const STATUS_OK = ['completed', 'ongoing', 'announced'];
  const STATUS_LABEL = { completed: 'завершён', ongoing: 'онгоинг', announced: 'анонс' };

  const U = {
    running: false,
    notifs: [],

    /* ───────── хранилище ───────── */
    load() {
      try { const a = JSON.parse(localStorage.getItem(KEY) || '[]'); this.notifs = Array.isArray(a) ? a : []; }
      catch (e) { this.notifs = []; }
    },
    persist() {
      try { localStorage.setItem(KEY, JSON.stringify(this.notifs)); } catch (e) { console.warn('[Updates] не сохранить уведомления:', e.message); }
    },
    hasUnread() { try { return localStorage.getItem(UNREAD_KEY) === '1'; } catch (e) { return false; } },
    setUnread(v) { try { localStorage.setItem(UNREAD_KEY, v ? '1' : '0'); } catch (e) {} this.paintBell(); },
    paintBell() {
      ['btnNotifs', 'btnNotifsTop'].forEach((id) => {
        const b = document.getElementById(id);
        if (b) b.classList.toggle('has-dot', this.hasUnread());
      });
    },

    add(it, events) {
      this.notifs.unshift({
        nid: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        itemId: it.id, title: it.title || 'Без названия', cover: it.cover || '',
        events, ts: Date.now(),
      });
      this.persist();
      this.setUnread(true);
    },

    /* ───────── какие карточки проверять ───────── */
    targets() {
      return (typeof items !== 'undefined' ? items : []).filter((it) => {
        if (!it || it.deletedAt) return false;
        if (it.projectStatus !== 'ongoing' && it.projectStatus !== 'announced') return false;
        return !!this.sourceOf(it);
      });
    },
    sourceOf(it) {
      const link = it.link || it.sourceUrl || '';
      if (link.includes('shlib.life')) return 'slashlib';
      if (it.link_comizy && /comizy\.io\//i.test(it.link_comizy) && !link) return 'comizy';
      if (link.includes('dorama.land')) return 'dorama';
      if (it.link_comizy && /comizy\.io\//i.test(it.link_comizy) && !link.includes('shlib.life')) return 'comizy';
      return null;
    },

    /* ───────── проверка одной карточки (без записи) ───────── */
    // Возвращает { status, pages, comizy } — «как есть» сейчас на сайте; поля null, если узнать не удалось
    async probe(it) {
      const src = this.sourceOf(it);
      const out = { status: null, pages: null, comizy: null };
      const isComic = typeof groupOf === 'function' && groupOf(it.type) === 'comic';

      if (src === 'slashlib') {
        const token = localStorage.getItem('slashlib_token');
        if (!token) throw new Error('нет токена SlashLib');
        const slug = (String(it.link || it.sourceUrl).match(/\/manga\/([^/?#]+)/) || [])[1];
        if (!slug) throw new Error('нет slug в ссылке');
        // Тот же запрос, что делает кнопка «обновить» (она работает): обычный fetch + fields.
        // Если не вышло — запасной вариант через нативный HTTP с Origin/Referer SlashLib.
        const fields = ['eng_name', 'summary', 'releaseDate'];
        const apiUrl = `https://hapi.hentaicdn.org/api/manga/${slug}?` + fields.map((f, i) => `fields[${i}]=${f}`).join('&');
        const hdr = { Authorization: 'Bearer ' + token, Accept: 'application/json', 'Site-Id': '2' };
        let j = null, lastErr = '';
        try {
          const r = await fetch(apiUrl, { headers: hdr });
          if (r.ok) j = await r.json(); else lastErr = 'fetch HTTP ' + r.status;
        } catch (e) { lastErr = 'fetch: ' + (e && e.message); }
        if (!j) {
          const r2 = await nativeFetch(apiUrl, Object.assign({ Origin: 'https://v2.shlib.life', Referer: 'https://v2.shlib.life/' }, hdr));
          if (!r2.ok) throw new Error('SlashLib HTTP ' + r2.status + ' (' + lastErr + ')');
          j = await r2.json();
        }
        if (j && j.data) out.status = parseSlashlibStatus(j.data.status) || null;
        if (isComic) {
          const cnt = await fetchSlashlibChapterCount(slug, token);
          if (cnt) out.pages = parseInt(cnt, 10) || null;
        }
      } else if (src === 'dorama') {
        const html = await fetchProxied(it.link || it.sourceUrl);
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const el = doc.querySelector('.about-serial__status');
        if (el) out.status = normalizeProjectStatus(el.textContent) || null;
      }

      // Comizy: статус (если карточка целиком из Comizy) и главы
      if (isComic && it.link_comizy && /comizy\.io\//i.test(it.link_comizy)) {
        const cslug = (it.link_comizy.match(/comizy\.io\/([^/?#\s]+)/i) || [])[1];
        const d = cslug ? await ComizyParser.getMangaDetails(cslug) : null;
        if (d && d.hid) {
          if (src === 'comizy') {
            if (d.status === 'Ongoing') out.status = 'ongoing';
            else if (d.status === 'Completed' || d.status === 'Finished') out.status = 'completed';
            else if (d.status === 'Announced' || d.status === 'Upcoming') out.status = 'announced';
          }
          const primary = it.link || it.sourceUrl || '';
          let list;
          if (src === 'comizy') list = await ComizyParser.getChaptersFor(d.hid, cslug, it.link);
          else {
            const keep0 = await ComizyParser.checkSlashlibHasChapter0(primary);
            list = await ComizyParser.getChapters(d.hid, { keepChapter0: keep0 });
          }
          if (list && list.length) out.comizy = list;
        }
      }
      return out;
    },

    /* Применяет результат к карточке. Возвращает список событий.
       updatedAt меняется ТОЛЬКО если события есть. */
    apply(it, p) {
      const events = [];
      let dirty = false;

      if (p.status && STATUS_OK.includes(p.status) && p.status !== it.projectStatus) {
        events.push(p.status);       // 'completed' | 'ongoing' | 'announced'
        it.projectStatus = p.status;
      }

      let newChapter = false;
      if (p.pages != null) {
        const old = parseInt(it.pages, 10);
        if (isFinite(old) && old > 0 && p.pages > old) { newChapter = true; it.pages = String(p.pages); }
        else if (!isFinite(old) || old <= 0) { it.pages = String(p.pages); dirty = true; } // первое запоминание — тихо
      }
      if (p.comizy) {
        const old = Array.isArray(it.comizyChapters) ? it.comizyChapters.length : 0;
        if (old > 0 && p.comizy.length > old) { newChapter = true; it.comizyChapters = p.comizy; }
        else if (old === 0) { it.comizyChapters = p.comizy; dirty = true; }
      }
      if (newChapter) events.unshift('chapter');

      if (events.length) it.updatedAt = Date.now();
      return { events, dirty };
    },

    /* ───────── массовая проверка ───────── */
    async checkAll(onProgress) {
      if (this.running) return null;
      this.running = true;
      const res = { checked: 0, changed: 0, failed: 0, total: 0 };
      try {
        const list = this.targets();
        res.total = list.length;
        let idx = 0, dirtyAny = false;
        const worker = async () => {
          while (idx < list.length) {
            const it = list[idx++];
            try {
              const p = await this.probe(it);
              const { events, dirty } = this.apply(it, p);
              if (events.length) { this.add(it, events); res.changed++; }
              if (events.length || dirty) dirtyAny = true;
            } catch (e) {
              res.failed++;
              console.warn('[Updates] не проверить «' + (it.title || it.id) + '»:', (e && e.message) || e);
            }
            res.checked++;
            if (onProgress) onProgress(res.checked, res.total);
          }
        };
        await Promise.all([worker(), worker(), worker()]);
        if (dirtyAny) { save(); if (typeof render === 'function') render(); }
      } finally {
        this.running = false;
      }
      return res;
    },

    /* ───────── интерфейс: колокольчик и список ───────── */
    labelOf(events) {
      return events.map((e) => (e === 'chapter' ? 'новая глава' : STATUS_LABEL[e] || e)).join(' | ');
    },
    renderList() {
      const list = document.getElementById('notifList');
      if (!list) return;
      if (!this.notifs.length) { list.innerHTML = '<div class="trash-empty">Уведомлений нет</div>'; return; }
      list.innerHTML = this.notifs.map((n) => {
        const cover = n.cover ? `<img src="${esc(n.cover)}" loading="lazy" alt="" onerror="this.remove()">` : '';
        return `<div class="trash-item notif-item" data-open="${esc(n.itemId)}">
          <div class="trash-cover">${cover}</div>
          <div class="trash-info">
            <div class="trash-title">${esc(n.title)}</div>
            <div class="notif-what">${esc(this.labelOf(n.events))}</div>
          </div>
          <button class="trash-btn delete" data-rm="${esc(n.nid)}" title="Убрать">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>
          </button></div>`;
      }).join('');
      list.querySelectorAll('[data-rm]').forEach((b) => {
        b.onclick = (e) => {
          e.stopPropagation();
          this.notifs = this.notifs.filter((n) => n.nid !== b.dataset.rm);
          this.persist(); this.renderList();
        };
      });
      list.querySelectorAll('[data-open]').forEach((row) => {
        row.onclick = () => {
          const id = row.dataset.open;
          if (!items.find((x) => x.id === id)) return;
          this.closeModal();
          openView(id);
        };
      });
    },
    openModal() {
      this.renderList();
      document.getElementById('notifModal').classList.add('on');
    },
    closeModal() {
      const m = document.getElementById('notifModal');
      if (m.classList.contains('on')) m.classList.remove('on');
      this.setUnread(false); // огонёк гаснет при закрытии
    },

    /* ───────── потянуть вниз ───────── */
    initPull() {
      const content = document.querySelector('.content');
      if (!content) return;
      const ind = document.createElement('div');
      ind.id = 'ptrIndicator';
      ind.innerHTML = '<div class="ptr-spin"></div><span class="ptr-text"></span>';
      document.body.appendChild(ind);
      const txt = ind.querySelector('.ptr-text');
      const THRESH = 150, MAX = 90;
      let startY = 0, startX = 0, pulling = false, dy = 0, dx = 0, locked = false;

      const canPull = () => state.category === 'all' && content.scrollTop <= 0 && !U.running && !document.querySelector('.modal.on');
      const show = (off) => {
        ind.style.transform = `translate(-50%, ${off}px)`;
        ind.style.opacity = String(Math.min(1, off / 40));
      };
      const hide = () => { ind.classList.remove('busy', 'ready'); ind.style.transition = 'transform .2s, opacity .2s'; show(-60); ind.style.opacity = '0'; };

      content.addEventListener('touchstart', (e) => {
        if (!canPull() || e.touches.length !== 1) { pulling = false; return; }
        startY = e.touches[0].clientY; startX = e.touches[0].clientX; dy = 0; dx = 0; locked = false; pulling = true;
        ind.style.transition = 'none';
      }, { passive: true });
      content.addEventListener('touchmove', (e) => {
        if (!pulling) return;
        dy = e.touches[0].clientY - startY;
        dx = e.touches[0].clientX - startX;
        // Только почти вертикальное движение: любой заметный уклон вбок — это не «обновить»
        if (Math.abs(dx) > 12 && Math.abs(dx) * 1.6 > Math.abs(dy)) { pulling = false; hide(); return; }
        if (dy <= 0 || content.scrollTop > 0) { if (dy <= 0) { pulling = false; hide(); } return; }
        if (e.cancelable) e.preventDefault();
        const off = Math.min(MAX, dy * 0.45) - 10;
        show(off);
        const ready = dy >= THRESH;
        ind.classList.toggle('ready', ready);
        txt.textContent = ready ? 'Отпусти для проверки' : 'Потяни сильнее';
      }, { passive: false });
      const end = async () => {
        if (!pulling) return;
        pulling = false;
        if (dy < THRESH || Math.abs(dx) * 1.6 > dy) { hide(); return; }
        ind.style.transition = 'transform .2s';
        ind.classList.add('busy'); show(MAX - 10);
        txt.textContent = 'Проверяю…';
        const r = await U.checkAll((d, t) => { txt.textContent = `Проверяю ${d}/${t}`; });
        hide();
        if (!r) return;
        if (!r.total) toast('Нет онгоингов и анонсов для проверки');
        else if (r.changed) toast(`Обновлений: ${r.changed}`, 'success');
        else if (r.failed === r.total) toast('Не удалось проверить (см. консоль)', 'error');
        else toast('Изменений нет' + (r.failed ? ` · не проверено: ${r.failed}` : ''));
      };
      content.addEventListener('touchend', end, { passive: true });
      content.addEventListener('touchcancel', () => { pulling = false; hide(); }, { passive: true });
    },

    init() {
      this.load();
      this.paintBell();
      ['btnNotifs', 'btnNotifsTop'].forEach((id) => {
        const bell = document.getElementById(id);
        if (bell) bell.onclick = () => this.openModal();
      });
      document.getElementById('notifClearBtn').onclick = () => { this.notifs = []; this.persist(); this.renderList(); };
      document.getElementById('notifCloseBtn').onclick = () => this.closeModal();
      document.getElementById('notifModal').onclick = (e) => { if (e.target.id === 'notifModal') this.closeModal(); };
      this.initPull();
    },
  };

  window.Updates = U;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => U.init());
  else U.init();
})();
