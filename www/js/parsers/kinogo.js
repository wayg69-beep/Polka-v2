'use strict';

/* ==========================================================
   kinogo.js — Kinogo: поиск и подстановка данных
   ========================================================== */

  /* ============ ПОИСК НА KINOGO (IFRAME BRIDGE) ============ */
function openKinogoModal(){
  const modal = document.getElementById('kinogoModal');
  const input = document.getElementById('kinogoQuery');
  const results = document.getElementById('kinogoResults');
  if(!modal) return;
  input.value = '';
  results.innerHTML = '<div class="tmdb-status">Введи название и нажми Enter</div>';
  modal.classList.add('on');
  setTimeout(() => input.focus(), 60);
}

function closeKinogoModal(){
  document.getElementById('kinogoModal').classList.remove('on');
  const frame = document.getElementById('polka-kinogo-frame');
  if(frame) frame.remove();
}
  function cleanKinogoTitle(str) {
  if (!str) return '';
  let t = String(str).trim();
  // Удаляем год в конце, например (2026) или (2026 г.)
  t = t.replace(/\s*\(\d{4}(?:\s*г\.?)?\)\s*$/i, '');
  // Удаляем сезоны/серии в конце, например (1 сезон), (1-5 сезон), (все серии)
  t = t.replace(/\s*\([^)]*(?:сезон|серии|серия)[^)]*\)\s*$/i, '');
  // Убираем пустые скобки, если остались
  t = t.replace(/\s*\(\s*\)\s*$/, '');
  return t.trim();
  }

