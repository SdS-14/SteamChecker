'use strict';

const CHEAPSHARK_API = 'https://www.cheapshark.com/api/1.0';
const proxyCache = new Map();
const searchInput = document.getElementById('game-search');
const suggestions = document.getElementById('suggestions');
const gameCard = document.getElementById('game-card');
const welcome = document.getElementById('welcome');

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
  return Number.isFinite(amount) ? `$${amount.toFixed(2)}` : 'Нет данных';
}

function formatRub(value) {
  const amount = Number(value);
  return Number.isFinite(amount)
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
    const url = `${CHEAPSHARK_API}/games?title=${encodeURIComponent(query)}&limit=8`;
    const response = await fetch(url, { signal: activeSearchController.signal });
    if (!response.ok) throw new Error('Не удалось получить результаты');
    const games = await response.json();
    if (searchInput.value.trim() !== query) return;
    renderSuggestions(Array.isArray(games) ? games : []);
  } catch (error) {
    if (error.name === 'AbortError') return;
    setSuggestionStatus('Поиск временно недоступен. Попробуйте ещё раз.');
  }
}

function renderSuggestions(games) {
  const usableGames = games.filter(game => game.steamAppID);
  if (!usableGames.length) {
    setSuggestionStatus(games.length ? 'Для этих результатов Steam ID не найден.' : 'Игр не найдено. Проверьте название.');
    return;
  }
  suggestions.innerHTML = usableGames.map((game, index) => {
    const title = escapeHtml(game.external);
    const appId = escapeHtml(game.steamAppID);
    const price = game.cheapest ? formatUsd(game.cheapest) : 'Цена неизвестна';
    return `<button class="suggestion-item" type="button" role="option" data-index="${index}">
      <img src="${coverUrl(appId)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">
      <span class="suggestion-name">${title}</span><span class="suggestion-price">от ${escapeHtml(price)}</span>
    </button>`;
  }).join('');
  suggestions.querySelectorAll('.suggestion-item').forEach((button, index) => {
    button.addEventListener('click', () => selectGame(usableGames[index]));
  });
}

function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).then(response => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response;
  }).finally(() => clearTimeout(timeout));
}

function proxyUrls(targetUrl) {
  const encoded = encodeURIComponent(targetUrl);
  return [
    `https://api.allorigins.win/raw?url=${encoded}`,
    `https://api.codetabs.com/v1/proxy?quest=${encoded}`,
    `https://corsproxy.io/?url=${encoded}`,
    `https://corsproxy.org/?${encoded}`
  ];
}

function isValidProxyPayload(targetUrl, payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const steamMatch = targetUrl.match(/appids=(\d+)/);
  if (steamMatch) return Boolean(payload[steamMatch[1]]?.success && payload[steamMatch[1]]?.data);
  if (targetUrl.includes('steamspy.com')) {
    return Boolean(payload.appid || payload.name || payload.tags);
  }
  return true;
}

async function fetchProxied(targetUrl) {
  if (proxyCache.has(targetUrl)) return proxyCache.get(targetUrl);
  const request = Promise.any(proxyUrls(targetUrl).map(async proxyUrl => {
    const response = await fetchWithTimeout(proxyUrl, {}, 12000);
    const payload = await response.json();
    if (!isValidProxyPayload(targetUrl, payload)) throw new Error('Прокси вернул некорректные данные');
    return payload;
  }));
  proxyCache.set(targetUrl, request);
  try {
    return await request;
  } catch (error) {
    proxyCache.delete(targetUrl);
    throw error;
  }
}

function getSteamDetails(appId) {
  const endpoint = `https://store.steampowered.com/api/appdetails?appids=${encodeURIComponent(appId)}&cc=ru&l=russian`;
  return fetchProxied(endpoint).then(payload => {
    const result = payload?.[appId];
    if (!result?.success || !result.data) throw new Error('Steam не вернул данные игры');
    return result.data;
  });
}

function getCheapSharkDetails(gameId) {
  return fetch(`${CHEAPSHARK_API}/games?id=${encodeURIComponent(gameId)}`).then(response => {
    if (!response.ok) throw new Error(`CheapShark HTTP ${response.status}`);
    return response.json();
  });
}

function getSteamSpyDetails(appId) {
  const endpoint = `https://steamspy.com/api.php?request=appdetails&appid=${encodeURIComponent(appId)}`;
  return fetchProxied(endpoint);
}

