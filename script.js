'use strict';

const CHEAPSHARK_API = 'https://www.cheapshark.com/api/1.0';
const ALL_ORIGINS = 'https://api.allorigins.win/get?url=';
const proxyCache = new Map();
const searchInput = document.getElementById('game-search');
const searchButton = document.getElementById('search-button');
const suggestions = document.getElementById('suggestions');
const gameCard = document.getElementById('game-card');
const eventOverview = document.getElementById('event-overview-list');

let debounceTimer;
let activeSearchController;
let selectedGameToken = 0;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function hasValue(value) {
  return value !== null && value !== undefined && String(value).trim() !== '';
}

function formatUsd(value) {
  const amount = Number(value);
  return hasValue(value) && Number.isFinite(amount) && amount >= 0 ? `$${amount.toFixed(2)}` : 'Нет данных';
}

function formatRub(value) {
  const amount = Number(value);
  return hasValue(value) && Number.isFinite(amount) && amount >= 0
    ? new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB', maximumFractionDigits: 2 }).format(amount)
    : 'Нет данных';
}

function coverUrl(appId, size = 'capsule_sm_120') {
  return `https://cdn.akamai.steamstatic.com/steam/apps/${encodeURIComponent(appId)}/${size}.jpg`;
}

function setSuggestionStatus(message) {
  suggestions.innerHTML = `<div class="suggestion-status">${escapeHtml(message)}</div>`;
  suggestions.hidden = false;
}

async function searchGames(query) {
  if (activeSearchController) activeSearchController.abort();
  activeSearchController = new AbortController();
  const controller = activeSearchController;
  setSuggestionStatus('Ищу...');
  try {
    const response = await fetch(`${CHEAPSHARK_API}/games?title=${encodeURIComponent(query)}&limit=8`, { signal: controller.signal });
    if (!response.ok) throw new Error(`CheapShark HTTP ${response.status}`);
    const games = await response.json();
    if (controller !== activeSearchController || searchInput.value.trim() !== query) return;
    renderSuggestions(Array.isArray(games) ? games : []);
  } catch (error) {
    if (error.name !== 'AbortError' && controller === activeSearchController) {
      setSuggestionStatus('Поиск временно недоступен. Попробуйте ещё раз.');
    }
  }
}

function renderSuggestions(games) {
  const usableGames = games.filter(game => game.steamAppID);
  if (!usableGames.length) {
    setSuggestionStatus(games.length ? 'Для этих результатов Steam ID не найден.' : 'Игр не найдено. Проверьте название.');
    return;
  }
  suggestions.innerHTML = usableGames.map((game, index) => `
    <button class="suggestion-item" type="button" role="option" data-index="${index}">
      <img src="${coverUrl(game.steamAppID)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">
      <span class="suggestion-name">${escapeHtml(game.external || 'Игра Steam')}</span>
      <span class="suggestion-price">от ${escapeHtml(hasValue(game.cheapest) ? formatUsd(game.cheapest) : 'Цена неизвестна')}</span>
    </button>`).join('');
  suggestions.querySelectorAll('.suggestion-item').forEach((button, index) => {
    button.addEventListener('click', () => selectGame(usableGames[index]));
  });
}

function timeoutFetch(url, timeoutMs = 10000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { signal: controller.signal }).then(response => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response;
  }).finally(() => clearTimeout(timeout));
}

async function proxyCandidate(url, responseKind) {
  const response = await timeoutFetch(url);
  if (responseKind === 'allorigins') {
    const wrapper = await response.json();
    if (typeof wrapper.contents !== 'string' || !wrapper.contents.trim()) throw new Error('AllOrigins вернул пустой ответ');
    return wrapper.contents;
  }
  const text = await response.text();
  if (!text.trim()) throw new Error('Прокси вернул пустой ответ');
  try {
    const wrapper = JSON.parse(text);
    if (typeof wrapper.contents === 'string' && wrapper.contents.trim()) return wrapper.contents;
  } catch (error) {
    // Резервные прокси могут вернуть содержимое напрямую.
  }
  return text;
}