async function runKinogoSearch(){
  const input = document.getElementById('kinogoQuery');
  const results = document.getElementById('kinogoResults');
  const q = input.value.trim();
  if(!q){ results.innerHTML = '<div class="tmdb-status">Введи название</div>'; return; }
  
  results.innerHTML = '<div class="tmdb-status">Ищу на Kinogo…</div>';
  
  const url = 'https://kinogo.pl/index.php?do=search&subaction=search&titleonly=3&story=' + encodeURIComponent(q);
  
  try {
    const res = await nativeFetch(url);
    if(!res.ok) throw new Error('HTTP ' + res.status);
    
    const text = await res.text();
    const doc = new DOMParser().parseFromString(text, 'text/html');
    const cards = doc.querySelectorAll('.card.d-flex');
    
    if(!cards.length){
      results.innerHTML = '<div class="tmdb-status">Ничего не найдено</div>';
      return;
    }
    
    const data = [];
    cards.forEach(card => {
      const a = card.querySelector('h2.card__title a');
      if(!a) return;
      
      const title = cleanKinogoTitle(a.textContent.trim());
      const url = a.href;
      const img = card.querySelector('.card__img img');
      let cover = img ? (img.getAttribute('data-src') || img.getAttribute('src')) : '';
      
      if(cover && cover.startsWith('/')) cover = 'https://kinogo.pl' + cover;
      
      data.push({ title, url, cover });
    });
    
    window._kinogoCache = data;
    
    results.innerHTML = data.map((r, idx) => `
      <div class="tmdb-result" data-idx="${idx}">
        <div class="tmdb-result-poster">
          ${r.cover ? `<img src="${esc(r.cover)}" alt="">` : SVG_ICONS.movie}
        </div>
        <div class="tmdb-result-info">
          <div class="tmdb-result-title">${esc(r.title)}</div>
          <div class="tmdb-result-meta">Kinogo</div>
        </div>
      </div>
    `).join('');

    results.querySelectorAll('.tmdb-result').forEach(el => {
      el.onclick = () => pickKinogoResult(+el.dataset.idx);
    });
    
  } catch(e) {
    results.innerHTML = '<div class="tmdb-status">Ошибка поиска: ' + esc(e.message) + '</div>';
  }
}

  
async function pickKinogoResult(idx){
  const list = window._kinogoCache || [];
  const r = list[idx];
  if(!r) return;

  const results = document.getElementById('kinogoResults');
  results.innerHTML = '<div class="tmdb-status">Загружаю данные фильма...</div>';

  try {
    const res = await nativeFetch(r.url);
    if (!res.ok) throw new Error('HTTP ' + res.status);

    const html = await res.text();
    const doc = new DOMParser().parseFromString(html, 'text/html');

    const getText = (el) => el ? el.textContent.trim().replace(/\s+/g, ' ') : '';
    const getMeta = (sel) => doc.querySelector(sel)?.getAttribute('content') || '';

    const fullTitle = getText(doc.querySelector('h1'));
    const title = cleanKinogoTitle(fullTitle);
    const titleEn = getText(doc.querySelector('.pmovie__original-title'));

    let description = getMeta('meta[property="og:description"]') || getMeta('meta[name="description"]');

    const possibleDescSelectors = [
      '.b-text',
      '.pmovie__text',
      '.pmovie__desc',
      '.full-text',
      '[itemprop="description"]',
      '.desc-text',
      '#full-desc'
    ];

    for (const sel of possibleDescSelectors) {
      const el = doc.querySelector(sel);
      if (el) {
        const txt = getText(el);
        if (txt.length > description.length) {
          description = txt;
        }
      }
    }

    let cover = getMeta('meta[property="og:image"]');
    if (!cover) {
      const img = doc.querySelector('.pmovie__poster img, .poster img');
      if (img) {
        const src = img.getAttribute('src') || '';
        const origin = new URL(r.url).origin;
        cover = src.startsWith('/') ? origin + src : src;
      }
    }

    let year = '';
    const yearMatch = fullTitle.match(/\((\d{4})\)/);
    if (yearMatch) year = yearMatch[1];

    const tags = [];
    doc.querySelectorAll('a[href*="/tags/"], a[href*="/tag/"], [itemprop="genre"] a, .pmovie__tags a').forEach(a => {
        const t = a.textContent.trim();
        if(t && t.length < 30 && !tags.includes(t)) tags.push(t);
    });

    const d = { title, title_en: titleEn, description, cover, year, tags, link: r.url };

    await applyKinogoData(d);
    closeKinogoModal();

  } catch(e) {
    results.innerHTML = '<div class="tmdb-status">Ошибка загрузки: ' + esc(e.message) + '</div>';
    closeKinogoModal();
  }
}
  