function releaseYear(releaseDate) {
  if (!releaseDate) return null;
  const match = String(releaseDate).match(/(?:19|20)\d{2}/);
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
  const candidates = [];
  for (let year = now.getFullYear(); year <= now.getFullYear() + 1; year += 1) {
    for (const event of events) {
      let date = localDate(year, event.month, event.day);
      if (event.month === 1 && now.getMonth() >= 10) date = localDate(year + 1, event.month, event.day);
      if (date >= new Date(now.getFullYear(), now.getMonth(), now.getDate())) {
        candidates.push({ ...event, date });
      }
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
  const events = matches.map(entry => entry.event);
  return events.length ? nextAnnualEvent(events) : null;
}

function formatDate(date) {
  return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
}

function getTags(steamSpyData) {
  const raw = steamSpyData?.tags;
  if (Array.isArray(raw)) return raw.map(tag => typeof tag === 'string' ? tag : tag.name).filter(Boolean);
  return raw && typeof raw === 'object' ? Object.keys(raw).slice(0, 12) : [];
}

function showLoading(title) {
  welcome.hidden = true;
  gameCard.hidden = false;
  gameCard.innerHTML = `<div class="loading-state"><div class="loading-spinner"></div>Загружаем данные об игре «${escapeHtml(title)}»...</div>`;
}

function renderGameCard(game, steamResult, cheapResult, spyResult) {
  const steamData = steamResult.status === 'fulfilled' ? steamResult.value : null;
  const cheapData = cheapResult.status === 'fulfilled' ? cheapResult.value : null;
  const spyData = spyResult.status === 'fulfilled' ? spyResult.value : null;
  const steamPrice = steamData?.price_overview;
  const originalTitle = steamData?.name || game.external || 'Игра Steam';
  const appId = game.steamAppID;
  const heroImage = steamData?.header_image || coverUrl(appId, 'header');
  const releaseDate = steamData?.release_date?.date || '';
  const year = releaseYear(releaseDate);
  const currentDiscount = Number(steamPrice?.discount_percent) || 0;
  const predicted = !currentDiscount ? predictedDiscount(year) : null;
  const historicalPrice = cheapData?.cheapestPrice || cheapData?.cheapest || game.cheapest;
  const tags = getTags(spyData).slice(0, 10);
  const sale = nextAnnualEvent(seasonalSales);
  const festival = closestFestival(tags);
  const priceText = steamPrice ? formatRub(steamPrice.final / 100) : 'Нет данных';
  const discountText = currentDiscount
    ? `${currentDiscount}% сейчас`
    : predicted !== null ? `до ${predicted}%` : 'Нет прогноза';
  const discountNote = currentDiscount
    ? `Цена без скидки: ${formatRub(steamPrice.initial / 100)}`
    : predicted !== null ? 'Ориентировочный прогноз по возрасту игры' : 'Не удалось определить дату выхода';
  const saleMarkup = sale
    ? `<div class="event"><span>Ближайшая сезонная</span><strong>${escapeHtml(sale.name)} · ${escapeHtml(formatDate(sale.date))}</strong></div>`
    : '<div class="event"><span>Сезонная распродажа</span><strong>Дата уточняется</strong></div>';
  const festivalMarkup = festival
    ? `<div class="event"><span>Фестиваль по тегам</span><strong>${escapeHtml(festival.name)} · ${escapeHtml(formatDate(festival.date))}</strong></div>`
    : `<div class="event"><span>Фестиваль по тегам</span><strong>${tags.length ? 'Подходящий фестиваль не найден' : 'Теги недоступны'}</strong></div>`;
  const tagMarkup = tags.length
    ? tags.map(tag => `<span class="tag">${escapeHtml(tag)}</span>`).join('')
    : '<span class="tags-empty">Теги пока недоступны</span>';
  const missingSources = [
    !steamData && 'данные Steam', !cheapData && 'исторический минимум', !spyData && 'теги SteamSpy'
  ].filter(Boolean);
  const errorNote = missingSources.length ? `Часть данных не загрузилась: ${missingSources.join(', ')}. Ссылки на магазины доступны ниже.` : 'Даты фестивалей и сезонных распродаж ориентировочные; расписание может измениться.';

  gameCard.innerHTML = `
    <div class="card-banner" style="background-image:url('${escapeHtml(heroImage)}')">
      <div class="banner-content"><div class="card-kicker">Информация об игре</div><h2>${escapeHtml(originalTitle)}</h2><div class="release-line">${releaseDate ? `Дата выхода: ${escapeHtml(releaseDate)}` : 'Дата выхода недоступна'}</div></div>
    </div>
    <div class="card-body">
      <div class="metrics">
        <div class="metric"><div class="metric-label">Цена в Steam · RU</div><div class="metric-value">${escapeHtml(priceText)}</div><div class="metric-note">${steamPrice ? 'Текущая цена в российском регионе' : 'Steam API не вернул цену'}</div></div>
        <div class="metric"><div class="metric-label">Исторический минимум</div><div class="metric-value">${escapeHtml(formatUsd(historicalPrice))}</div><div class="metric-note">Минимальная цена CheapShark, USD</div></div>
        <div class="metric"><div class="metric-label">Скидка</div><div class="metric-value neutral">${escapeHtml(discountText)}</div><div class="metric-note">${escapeHtml(discountNote)}</div></div>
      </div>
      <div class="detail-row">
        <section class="detail-box"><h3>Календарь скидок</h3>${saleMarkup}${festivalMarkup}</section>
        <section class="detail-box"><h3>Теги SteamSpy</h3><div class="tags">${tagMarkup}</div></section>
      </div>
      <div class="card-actions">
        <a class="action-button primary" href="https://store.steampowered.com/app/${encodeURIComponent(appId)}/" target="_blank" rel="noopener noreferrer">Открыть в Steam ↗</a>
        <a class="action-button" href="https://steamdb.info/app/${encodeURIComponent(appId)}/" target="_blank" rel="noopener noreferrer">График цен SteamDB ↗</a>
      </div>
      <p class="data-note">${escapeHtml(errorNote)}</p>
    </div>`;
}

async function selectGame(game) {
  const token = ++selectedGameToken;
  suggestions.hidden = true;
  searchInput.value = game.external || '';
  showLoading(game.external || 'игра');
  const appId = game.steamAppID;
  const [steamResult, cheapResult, spyResult] = await Promise.allSettled([
    getSteamDetails(appId),
    getCheapSharkDetails(game.gameID),
    getSteamSpyDetails(appId)
  ]);
  if (token !== selectedGameToken) return;
  renderGameCard(game, steamResult, cheapResult, spyResult);
}

searchInput.addEventListener('input', () => {
  clearTimeout(debounceTimer);
  const query = searchInput.value.trim();
  if (query.length < 2) {
    if (activeSearchController) activeSearchController.abort();
    suggestions.hidden = true;
    return;
  }
  setSuggestionStatus('Ищу...');
  debounceTimer = setTimeout(() => searchGames(query), 300);
});

searchInput.addEventListener('focus', () => {
  if (searchInput.value.trim().length >= 2 && suggestions.innerHTML) suggestions.hidden = false;
});

document.addEventListener('click', event => {
  if (!event.target.closest('.search-wrap')) suggestions.hidden = true;
});

document.addEventListener('keydown', event => {
  if (event.key === 'Escape') suggestions.hidden = true;
});
'use strict';

const CHEAPSHARK_API = 'https://www.cheapshark.com/api/1.0';
const proxyCache = new Map();
const searchInput = document.getElementById('game-search');
const suggestions = document.getElementById('suggestions');
const gameCard = document.getElementById('game-card');
const welcome = document.getElementById('welcome');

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
  return Number.isFinite(amount) ? `$${amount.toFixed(2)}` : 'Нет данных';
}

function formatRub(value) {
  const amount = Number(value);
  return Number.isFinite(amount)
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
    const url = `${CHEAPSHARK_API}/games?title=${encodeURIComponent(query)}&limit=8`;
    const response = await fetch(url, { signal: activeSearchController.signal });
    if (!response.ok) throw new Error('Не удалось получить результаты');
    const games = await response.json();
    if (searchInput.value.trim() !== query) return;
    renderSuggestions(Array.isArray(games) ? games : []);
  } catch (error) {
    if (error.name === 'AbortError') return;
    setSuggestionStatus('Поиск временно недоступен. Попробуйте ещё раз.');
  }
}