function fetchProxied(targetUrl) {
  if (proxyCache.has(targetUrl)) return proxyCache.get(targetUrl);
  const encoded = encodeURIComponent(targetUrl);
  const candidates = [
    proxyCandidate(`${ALL_ORIGINS}${encoded}`, 'allorigins'),
    proxyCandidate(`https://api.codetabs.com/v1/proxy?quest=${encoded}`, 'text'),
    proxyCandidate(`https://corsproxy.io/?url=${encoded}`, 'text')
  ];
  const request = (typeof Promise.any === 'function' ? Promise.any(candidates) : firstSuccessful(candidates));
  proxyCache.set(targetUrl, request);
  request.catch(() => proxyCache.delete(targetUrl));
  return request;
}

function firstSuccessful(promises) {
  return new Promise((resolve, reject) => {
    let failures = 0;
    const errors = [];
    promises.forEach((promise, index) => Promise.resolve(promise).then(resolve, error => {
      errors[index] = error;
      failures += 1;
      if (failures === promises.length) reject(new Error(errors.map(item => item?.message || 'Ошибка прокси').join('; ')));
    }));
  });
}

function parseSteamApiPayload(contents, appId) {
  try {
    const payload = JSON.parse(contents);
    const result = payload?.[String(appId)];
    return result?.success && result.data ? result.data : null;
  } catch (error) {
    return null;
  }
}