async function applyKinogoData(d){
  const panel = document.getElementById('panel');
  if(!panel) return;
  const setVal = (id, val) => {
    const el = panel.querySelector('#' + id);
    if(el && val !== undefined && val !== null) el.value = val;
  };

  setVal('f_title', d.title);
  setVal('f_title_en', d.title_en);
  setVal('f_year', d.year);
  setVal('f_description', d.description);
  setVal('f_link', d.link);
  setVal('f_tags', d.tags.join(', '));

  if(d.cover) setCoverPreview(d.cover);

  const results = document.getElementById('kinogoResults');
  if(results) results.innerHTML = '<div class="tmdb-status">Ищу обложку в TMDB...</div>';

  let tmdbPoster = null;
  let tmdbAlts = [];

  try {
    const titleRu = (d.title || '').trim();
    const titleEn = (d.title_en || '').trim();
    const yearStr = (d.year || '').trim();

    // Приоритет: Английское название (если есть и не на кириллице), затем Русское
    let query = titleRu;
    if (titleEn && titleEn.length > 2 && !/[\u0400-\u04FF]/.test(titleEn)) {
        query = titleEn;
    }

    let yearParam = yearStr ? `&year=${yearStr}` : '';
    let tmdbUrl = `https://api.themoviedb.org/3/search/movie?api_key=${TMDB_KEY}&language=ru-RU&query=${encodeURIComponent(query)}${yearParam}`;
    console.log('[Kinogo] TMDB Search 1 (с годом):', tmdbUrl);

    let res = await fetch('https://polka-proxy.foress-tfiree.workers.dev/?url=' + encodeURIComponent(tmdbUrl));
    let json = await res.json();

    // Если пусто, пробуем без года
    if (!json.results || json.results.length === 0) {
        console.log('[Kinogo] Пусто с годом, ищу без года...');
        tmdbUrl = `https://api.themoviedb.org/3/search/movie?api_key=${TMDB_KEY}&language=ru-RU&query=${encodeURIComponent(query)}`;
        res = await fetch('https://polka-proxy.foress-tfiree.workers.dev/?url=' + encodeURIComponent(tmdbUrl));
        json = await res.json();
    }

    // Если всё еще пусто, пробуем русское (если искали по английскому)
    if ((!json.results || json.results.length === 0) && query === titleEn && titleRu) {
        console.log('[Kinogo] Пусто по английскому, ищу по русскому...');
        tmdbUrl = `https://api.themoviedb.org/3/search/movie?api_key=${TMDB_KEY}&language=ru-RU&query=${encodeURIComponent(titleRu)}${yearParam}`;
        res = await fetch('https://polka-proxy.foress-tfiree.workers.dev/?url=' + encodeURIComponent(tmdbUrl));
        json = await res.json();
    }

    if (json.results && json.results.length > 0) {
      const best = json.results[0];
      console.log('[Kinogo] Найден фильм в TMDB:', best);

      if (best.poster_path) {
        tmdbPoster = TMDB_IMG + '/w780' + best.poster_path;

        // Запрашиваем детали для альтернативных обложек
        try {
            const detailsUrl = `https://api.themoviedb.org/3/movie/${best.id}?api_key=${TMDB_KEY}&language=ru-RU&append_to_response=images&include_image_language=ru,en,null`;
            const detRes = await fetch('https://polka-proxy.foress-tfiree.workers.dev/?url=' + encodeURIComponent(detailsUrl));
            if (detRes.ok) {
              const details = await detRes.json();
              if (typeof extractTmdbPosters === 'function') {
                  tmdbAlts = extractTmdbPosters(details);
              }
            }
        } catch(err) {
            console.warn('[Kinogo] Ошибка при получении доп. обложек:', err);
        }
      } else {
          console.warn('[Kinogo] Фильм найден, но у него нет poster_path');
      }
    } else {
        console.warn('[Kinogo] TMDB ничего не нашел ни по одному из вариантов.');
    }
  } catch(e) {
    console.error('[Kinogo] Ошибка при поиске TMDB:', e);
  }

  if (tmdbPoster) {
    setVal('f_cover', tmdbPoster);
    setCoverPreview(tmdbPoster);
    const draft = window._currentDraft;
    if (draft) {
      draft.cover = tmdbPoster;
      draft.altCovers = tmdbAlts;
      draft.customCover = false;
    }
    if (typeof renderAltCoversUI === 'function') {
        renderAltCoversUI(panel, tmdbAlts, tmdbPoster);
    }
    toast('Обложка взята с TMDB', 'success');
  } else {
    setVal('f_cover', d.cover);
    const draft = window._currentDraft;
    if (draft) {
      draft.cover = d.cover;
      draft.altCovers = [];
      draft.customCover = false;
    }
    if (typeof renderAltCoversUI === 'function') {
        renderAltCoversUI(panel, [], d.cover);
    }
    toast('Обложка с TMDB не найдена, взята с Kinogo', 'warn');
  }

  const segType = panel.querySelector('#f_type');
  if(segType){
    const btn = segType.querySelector('button[data-v="movie"]');
    if(btn){
      segType.querySelectorAll('button').forEach(x => x.classList.remove('on'));
      btn.classList.add('on');
    }
  }
  const draft = window._currentDraft;
  if(draft) draft.type = 'movie';

  // АВТОПОИСК ОРИГИНАЛА НА 123MOVIES
  if (d.title_en) {
    toast('Ищу оригинал на 123movies...', 'success');
    await autoSearch123Movies(d.title_en, d.year, panel, draft);
  }

  // АВТОПОИСК ССЫЛКИ НА СКАЧИВАНИЕ (YTS)
  if (d.title_en && d.year) {
    toast('Ищу ссылку на скачивание...', 'success');
    await autoSearchYTS(d.title_en, d.year, panel, draft);
  }
}  