function renderSuggestions(games) {
  const usableGames = games.filter(game => game.steamAppID);
  if (!usableGames.length) {
    setSuggestionStatus(games.length ? 'Для этих результатов Steam ID не найден.' : 'Игр не найдено. Проверьте название.');
    return;
  }
  suggestions.innerHTML = usableGames.map((game, index) => {
    const title = escapeHtml(game.external);
    const appId = escapeHtml(game.steamAppID);
    const price = game.cheapest ? formatUsd(game.cheapest) : 'Цена неизвестна';
    return `<button class="suggestion-item" type="button" role="option" data-index="${index}">
      <img src="${coverUrl(appId)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">
      <span class="suggestion-name">${title}</span><span class="suggestion-price">от ${escapeHtml(price)}</span>
    </button>`;
  }).join('');
  suggestions.querySelectorAll('.suggestion-item').forEach((button, index) => {
    button.addEventListener('click', () => selectGame(usableGames[index]));
  });
}

function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).then(response => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response;
  }).finally(() => clearTimeout(timeout));
}

function proxyUrls(targetUrl) {
  const encoded = encodeURIComponent(targetUrl);
  return [
    `https://api.allorigins.win/raw?url=${encoded}`,
    `https://api.codetabs.com/v1/proxy?quest=${encoded}`,
    `https://corsproxy.io/?url=${encoded}`,
    `https://corsproxy.org/?${targetUrl}`
  ];
}

