'use strict';

const CHEAPSHARK_API = 'https://www.cheapshark.com/api/1.0';
const ALL_ORIGINS = 'https://api.allorigins.win/get?url=';
const proxyCache = new Map();
const searchInput = document.getElementById('game-search');
const searchButton = document.getElementById('search-button');
const suggestions = document.getElementById('suggestions');
const gameCard = document.getElementById('game-card');

let debounceTimer;
let activeSearchController;
let selectedGameToken = 0;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function formatUsd(value) {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? `$${amount.toFixed(2)}` : 'Нет данных';
}

function formatRub(value) {
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0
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
  setSuggestionStatus('Ищу...');
  try {
    const response = await fetch(`${CHEAPSHARK_API}/games?title=${encodeURIComponent(query)}&limit=8`, {
      signal: activeSearchController.signal
    });
    if (!response.ok) throw new Error(`CheapShark HTTP ${response.status}`);
    const games = await response.json();
    if (searchInput.value.trim() !== query) return;
    renderSuggestions(Array.isArray(games) ? games : []);
  } catch (error) {
    if (error.name !== 'AbortError') setSuggestionStatus('Поиск временно недоступен. Попробуйте ещё раз.');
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
      <span class="suggestion-price">от ${escapeHtml(game.cheapest ? formatUsd(game.cheapest) : 'Цена неизвестна')}</span>
    </button>`).join('');
  suggestions.querySelectorAll('.suggestion-item').forEach((button, index) => {
    button.addEventListener('click', () => selectGame(usableGames[index]));
  });
}

function fetchWithTimeout(url, timeoutMs = 12000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { signal: controller.signal }).then(response => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response;
  }).finally(() => clearTimeout(timeout));
}

async function fetchAllOrigins(targetUrl) {
  if (proxyCache.has(targetUrl)) return proxyCache.get(targetUrl);
  const request = (async () => {
    const response = await fetchWithTimeout(`${ALL_ORIGINS}${encodeURIComponent(targetUrl)}`);
    const wrapper = await response.json();
    if (typeof wrapper.contents !== 'string' || !wrapper.contents.trim()) throw new Error('Пустой ответ AllOrigins');
    return wrapper.contents;
  })();
  proxyCache.set(targetUrl, request);
  try {
    return await request;
  } catch (error) {
    proxyCache.delete(targetUrl);
    throw error;
  }
}

function parseSteamApiPayload(contents, appId) {
  try {
    const result = JSON.parse(contents)?.[appId];
    return result?.success && result.data ? result.data : null;
  } catch (error) {
    return null;
  }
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
    originalDisplay: originalElement?.textContent?.trim() || '',
    discountPercent: Number((discountText.match(/\d+/) || [0])[0]) || 0
  };
}

function steamDataFromHtml(contents, appId) {
  const document = new DOMParser().parseFromString(contents, 'text/html');
  const title = document.querySelector('.apphub_AppName')?.textContent?.trim()
    || document.querySelector('meta[property="og:title"]')?.content?.trim() || '';
  const header = document.querySelector('#gameHeaderImageCtn img')?.src
    || document.querySelector('.game_header_image')?.src
    || document.querySelector('meta[property="og:image"]')?.content || '';
  const releaseDate = document.querySelector('.release_date .date')?.textContent?.trim() || '';
  const tags = [...document.querySelectorAll('a.app_tag')].map(element => element.textContent.trim()).filter(Boolean);
  const prices = parsePriceFromHtml(document);
  if (!title && !header && !releaseDate && !prices && !tags.length) return null;
  return {
    name: title,
    header_image: header || coverUrl(appId, 'header'),
    release_date: { date: releaseDate },
    htmlPrice: prices,
    htmlTags: tags
  };
}

async function getSteamDetails(appId) {
  const apiUrl = `https://store.steampowered.com/api/appdetails?appids=${encodeURIComponent(appId)}&cc=RU&l=russian`;
  const pageUrl = `https://store.steampowered.com/app/${encodeURIComponent(appId)}/?cc=RU&l=russian`;
  const [apiResult, htmlResult] = await Promise.allSettled([
    fetchAllOrigins(apiUrl).then(contents => parseSteamApiPayload(contents, appId)),
    fetchAllOrigins(pageUrl).then(contents => steamDataFromHtml(contents, appId))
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
  const contents = await fetchAllOrigins(endpoint);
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
  { name: 'Весенняя распродажа', month: 3, day: 14 },
  { name: 'Летняя распродажа', month: 6, day: 26 },
  { name: 'Осенняя распродажа', month: 11, day: 25 },
  { name: 'Зимняя распродажа', month: 12, day: 18 }
];

const tagFestivals = [
  { keys: ['horror', 'ужасы', 'survival horror'], event: { name: 'Фестиваль страха', month: 10, day: 27 } },
  { keys: ['racing', 'гонки', 'driving', 'автомобили'], event: { name: 'Фестиваль гонок', month: 5, day: 12 } },
  { keys: ['strategy', 'стратегия', 'turn-based', 'градостроитель'], event: { name: 'Фестиваль стратегий', month: 8, day: 4 } },
  { keys: ['rpg', 'ролевая', 'role-playing'], event: { name: 'Фестиваль RPG', month: 3, day: 10 } },
  { keys: ['puzzle', 'головоломка', 'casual', 'казуальная'], event: { name: 'Фестиваль головоломок', month: 4, day: 24 } },
  { keys: ['simulation', 'симулятор', 'simulator'], event: { name: 'Фестиваль симуляторов', month: 7, day: 21 } },
  { keys: ['action', 'экшен', 'adventure', 'приключение'], event: { name: 'Фестиваль приключений', month: 10, day: 13 } },
  { keys: ['indie', 'инди'], event: { name: 'Фестиваль Next Fest', month: 6, day: 9 } }
];

function closestFestival(tags) {
  const normalizedTags = tags.map(tag => tag.toLowerCase());
  const matches = tagFestivals.filter(entry => entry.keys.some(key =>
    normalizedTags.some(tag => tag.includes(key.toLowerCase()))
  ));
  return matches.length ? nextAnnualEvent(matches.map(entry => entry.event)) : null;
}

function formatDate(date) {
  return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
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
  const currentDiscount = Number(steamPrice?.discount_percent) || Number(htmlPrice?.discountPercent) || 0;
  const predicted = currentDiscount ? null : predictedDiscount(year);
  // cheapestPrice — исторический минимум; cheapest из результатов поиска — только текущая цена предложения.
  const historicalPrice = cheapData?.cheapestPrice;
  const usdPrice = game.cheapest || '';
  const rubPrice = steamPrice && Number.isFinite(Number(steamPrice.final))
    ? formatRub(Number(steamPrice.final) / 100)
    : htmlPrice?.display || 'Нет данных';
  const displayedPrice = `${usdPrice ? formatUsd(usdPrice) : 'Нет данных'} / ${rubPrice}`;
  const oldRubPrice = steamPrice && Number.isFinite(Number(steamPrice.initial))
    ? formatRub(Number(steamPrice.initial) / 100)
    : htmlPrice?.originalDisplay || '';
  const tags = getTags(steamData, spyData).slice(0, 10);
  const sale = nextAnnualEvent(seasonalSales);
  const festival = closestFestival(tags);
  const discountText = currentDiscount ? `${currentDiscount}% сейчас` : predicted !== null ? `до ${predicted}%` : 'Нет прогноза';
  const discountNote = currentDiscount
    ? `Старая цена: ${oldRubPrice || 'не указана'}`
    : predicted !== null ? 'Ориентировочный прогноз по возрасту игры' : 'Не удалось определить дату выхода';
  const saleMarkup = sale
    ? `<div class="event"><span>Ближайшая распродажа</span><strong>${escapeHtml(sale.name)} · ${escapeHtml(formatDate(sale.date))}</strong></div>`
    : '<div class="event"><span>Ближайшая распродажа</span><strong>Дата уточняется</strong></div>';
  const festivalMarkup = festival
    ? `<div class="event"><span>Фестиваль по тегам</span><strong>${escapeHtml(festival.name)} · ${escapeHtml(formatDate(festival.date))}</strong></div>`
    : `<div class="event"><span>Фестиваль по тегам</span><strong>${tags.length ? 'Подходящий фестиваль не найден' : 'Теги недоступны'}</strong></div>`;
  const tagMarkup = tags.length
    ? tags.map(tag => `<span class="tag">${escapeHtml(tag)}</span>`).join('')
    : '<span class="tags-empty">Теги пока недоступны</span>';
  const discountBadge = currentDiscount ? `<div class="discount-badge">-${currentDiscount}%</div>` : '';
  const oldPriceMarkup = currentDiscount && oldRubPrice ? `<span class="old-price">${escapeHtml(oldRubPrice)}</span>` : '';

  gameCard.innerHTML = `
    <div class="card-banner" style="background-image:url('${escapeHtml(steamData?.header_image || coverUrl(appId, 'header'))}')">
      <div class="banner-content">
        <div class="card-kicker">Информация об игре</div>
        <h2>${escapeHtml(title)}</h2>
        <div class="release-line">${releaseDate ? `Дата выхода: ${escapeHtml(releaseDate)}` : 'Дата выхода недоступна'}</div>
        <div class="tags">${tagMarkup}</div>
      </div>
    </div>
    <div class="card-body">
      <div class="info-grid">
        <div class="metric"><div class="metric-label">Исторический минимум · USD</div><div class="metric-value">${escapeHtml(formatUsd(historicalPrice))}</div><div class="metric-note">Минимальная цена CheapShark</div></div>
        <div class="metric"><div class="metric-label">Прогноз ближайшей скидки</div><div class="metric-value neutral">${escapeHtml(discountText)}</div><div class="metric-note">${escapeHtml(discountNote)}</div></div>
      </div>
      <div class="detail-row">
        <section class="detail-box"><h3>Ближайшие события Steam</h3>${saleMarkup}${festivalMarkup}</section>
        <section class="detail-box"><h3>Текущая цена</h3><div class="metric-value">${escapeHtml(displayedPrice)}</div><div class="metric-note">USD / российский регион Steam</div></section>
      </div>
      <div class="game-purchase">
        <div class="purchase-row">${discountBadge}<div class="price-block">${oldPriceMarkup}<span class="current-price">${escapeHtml(displayedPrice)}</span></div>
          <div class="purchase-actions"><a class="action-button primary" href="https://store.steampowered.com/app/${encodeURIComponent(appId)}/" target="_blank" rel="noopener noreferrer">Открыть в Steam</a></div>
        </div>
      </div>
      <div class="card-actions"><a class="action-button" href="https://steamdb.info/app/${encodeURIComponent(appId)}/" target="_blank" rel="noopener noreferrer">График цен SteamDB ↗</a></div>
      <p class="data-note">${historicalPrice ? 'Исторический минимум загружен из CheapShark.' : 'CheapShark не вернул исторический минимум для этой игры.'} Даты и прогноз скидки ориентировочные.</p>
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