/**
 * Извлекает m3u8/dash ссылки из iframe плеера kinogo
 * @param {string} kinogoUrl — URL страницы фильма на kinogo.pl
 * @returns {Promise<{hls, dash, title}>}
 */
async function extractKinogoStreams(kinogoUrl) {
  const pageRes = await nativeFetch(kinogoUrl);
  if (!pageRes.ok) throw new Error('HTTP ' + pageRes.status);
  const pageHtml = await pageRes.text();

  const doc = new DOMParser().parseFromString(pageHtml, 'text/html');
  const embedMeta = doc.querySelector('meta[itemprop="embedUrl"]');
  let iframeUrl = embedMeta ? embedMeta.getAttribute('content') : '';
  
  if (!iframeUrl || !/datavex/i.test(iframeUrl)) {
    const iframe = doc.querySelector('iframe[src*="datavex"]');
    if (iframe) iframeUrl = iframe.getAttribute('src');
  }
  
  if (!iframeUrl) throw new Error('Datavex iframe не найден');
  if (iframeUrl.startsWith('//')) iframeUrl = 'https:' + iframeUrl;

  // Добавляем заголовки для обхода защиты 422
  const iframeRes = await nativeFetch(iframeUrl, {
    'User-Agent': 'Mozilla/5.0 (Linux; Android 13; SM-T870) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8',
    'Referer': 'https://kinogo.pl/',
    'Origin': 'https://kinogo.pl'
  });
  
  if (!iframeRes.ok) throw new Error('iframe HTTP ' + iframeRes.status);
  const iframeHtml = await iframeRes.text();

  const playerMatch = iframeHtml.match(/makePlayer\s*\(\s*\{([\s\S]*?)\}\s*\)\s*;/);
  if (!playerMatch) throw new Error('Блок makePlayer не найден');

  const block = '{' + playerMatch[1] + '}';

  const hls   = (block.match(/["']hls["']\s*:\s*["']([^"']+)["']/) || [])[1] || '';
  const dash  = (block.match(/["']dash["']\s*:\s*["']([^"']+)["']/) || [])[1] || '';
  const title = (block.match(/["']title["']\s*:\s*["']([^"']+)["']/) || [])[1] || '';

  if (!hls && !dash) throw new Error('Ссылки на видео не найдены');

  return { hls, dash, title };
}

/**
 * Открывает видео во VLC через Android Intent
 */
function openInVlc(url, title) {
  const intent = `intent:${url}#Intent;type=video/*;S.title=${encodeURIComponent(title || '')};package=org.videolan.vlc;end`;
  const a = document.createElement('a');
  a.href = intent;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/* ============ ИЗВЛЕЧЕНИЕ M3U8 ИЗ ПЛЕЕРА KINOGO ============ */

/**
 * Извлекает m3u8/dash ссылки из iframe плееров kinogo (corevia, stravers, datavex)
 * @param {string} kinogoUrl — URL страницы фильма на kinogo.pl
 * @returns {Promise<{hls, dash, title, source}>}
 */
async function extractKinogoStreams(kinogoUrl) {
  const pageRes = await nativeFetch(kinogoUrl);
  if (!pageRes.ok) throw new Error('HTTP ' + pageRes.status);
  const pageHtml = await pageRes.text();

  const doc = new DOMParser().parseFromString(pageHtml, 'text/html');

  // Собираем все iframe-плееры
  const iframeUrls = [];

  // 1. meta embedUrl (обычно datavex)
  const embedMeta = doc.querySelector('meta[itemprop="embedUrl"]');
  if (embedMeta) {
    let url = embedMeta.getAttribute('content') || '';
    if (url.startsWith('//')) url = 'https:' + url;
    if (url) iframeUrls.push(url);
  }

  // 2. Все iframe с data-src (stravers — ленивая загрузка)
  doc.querySelectorAll('iframe[data-src]').forEach(iframe => {
    let url = iframe.getAttribute('data-src') || '';
    if (url.startsWith('//')) url = 'https:' + url;
    if (url) iframeUrls.push(url);
  });

  // 3. Обычные iframe src
  doc.querySelectorAll('iframe[src]').forEach(iframe => {
    let url = iframe.getAttribute('src') || '';
    if (url.startsWith('//')) url = 'https:' + url;
    if (url && !url.startsWith('/trailer')) iframeUrls.push(url);
  });

  // 4. Добавляем corevia как fallback (он работает даже когда datavex отдаёт 422)
  const movieIdMatch = iframeUrls.find(u => u.includes('/embed/movie/'))?.match(/\/embed\/movie\/(\d+)/);
  if (movieIdMatch) {
    iframeUrls.push(`https://api.corevia.ws/embed/movie/${movieIdMatch[1]}`);
  }

  if (!iframeUrls.length) throw new Error('Плееры не найдены на странице');

  // Пробуем каждый iframe по очереди
  let lastError = null;
  for (const iframeUrl of iframeUrls) {
    try {
      const iframeRes = await nativeFetch(iframeUrl, {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Referer': 'https://kinogo.pl/',
        'Origin': 'https://kinogo.pl'
      });

      // Пропускаем 422 и другие ошибки
      if (!iframeRes.ok) {
        lastError = new Error(iframeUrl + ' → HTTP ' + iframeRes.status);
        continue;
      }

      const iframeHtml = await iframeRes.text();
      if (iframeHtml.length < 500) {
        lastError = new Error(iframeUrl + ' → пустой ответ');
        continue;
      }

      // Ищем m3u8 / dash ссылки
      const m3u8Matches = iframeHtml.match(/https?:\/\/[^\s"'`<>]+\.m3u8[^\s"'`<>]*/gi) || [];
      const dashMatches = iframeHtml.match(/https?:\/\/[^\s"'`<>]+\.mpd[^\s"'`<>]*/gi) || [];

      // Предпочитаем CDN interkh.com
      let hls = m3u8Matches.find(u => u.includes('interkh.com'))
              || m3u8Matches.find(u => u.includes('master.m3u8'))
              || m3u8Matches[0] || '';
      let dash = dashMatches[0] || '';

      if (!hls && !dash) {
        lastError = new Error(iframeUrl + ' → m3u8/dash не найдены');
        continue;
      }

      // Ищем title
      let title = '';
      const titleMatch = iframeHtml.match(/<title>([^<]+)<\/title>/i);
      if (titleMatch) title = titleMatch[1].trim();

      return { hls, dash, title, source: iframeUrl };
    } catch (e) {
      lastError = e;
      continue;
    }
  }

  throw lastError || new Error('Ни один плеер не вернул видеопоток');
}


/**
 * Открывает видео во VLC через Android Intent
 */
function openInVlc(url, title) {
  const intent = `intent:${url}#Intent;type=video/*;S.title=${encodeURIComponent(title || '')};package=org.videolan.vlc;end`;
  const a = document.createElement('a');
  a.href = intent;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// Обработчики кнопок
document.getElementById('kinogoClose').onclick = closeKinogoModal;
document.getElementById('kinogoModal').onclick = (e) => {
  if(e.target.id === 'kinogoModal') closeKinogoModal();
};
document.getElementById('kinogoQuery').addEventListener('keydown', (e) => {
  if(e.key === 'Enter'){ e.preventDefault(); e.target.blur(); runKinogoSearch(); }
});