async function fetchProxied(targetUrl) {
  if (proxyCache.has(targetUrl)) return proxyCache.get(targetUrl);
  const request = Promise.any(proxyUrls(targetUrl).map(async proxyUrl => {
    const response = await fetchWithTimeout(proxyUrl, {}, 12000);
    return response.json();
  }));
  proxyCache.set(targetUrl, request);
  try {
    return await request;
  } catch (error) {
    proxyCache.delete(targetUrl);
    throw error;
  }
}

function getSteamDetails(appId) {
  const endpoint = `https://store.steampowered.com/api/appdetails?appids=${encodeURIComponent(appId)}&cc=ru&l=russian`;
  return fetchProxied(endpoint).then(payload => {
    const result = payload?.[appId];
    if (!result?.success || !result.data) throw new Error('Steam не вернул данные игры');
    return result.data;
  });
}

function getCheapSharkDetails(gameId) {
  return fetch(`${CHEAPSHARK_API}/games?id=${encodeURIComponent(gameId)}`).then(response => {
    if (!response.ok) throw new Error(`CheapShark HTTP ${response.status}`);
    return response.json();
  });
}

function getSteamSpyDetails(appId) {
  const endpoint = `https://steamspy.com/api.php?request=appdetails&appid=${encodeURIComponent(appId)}`;
  return fetchProxied(endpoint);
}