function parseLocalizedPrice(text) {
  if (!text) return null;
  const cleaned = String(text).replace(/[^\d,.-]/g, '').replace(/\s/g, '');
  if (!cleaned) return null;
  const normalized = cleaned.includes(',') && cleaned.includes('.')
    ? (cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.') ? cleaned.replace(/\./g, '').replace(',', '.') : cleaned.replace(/,/g, ''))
    : cleaned.replace(',', '.');
  const amount = Number(normalized);
  return Number.isFinite(amount) ? amount : null;
}

function parsePriceFromHtml(document) {
  const finalElement = document.querySelector('.discount_final_price');
  const regularElement = document.querySelector('.game_purchase_price');
  const originalElement = document.querySelector('.discount_original_price');
  const finalText = (finalElement || regularElement)?.textContent?.trim();
  if (!finalText) return null;
  const discountText = document.querySelector('.discount_pct')?.textContent?.trim() || '';
  return {
    display: finalText,
    finalAmount: parseLocalizedPrice(finalText),
    originalDisplay: originalElement?.textContent?.trim() || '',
    originalAmount: parseLocalizedPrice(originalElement?.textContent?.trim() || ''),
    discountPercent: Number((discountText.match(/\d+/) || [0])[0]) || 0
  };
}

function steamDataFromHtml(contents, appId) {
  const document = new DOMParser().parseFromString(contents, 'text/html');
  const title = document.querySelector('.apphub_AppName')?.textContent?.trim()
    || document.querySelector('meta[property="og:title"]')?.content?.trim() || '';
  const image = document.querySelector('#gameHeaderImageCtn img')?.src
    || document.querySelector('.game_header_image')?.src
    || document.querySelector('meta[property="og:image"]')?.content || '';
  const releaseDate = document.querySelector('.release_date .date')?.textContent?.trim() || '';
  const tags = [...document.querySelectorAll('a.app_tag')].map(element => element.textContent.trim()).filter(Boolean);
  const prices = parsePriceFromHtml(document);
  if (!title && !image && !releaseDate && !prices && !tags.length) return null;
  return {
    name: title,
    header_image: image || coverUrl(appId, 'header'),
    release_date: { date: releaseDate },
    htmlPrice: prices,
    htmlTags: tags
  };
}

async function getSteamDetails(appId) {
  const apiUrl = `https://store.steampowered.com/api/appdetails?appids=${encodeURIComponent(appId)}&cc=RU&l=russian`;
  const pageUrl = `https://store.steampowered.com/app/${encodeURIComponent(appId)}/?cc=RU&l=russian`;
  const [apiResult, htmlResult] = await Promise.allSettled([
    fetchProxied(apiUrl).then(contents => parseSteamApiPayload(contents, appId)),
    fetchProxied(pageUrl).then(contents => steamDataFromHtml(contents, appId))
  ]);
  const apiData = apiResult.status === 'fulfilled' ? apiResult.value : null;
  const htmlData = htmlResult.status === 'fulfilled' ? htmlResult.value : null;
  if (!apiData && !htmlData) throw new Error('Не удалось получить данные Steam');
  return {
    ...(apiData || {}),
    name: apiData?.name || htmlData?.name || '',
    header_image: apiData?.header_image || htmlData?.header_image || coverUrl(appId, 'header'),
    release_date: apiData?.release_date?.date ? apiData.release_date : htmlData?.release_date || { date: '' },
    price_overview: apiData?.price_overview || null,
    htmlPrice: htmlData?.htmlPrice || null,
    htmlTags: htmlData?.htmlTags || []
  };
}

async function getCheapSharkDetails(gameId) {
  const response = await fetch(`${CHEAPSHARK_API}/games?id=${encodeURIComponent(gameId)}`);
  if (!response.ok) throw new Error(`CheapShark HTTP ${response.status}`);
  return response.json();
}

async function getSteamSpyDetails(appId) {
  const endpoint = `https://steamspy.com/api.php?request=appdetails&appid=${encodeURIComponent(appId)}`;
  const contents = await fetchProxied(endpoint);
  const payload = JSON.parse(contents);
  if (!payload || typeof payload !== 'object') throw new Error('Некорректный ответ SteamSpy');
  return payload;
}

function releaseYear(releaseDate) {
  const match = String(releaseDate || '').match(/(?:19|20)\d{2}/);
  return match ? Number(match[0]) : null;
}

function predictedDiscount(year) {
  if (!year) return null;
  const age = Math.max(0, new Date().getFullYear() - year);
  if (age <= 0) return 20;
  if (age <= 2) return 35;
  if (age <= 5) return 60;
  if (age <= 10) return 75;
  return 80;
}

function localDate(year, month, day) {
  return new Date(year, month - 1, day, 12, 0, 0);
}

function nextAnnualEvent(events, now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const candidates = [];
  for (let year = now.getFullYear(); year <= now.getFullYear() + 1; year += 1) {
    for (const event of events) {
      const date = localDate(year, event.month, event.day);
      if (date >= today) candidates.push({ ...event, date });
    }
  }
  candidates.sort((a, b) => a.date - b.date);
  return candidates[0] || null;
}

const seasonalSales = [
  { name: 'Весенняя распродажа', month: 3, day: 14, kind: 'Распродажа' },
  { name: 'Летняя распродажа', month: 6, day: 26, kind: 'Распродажа' },
  { name: 'Осенняя распродажа', month: 11, day: 25, kind: 'Распродажа' },
  { name: 'Зимняя распродажа', month: 12, day: 18, kind: 'Распродажа' }
];

const tagFestivals = [
  { keys: ['horror', 'ужасы', 'survival horror'], event: { name: 'Фестиваль страха', month: 10, day: 27, kind: 'Фестиваль · ужасы' } },
  { keys: ['racing', 'гонки', 'driving', 'автомобили'], event: { name: 'Фестиваль гонок', month: 5, day: 12, kind: 'Фестиваль · гонки' } },
  { keys: ['strategy', 'стратегия', 'turn-based', 'градостроитель'], event: { name: 'Фестиваль стратегий', month: 8, day: 4, kind: 'Фестиваль · стратегии' } },
  { keys: ['rpg', 'ролевая', 'role-playing'], event: { name: 'Фестиваль RPG', month: 3, day: 10, kind: 'Фестиваль · RPG' } },
  { keys: ['puzzle', 'головоломка', 'casual', 'казуальная'], event: { name: 'Фестиваль головоломок', month: 4, day: 24, kind: 'Фестиваль · головоломки' } },
  { keys: ['simulation', 'симулятор', 'simulator'], event: { name: 'Фестиваль симуляторов', month: 7, day: 21, kind: 'Фестиваль · симуляторы' } },
  { keys: ['action', 'экшен', 'adventure', 'приключение'], event: { name: 'Фестиваль приключений', month: 10, day: 13, kind: 'Фестиваль · приключения' } },
  { keys: ['indie', 'инди'], event: { name: 'Фестиваль Next Fest', month: 6, day: 9, kind: 'Фестиваль · инди' } }
];

function formatDate(date) {
  return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
}

function eventArtwork(event) {
  const name = event.name.toLowerCase();
  if (name.includes('весенн')) return { theme: 'spring', icon: '🌱', label: 'SPRING SALE' };
  if (name.includes('летн')) return { theme: 'summer', icon: '☀️', label: 'SUMMER SALE' };
  if (name.includes('осенн')) return { theme: 'autumn', icon: '🍂', label: 'AUTUMN SALE' };
  if (name.includes('зимн')) return { theme: 'winter', icon: '❄️', label: 'WINTER SALE' };
  if (name.includes('страха')) return { theme: 'horror', icon: '🎃', label: 'SCREAM FEST' };
  if (name.includes('гонок')) return { theme: 'racing', icon: '🏎️', label: 'RACING FEST' };
  if (name.includes('стратег')) return { theme: 'strategy', icon: '♟️', label: 'STRATEGY FEST' };
  if (name.includes('rpg')) return { theme: 'rpg', icon: '🐉', label: 'RPG FEST' };
  if (name.includes('головолом')) return { theme: 'puzzle', icon: '🧩', label: 'PUZZLE FEST' };
  if (name.includes('симулятор')) return { theme: 'simulation', icon: '🪐', label: 'SIM FEST' };
  if (name.includes('приключен')) return { theme: 'adventure', icon: '⚔️', label: 'ADVENTURE FEST' };
  return { theme: 'indie', icon: '🎮', label: 'NEXT FEST' };
}

function renderEventOverview() {
  const allEvents = [...seasonalSales, ...tagFestivals.map(item => item.event)];
  const now = new Date();
  const upcoming = allEvents.map(event => nextAnnualEvent([event], now)).filter(Boolean)
    .sort((a, b) => a.date - b.date).slice(0, 6);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  eventOverview.innerHTML = upcoming.map(event => {
    const artwork = eventArtwork(event);
    const eventDay = new Date(event.date.getFullYear(), event.date.getMonth(), event.date.getDate());
    const daysUntil = Math.max(0, Math.ceil((eventDay - today) / 86400000));
    const countdown = daysUntil === 0 ? 'Уже скоро' : `Через ${daysUntil} ${daysUntil % 10 === 1 && daysUntil % 100 !== 11 ? 'день' : daysUntil % 10 >= 2 && daysUntil % 10 <= 4 && (daysUntil % 100 < 12 || daysUntil % 100 > 14) ? 'дня' : 'дней'}`;
    return `
      <article class="overview-event" data-theme="${artwork.theme}">
        <div class="overview-art" aria-hidden="true"><span class="art-orb"></span><span class="art-icon">${artwork.icon}</span><span class="art-caption">${artwork.label}</span><span class="art-spark art-spark-one">✦</span><span class="art-spark art-spark-two">✧</span></div>
        <div class="overview-copy"><span class="overview-kind">${escapeHtml(event.kind)}</span><strong>${escapeHtml(event.name)}</strong><span class="overview-date">${escapeHtml(formatDate(event.date))}</span><span class="event-countdown">${countdown}</span></div>
      </article>`;
  }).join('');
}

function getTags(steamData, steamSpyData) {
  const raw = steamSpyData?.tags;
  if (Array.isArray(raw)) return raw.map(tag => typeof tag === 'string' ? tag : tag?.name).filter(Boolean);
  if (raw && typeof raw === 'object') return Object.keys(raw).slice(0, 12);
  return Array.isArray(steamData?.htmlTags) ? steamData.htmlTags : [];
}

function showLoading(title) {
  gameCard.hidden = false;
  gameCard.innerHTML = `<div class="loading-state"><div class="loading-spinner"></div>Загружаем данные об игре «${escapeHtml(title)}»...</div>`;
}

function getSteamRubPrice(steamData) {
  const overview = steamData?.price_overview;
  if (overview && hasValue(overview.final)) {
    const amount = Number(overview.final);
    if (Number.isFinite(amount)) return amount / 100;
  }
  if (steamData?.htmlPrice && Number.isFinite(steamData.htmlPrice.finalAmount)) return steamData.htmlPrice.finalAmount;
  return null;
}

function getOriginalRubPrice(steamData) {
  const overview = steamData?.price_overview;
  if (overview && hasValue(overview.initial)) {
    const amount = Number(overview.initial);
    if (Number.isFinite(amount)) return amount / 100;
  }
  if (steamData?.htmlPrice && Number.isFinite(steamData.htmlPrice.originalAmount)) return steamData.htmlPrice.originalAmount;
  return null;
}

function getCheapSharkHistory(cheapData) {
  const minimum = Number(cheapData?.cheapestPrice);
  if (!Number.isFinite(minimum) || minimum < 0 || !Array.isArray(cheapData?.deals)) {
    return { price: Number.isFinite(minimum) && minimum >= 0 ? minimum : null, discount: null };
  }
  const cheapestDeal = cheapData.deals.reduce((best, deal) => {
    const price = Number(deal.price);
    return Number.isFinite(price) && (!best || price < Number(best.price)) ? deal : best;
  }, null);
  let discount = null;
  if (cheapestDeal && Number.isFinite(Number(cheapestDeal.savings))) discount = Math.round(Number(cheapestDeal.savings));
  return { price: minimum, discount };
}

function getCurrentUsd(game, cheapData) {
  const bestDeal = Array.isArray(cheapData?.deals) ? cheapData.deals.reduce((best, deal) => {
    const price = Number(deal.price);
    return Number.isFinite(price) && (!best || price < Number(best.price)) ? deal : best;
  }, null) : null;
  const price = bestDeal ? Number(bestDeal.price) : Number(game.cheapest);
  const discount = bestDeal && Number.isFinite(Number(bestDeal.savings)) ? Math.round(Number(bestDeal.savings)) : null;
  return { price: Number.isFinite(price) ? price : null, discount };
}

function closestFestival(tags) {
  const normalizedTags = tags.map(tag => tag.toLowerCase());
  const matches = tagFestivals.filter(entry => entry.keys.some(key =>
    normalizedTags.some(tag => tag.includes(key.toLowerCase()))
  ));
  return matches.length ? nextAnnualEvent(matches.map(entry => entry.event)) : null;
}

function renderGameCard(game, steamResult, cheapResult, spyResult) {
  const steamData = steamResult.status === 'fulfilled' ? steamResult.value : null;
  const cheapData = cheapResult.status === 'fulfilled' ? cheapResult.value : null;
  const spyData = spyResult.status === 'fulfilled' ? spyResult.value : null;
  const appId = game.steamAppID;
  const title = steamData?.name || game.external || 'Игра Steam';
  const releaseDate = steamData?.release_date?.date || '';
  const year = releaseYear(releaseDate);
  const steamPrice = steamData?.price_overview;
  const htmlPrice = steamData?.htmlPrice;
  const rubAmount = getSteamRubPrice(steamData);
  const oldRubAmount = getOriginalRubPrice(steamData);
  const steamDiscount = Number(steamPrice?.discount_percent) || Number(htmlPrice?.discountPercent) || 0;
  const currentDiscount = getCurrentUsd(game, cheapData);
  const history = getCheapSharkHistory(cheapData);
  const tags = getTags(steamData, spyData).slice(0, 10);
  const sale = nextAnnualEvent(seasonalSales);
  const festival = closestFestival(tags);
  const forecast = predictedDiscount(year);
  const forecastPrice = forecast !== null && rubAmount !== null ? formatRub(rubAmount * (1 - forecast / 100)) : '';
  const usdCurrentText = `${formatUsd(currentDiscount.price)}${currentDiscount.discount !== null ? ` (−${currentDiscount.discount}%)` : ''}`;
  const rubCurrentText = `${formatRub(rubAmount)}${rubAmount !== null && steamDiscount ? ` (−${steamDiscount}%)` : ''}`;
  const discountNote = forecast === null
    ? 'Нет года релиза для оценки скидки.'
    : `Ориентир по возрасту игры: до ${forecast}%${forecastPrice ? ` · цена около ${forecastPrice}` : ''}. Это не гарантия будущей цены.`;
  const saleMarkup = sale
    ? `<div class="event"><span>${escapeHtml(sale.name)}</span><strong>${escapeHtml(formatDate(sale.date))} · до ${forecast ?? '—'}%</strong></div>`
    : '<div class="event"><span>Сезонная распродажа</span><strong>Дата уточняется</strong></div>';
  const festivalMarkup = festival
    ? `<div class="event"><span>${escapeHtml(festival.name)}</span><strong>${escapeHtml(formatDate(festival.date))} · до ${forecast ?? '—'}%</strong></div>`
    : `<div class="event"><span>Фестиваль по жанру</span><strong>${tags.length ? 'Подходящий не найден' : 'Теги недоступны'}</strong></div>`;
  const tagMarkup = tags.length
    ? tags.map(tag => `<span class="tag">${escapeHtml(tag)}</span>`).join('')
    : '<span class="tags-empty">Теги пока недоступны</span>';
  const hasDiscount = steamDiscount > 0;
  const discountBadge = hasDiscount ? `<div class="discount-badge">−${steamDiscount}%</div>` : '';
  const oldPriceMarkup = hasDiscount && oldRubAmount !== null ? `<span class="old-price">${escapeHtml(formatRub(oldRubAmount))}</span>` : '';
  const priceDisplay = `${usdCurrentText} / ${rubCurrentText}`;
  const headerImage = steamData?.header_image || coverUrl(appId, 'header');
  const historyValue = history.price === null ? 'Нет данных' : formatUsd(history.price);
  const historyPercent = history.discount === null ? 'процент неизвестен' : `−${history.discount}% от розничной цены CheapShark`;

  gameCard.innerHTML = `
    <div class="card-banner" style="background-image:url('${escapeHtml(headerImage)}')">
      <div class="banner-content">
        <div class="card-kicker">Досье игры</div>
        <h2>${escapeHtml(title)}</h2>
        <div class="release-line">Дата выхода: ${releaseDate ? escapeHtml(releaseDate) : 'нет данных'}</div>
        <div class="tags">${tagMarkup}</div>
      </div>
    </div>
    <div class="card-body">
      <div class="info-grid">
        <div class="metric"><div class="metric-label">Исторический минимум · CheapShark</div><div class="metric-value">${escapeHtml(historyValue)}</div><div class="metric-note">${escapeHtml(historyPercent)} · отдельное значение, не текущая цена</div></div>
        <div class="metric"><div class="metric-label">Ближайшая скидка · прогноз</div><div class="metric-value neutral">${forecast !== null ? `до ${forecast}%` : 'Нет данных'}</div><div class="metric-note">${escapeHtml(discountNote)}</div></div>
      </div>
      <div class="detail-row">
        <section class="detail-box"><h3>Ближайшие события</h3>${saleMarkup}${festivalMarkup}</section>
        <section class="detail-box"><h3>Текущая цена · USD / RUB</h3><div class="metric-value">${escapeHtml(priceDisplay)}</div><div class="metric-note">USD — лучшая текущая цена CheapShark; RUB — цена российского региона Steam.${steamDiscount ? ` Скидка Steam: −${steamDiscount}%.` : ''}</div></section>
      </div>
      <div class="game-purchase">
        <div class="purchase-row">${discountBadge}<div class="price-block">${oldPriceMarkup}<span class="current-price">${escapeHtml(priceDisplay)}</span></div>
          <div class="purchase-actions"><a class="action-button primary" href="https://store.steampowered.com/app/${encodeURIComponent(appId)}/" target="_blank" rel="noopener noreferrer">Открыть в Steam</a></div>
        </div>
      </div>
      <div class="card-actions"><a class="action-button" href="https://steamdb.info/app/${encodeURIComponent(appId)}/" target="_blank" rel="noopener noreferrer">График цен SteamDB ↗</a></div>
      <p class="data-note">Исторический минимум и USD берутся из CheapShark; региональная цена, дата и теги — из Steam с HTML-резервом. Процент исторического минимума показывается только если его отдаёт API.</p>
    </div>`;
}

async function selectGame(game) {
  const token = ++selectedGameToken;
  suggestions.hidden = true;
  searchInput.value = game.external || '';
  showLoading(game.external || '');
  const [steamResult, cheapResult, spyResult] = await Promise.allSettled([
    getSteamDetails(game.steamAppID),
    getCheapSharkDetails(game.gameID),
    getSteamSpyDetails(game.steamAppID)
  ]);
  if (token !== selectedGameToken) return;
  renderGameCard(game, steamResult, cheapResult, spyResult);
}

function startSearch() {
  clearTimeout(debounceTimer);
  const query = searchInput.value.trim();
  if (query.length < 2) {
    if (activeSearchController) activeSearchController.abort();
    suggestions.hidden = true;
    return;
  }
  setSuggestionStatus('Ищу...');
  debounceTimer = setTimeout(() => searchGames(query), 300);
}

renderEventOverview();
searchInput.addEventListener('input', startSearch);
searchButton.addEventListener('click', startSearch);
searchInput.addEventListener('keydown', event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    startSearch();
  }
});
searchInput.addEventListener('focus', () => {
  if (searchInput.value.trim().length >= 2 && suggestions.innerHTML) suggestions.hidden = false;
});
document.addEventListener('click', event => {
  if (!event.target.closest('.search-section')) suggestions.hidden = true;
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') suggestions.hidden = true;
});