function releaseYear(releaseDate) {
  if (!releaseDate) return null;
  const match = String(releaseDate).match(/(?:19|20)\d{2}/);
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
  const candidates = [];
  for (let year = now.getFullYear(); year <= now.getFullYear() + 1; year += 1) {
    for (const event of events) {
      let date = localDate(year, event.month, event.day);
      if (event.month === 1 && now.getMonth() >= 10) date = localDate(year + 1, event.month, event.day);
      if (date >= new Date(now.getFullYear(), now.getMonth(), now.getDate())) {
        candidates.push({ ...event, date });
      }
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
  const events = matches.map(entry => entry.event);
  return events.length ? nextAnnualEvent(events) : null;
}

function formatDate(date) {
  return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
}

function getTags(steamSpyData) {
  const raw = steamSpyData?.tags;
  if (Array.isArray(raw)) return raw.map(tag => typeof tag === 'string' ? tag : tag.name).filter(Boolean);
  return raw && typeof raw === 'object' ? Object.keys(raw).slice(0, 12) : [];
}

function showLoading(title) {
  welcome.hidden = true;
  gameCard.hidden = false;
  gameCard.innerHTML = `<div class="loading-state"><div class="loading-spinner"></div>Загружаем данные об игре «${escapeHtml(title)}»...</div>`;
}

function renderGameCard(game, steamResult, cheapResult, spyResult) {
  const steamData = steamResult.status === 'fulfilled' ? steamResult.value : null;
  const cheapData = cheapResult.status === 'fulfilled' ? cheapResult.value : null;
  const spyData = spyResult.status === 'fulfilled' ? spyResult.value : null;
  const steamPrice = steamData?.price_overview;
  const originalTitle = steamData?.name || game.external || 'Игра Steam';
  const appId = game.steamAppID;
  const heroImage = steamData?.header_image || coverUrl(appId, 'header');
  const releaseDate = steamData?.release_date?.date || '';
  const year = releaseYear(releaseDate);
  const currentDiscount = Number(steamPrice?.discount_percent) || 0;
  const predicted = !currentDiscount ? predictedDiscount(year) : null;
  const historicalPrice = cheapData?.cheapestPrice || cheapData?.cheapest || game.cheapest;
  const tags = getTags(spyData).slice(0, 10);
  const sale = nextAnnualEvent(seasonalSales);
  const festival = closestFestival(tags);
  const priceText = steamPrice ? formatRub(steamPrice.final / 100) : 'Нет данных';
  const discountText = currentDiscount
    ? `${currentDiscount}% сейчас`
    : predicted !== null ? `до ${predicted}%` : 'Нет прогноза';
  const discountNote = currentDiscount
    ? `Цена без скидки: ${formatRub(steamPrice.initial / 100)}`
    : predicted !== null ? 'Ориентировочный прогноз по возрасту игры' : 'Не удалось определить дату выхода';
  const saleMarkup = sale
    ? `<div class="event"><span>Ближайшая сезонная</span><strong>${escapeHtml(sale.name)} · ${escapeHtml(formatDate(sale.date))}</strong></div>`
    : '<div class="event"><span>Сезонная распродажа</span><strong>Дата уточняется</strong></div>';
  const festivalMarkup = festival
    ? `<div class="event"><span>Фестиваль по тегам</span><strong>${escapeHtml(festival.name)} · ${escapeHtml(formatDate(festival.date))}</strong></div>`
    : `<div class="event"><span>Фестиваль по тегам</span><strong>${tags.length ? 'Подходящий фестиваль не найден' : 'Теги недоступны'}</strong></div>`;
  const tagMarkup = tags.length
    ? tags.map(tag => `<span class="tag">${escapeHtml(tag)}</span>`).join('')
    : '<span class="tags-empty">Теги пока недоступны</span>';
  const missingSources = [
    !steamData && 'данные Steam', !cheapData && 'исторический минимум', !spyData && 'теги SteamSpy'
  ].filter(Boolean);
  const errorNote = missingSources.length ? `Часть данных не загрузилась: ${missingSources.join(', ')}. Ссылки на магазины доступны ниже.` : 'Даты фестивалей и сезонных распродаж ориентировочные; расписание может измениться.';

  gameCard.innerHTML = `
    <div class="card-banner" style="background-image:url('${escapeHtml(heroImage)}')">
      <div class="banner-content"><div class="card-kicker">Информация об игре</div><h2>${escapeHtml(originalTitle)}</h2><div class="release-line">${releaseDate ? `Дата выхода: ${escapeHtml(releaseDate)}` : 'Дата выхода недоступна'}</div></div>
    </div>
    <div class="card-body">
      <div class="metrics">
        <div class="metric"><div class="metric-label">Цена в Steam · RU</div><div class="metric-value">${escapeHtml(priceText)}</div><div class="metric-note">${steamPrice ? 'Текущая цена в российском регионе' : 'Steam API не вернул цену'}</div></div>
        <div class="metric"><div class="metric-label">Исторический минимум</div><div class="metric-value">${escapeHtml(formatUsd(historicalPrice))}</div><div class="metric-note">Минимальная цена CheapShark, USD</div></div>
        <div class="metric"><div class="metric-label">Скидка</div><div class="metric-value neutral">${escapeHtml(discountText)}</div><div class="metric-note">${escapeHtml(discountNote)}</div></div>
      </div>
      <div class="detail-row">
        <section class="detail-box"><h3>Календарь скидок</h3>${saleMarkup}${festivalMarkup}</section>
        <section class="detail-box"><h3>Теги SteamSpy</h3><div class="tags">${tagMarkup}</div></section>
      </div>
      <div class="card-actions">
        <a class="action-button primary" href="https://store.steampowered.com/app/${encodeURIComponent(appId)}/" target="_blank" rel="noopener noreferrer">Открыть в Steam ↗</a>
        <a class="action-button" href="https://steamdb.info/app/${encodeURIComponent(appId)}/" target="_blank" rel="noopener noreferrer">График цен SteamDB ↗</a>
      </div>
      <p class="data-note">${escapeHtml(errorNote)}</p>
    </div>`;
}

async function selectGame(game) {
  const token = ++selectedGameToken;
  suggestions.hidden = true;
  searchInput.value = game.external || '';
  showLoading(game.external || 'игра');
  const appId = game.steamAppID;
  const [steamResult, cheapResult, spyResult] = await Promise.allSettled([
    getSteamDetails(appId),
    getCheapSharkDetails(game.gameID),
    getSteamSpyDetails(appId)
  ]);
  if (token !== selectedGameToken) return;
  renderGameCard(game, steamResult, cheapResult, spyResult);
}

searchInput.addEventListener('input', () => {
  clearTimeout(debounceTimer);
  const query = searchInput.value.trim();
  if (query.length < 2) {
    if (activeSearchController) activeSearchController.abort();
    suggestions.hidden = true;
    return;
  }
  setSuggestionStatus('Ищу...');
  debounceTimer = setTimeout(() => searchGames(query), 300);
});

searchInput.addEventListener('focus', () => {
  if (searchInput.value.trim().length >= 2 && suggestions.innerHTML) suggestions.hidden = false;
});

document.addEventListener('click', event => {
  if (!event.target.closest('.search-wrap')) suggestions.hidden = true;
});

document.addEventListener('keydown', event => {
  if (event.key === 'Escape') suggestions.hidden = true;
});
