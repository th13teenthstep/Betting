import axios from 'axios';
import { getCache, setCache } from '../db/apiCacheRepo';
import { trackBackgroundWork } from './backgroundWork';
import type {
  TsaCompetition,
  TsaMatch,
  TsaMatchDetail,
  TsaMatchOdds,
  TsaPaginated,
  TsaSeason,
  TsaStandingRow,
} from '../types/thestatsapi';

const BASE_URL = 'https://api.thestatsapi.com/api';

function getApiKey(): string | undefined {
  try {
    // Expo only inlines EXPO_PUBLIC_* vars into the client bundle at build time.
    return (
      process.env.EXPO_PUBLIC_THESTATSAPI_KEY ?? process.env.THESTATSAPI_KEY
    );
  } catch {
    return undefined;
  }
}

// Timeout YOKTU: sunucu/ag takilirsa istek sonsuza dek bekliyor, ekranlardaki spinner donuyordu.
const client = axios.create({ baseURL: BASE_URL, timeout: 30_000 });

// ---------------------------------------------------------------------------
// Calisma zamaninda degistirilebilir API anahtari (Ayarlar sekmesi)
// ---------------------------------------------------------------------------
// Derleme sirasinda gomulen EXPO_PUBLIC_THESTATSAPI_KEY degistirmek icin yeni APK gerektirir;
// Ayarlar'dan girilen anahtar SQLite'ta saklanir ve bunun yerine kullanilir.
const KEY_CACHE_KEY = 'settings:apiKey';
const QUOTA_CACHE_KEY = 'settings:quota';
let storedKey: string | null = null;
let storedLoaded: Promise<void> | null = null;

function loadStoredKey(): Promise<void> {
  if (!storedLoaded) {
    storedLoaded = getCache<string>(KEY_CACHE_KEY).then((c) => {
      storedKey = c?.data || null;
    });
  }
  return storedLoaded;
}

function effectiveKey(): string | undefined {
  return storedKey ?? getApiKey();
}

client.interceptors.request.use(async (config) => {
  await loadStoredKey();
  const apiKey = effectiveKey();
  if (apiKey) {
    config.headers = config.headers ?? {};
    config.headers.Authorization = `Bearer ${apiKey}`;
  }
  return config;
});

/** Ayarlar ekrani icin: su an kullanilan anahtarin maskeli hali ve kaynagi. */
export async function getApiKeyInfo(): Promise<{ masked: string; source: 'stored' | 'build' | 'none' }> {
  await loadStoredKey();
  const k = effectiveKey();
  if (!k) return { masked: '—', source: 'none' };
  const masked = k.length > 10 ? `${k.slice(0, 5)}…${k.slice(-4)}` : '••••';
  return { masked, source: storedKey ? 'stored' : 'build' };
}

// ---------------------------------------------------------------------------
// Aylik kota gostergesi: HER yanittaki x-monthly-quota-* basliklarindan beslenir (ekstra istek
// atilmaz); arka plan senkronu ya da herhangi bir ekran istek attikca canli guncellenir.
// ---------------------------------------------------------------------------
export interface QuotaInfo {
  limit: number;
  remaining: number;
  /** Kotanin yenilenecegi an (ms epoch), bilinmiyorsa null. */
  resetAt: number | null;
  /** Bu bilginin alindigi an (ms epoch). */
  updatedAt: number;
}

let quotaInfo: QuotaInfo | null = null;
const quotaListeners = new Set<(q: QuotaInfo | null) => void>();
let persistTimer: ReturnType<typeof setTimeout> | null = null;

export function getQuotaInfo(): QuotaInfo | null {
  return quotaInfo;
}

export function subscribeQuota(listener: (q: QuotaInfo | null) => void): () => void {
  quotaListeners.add(listener);
  listener(quotaInfo);
  return () => {
    quotaListeners.delete(listener);
  };
}

/** Son bilinen kotayi (onceki oturumdan) SQLite'tan yukler; bellekte daha yenisi varsa dokunmaz. */
export async function loadStoredQuota(): Promise<QuotaInfo | null> {
  if (!quotaInfo) {
    const c = await getCache<QuotaInfo>(QUOTA_CACHE_KEY);
    if (c?.data && !quotaInfo) {
      quotaInfo = c.data;
      quotaListeners.forEach((l) => l(quotaInfo));
    }
  }
  return quotaInfo;
}

function recordQuota(headers: unknown): void {
  const h = headers as Record<string, unknown> | undefined;
  const limit = Number(h?.['x-monthly-quota-limit']);
  const remaining = Number(h?.['x-monthly-quota-remaining']);
  if (h?.['x-monthly-quota-limit'] == null || h?.['x-monthly-quota-remaining'] == null) return;
  if (!Number.isFinite(limit) || !Number.isFinite(remaining)) return;
  const resetSec = Number(h['x-monthly-quota-reset']);
  quotaInfo = {
    limit,
    remaining,
    resetAt: Number.isFinite(resetSec) && resetSec > 0 ? resetSec * 1000 : null,
    updatedAt: Date.now(),
  };
  quotaListeners.forEach((l) => l(quotaInfo));
  // Her yanitta DB'ye yazmamak icin kisa bir gecikmeyle tek yazim.
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    if (quotaInfo) void setCache(QUOTA_CACHE_KEY, quotaInfo);
  }, 1500);
}

client.interceptors.response.use(
  (res) => {
    recordQuota(res.headers);
    return res;
  },
  (error) => {
    if (axios.isAxiosError(error)) recordQuota(error.response?.headers);
    return Promise.reject(error);
  },
);

/** Kota bilgisini yenilemek icin tek bir hafif istek atar (1 istek kota harcar). */
export async function refreshQuota(): Promise<QuotaInfo | null> {
  quotaBlockedUntil = 0; // elle yenileme: 10 dk'lik fail-fast penceresini beklemeden gercekten sor
  try {
    await apiGet('/football/competitions', { per_page: 1 });
  } catch (e) {
    if (!isQuotaError(e)) throw e; // kota bittiyse baslik yine de kaydedildi
  }
  return quotaInfo;
}

/**
 * Yeni anahtari (1 istekle) dogrular; gecerliyse saklar, kota engelini kaldirir ve kota bilgisini
 * yeni anahtara gore gunceller. Gecersizse firlatir, eski anahtar korunur.
 */
export async function saveApiKey(rawKey: string): Promise<QuotaInfo | null> {
  const key = rawKey.trim();
  if (!key) throw new Error('Anahtar boş olamaz.');
  // Arayuzsuz (interceptor'siz) ayri istek: dogrulama basarisizsa mevcut kota bilgisi bozulmasin.
  let res;
  try {
    res = await axios.get(`${BASE_URL}/football/competitions`, {
      params: { per_page: 1 },
      headers: { Authorization: `Bearer ${key}` },
      timeout: 20_000,
    });
  } catch (e) {
    if (axios.isAxiosError(e) && e.response) {
      const s = e.response.status;
      if (s === 401 || s === 403) throw new Error('Bu anahtar geçersiz (API reddetti).');
      // 429 aylik kota: anahtar GECERLI ama kota dolu — yine de kaydet, kota 0 olarak gorunsun.
      if (!(s === 429 && detectQuotaExhausted(e))) throw new Error(describeApiError(e));
      res = e.response;
    } else {
      throw new Error(describeApiError(e));
    }
  }
  await loadStoredKey();
  storedKey = key;
  await setCache(KEY_CACHE_KEY, key);
  quotaBlockedUntil = 0;
  quotaResetAt = null;
  quotaInfo = null;
  recordQuota(res.headers);
  return quotaInfo;
}

/** Ayarlar'dan girilen anahtari siler; derlemeye gomulu (.env) anahtara doner. */
export async function clearStoredApiKey(): Promise<void> {
  await loadStoredKey();
  storedKey = null;
  await setCache(KEY_CACHE_KEY, '');
  quotaBlockedUntil = 0;
  quotaResetAt = null;
  quotaInfo = null;
  quotaListeners.forEach((l) => l(null));
}

// ---------------------------------------------------------------------------
// Aylik kota (USAGE_LIMIT_EXCEEDED)
// ---------------------------------------------------------------------------
// Dakikalik limit (429 + kisa Retry-After) GECICIDIR: bekleyip tekrar denenir. Aylik kota
// bitince ise ayni 429 doner ama Retry-After ~30 gun'dur; beklemek/tekrar denemek anlamsiz
// ve eskiden her istek 30sn x 2 bekleyip spinner'i dakikalarca donduruyordu, arka plan kuyrugu da
// bosuna deneme harciyordu. Burada bu durum taninir ve tum istekler aninda hata verir.
/** Kota bitince ag'a tekrar bakmadan once beklenen sure (plan yukseltilmis olabilir). */
const QUOTA_RECHECK_MS = 10 * 60 * 1000;
let quotaBlockedUntil = 0;
let quotaResetAt: number | null = null;

export class QuotaExceededError extends Error {
  constructor(public readonly resetAt: number | null) {
    super(quotaMessage(resetAt));
    this.name = 'QuotaExceededError';
  }
}

function quotaMessage(resetAt: number | null): string {
  const when = resetAt
    ? new Date(resetAt).toLocaleDateString('tr-TR', { day: 'numeric', month: 'long' })
    : null;
  return `TheStatsAPI aylık istek kotası doldu${when ? ` (${when} tarihinde yenilenir)` : ''}. Plan yükseltilmeden yeni veri alınamaz.`;
}

export function isQuotaError(error: unknown): error is QuotaExceededError {
  return error instanceof QuotaExceededError;
}

/** Kota bitmisse (ve henuz yeniden kontrol zamani gelmediyse) true: yeni istek atmaya degmez. */
export function isQuotaBlocked(): boolean {
  return Date.now() < quotaBlockedUntil;
}

function detectQuotaExhausted(error: unknown): QuotaExceededError | null {
  if (!axios.isAxiosError(error) || error.response?.status !== 429) return null;
  const headers = error.response.headers as Record<string, unknown> | undefined;
  const code = (error.response.data as { error?: { code?: string } } | undefined)?.error?.code;
  const remaining = headers?.['x-monthly-quota-remaining'];
  if (code !== 'USAGE_LIMIT_EXCEEDED' && !(remaining != null && Number(remaining) === 0)) return null;
  const resetSec = Number(headers?.['x-monthly-quota-reset']);
  return new QuotaExceededError(Number.isFinite(resetSec) && resetSec > 0 ? resetSec * 1000 : null);
}

function logApiError(context: string, error: unknown): void {
  if (axios.isAxiosError(error)) {
    const code = error.response?.data?.error?.code ?? error.response?.status;
    console.warn(`[TheStatsAPI] ${context} hatasi: ${code} – ${error.message}`);
  } else {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[TheStatsAPI] ${context} hatasi: ${message}`);
  }
}

/** Baglanti yok, zaman asimi ya da dakikalik istek siniri: biraz sonra tekrar denenmeli. */
export function isTransientApiError(error: unknown): boolean {
  return axios.isAxiosError(error) && (!error.response || error.response.status === 429);
}

const RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 60_000];

/**
 * Gecici hatada (bkz. isTransientApiError) bekleyip tekrar dener; boylece arka planda kisa bir
 * baglanti kopmasi uzun bir yuklemeyi bitirmez. `cancelled` true ise beklemeden vazgecer.
 */
export async function retryTransient<T>(
  work: () => Promise<T>,
  cancelled: () => boolean = () => false,
): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await work();
    } catch (error) {
      if (!isTransientApiError(error) || i >= RETRY_DELAYS_MS.length || cancelled()) throw error;
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[i]));
      if (cancelled()) throw error;
    }
  }
}

/**
 * Hatayi YUTMAYAN genel GET (kullaniciya sebebi gostermek isteyen ekranlar icin).
 * 429 (dakikada 12 istek siniri) alirsa Retry-After kadar bekleyip en fazla 2 kez tekrar dener.
 */
export async function apiGet<T>(url: string, params?: Record<string, unknown>): Promise<T> {
  if (isQuotaBlocked()) throw new QuotaExceededError(quotaResetAt);
  return trackBackgroundWork(() => requestWithRetry<T>(url, params));
}

async function requestWithRetry<T>(url: string, params?: Record<string, unknown>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await client.get<T>(url, { params });
      return response.data;
    } catch (error) {
      const quota = detectQuotaExhausted(error);
      if (quota) {
        quotaResetAt = quota.resetAt;
        quotaBlockedUntil = Date.now() + QUOTA_RECHECK_MS;
        console.warn('[TheStatsAPI] Aylik kota doldu; istekler duraklatildi.');
        throw quota;
      }
      if (attempt < 2 && axios.isAxiosError(error) && error.response?.status === 429) {
        const retryAfter = Number(error.response.headers['retry-after']) || 6;
        await new Promise((resolve) => setTimeout(resolve, Math.min(retryAfter, 30) * 1000));
        continue;
      }
      throw error;
    }
  }
}

/** Ekranda gosterilecek kisa hata aciklamasi. */
export function describeApiError(error: unknown): string {
  if (isQuotaError(error)) return error.message;
  if (axios.isAxiosError(error)) {
    if (!error.response) {
      return error.code === 'ECONNABORTED'
        ? 'Sunucu zamanında yanıt vermedi (zaman aşımı).'
        : 'İnternet bağlantısı yok ya da sunucuya ulaşılamadı.';
    }
    const status = error.response.status;
    if (status === 401 || status === 403) {
      return `API anahtarı geçersiz ya da yetkisiz (HTTP ${status}).`;
    }
    if (status === 429) return 'API istek sınırına takıldı, biraz bekleyip tekrar deneyin.';
    return `API hatası (HTTP ${status}).`;
  }
  return error instanceof Error ? error.message : String(error);
}

export async function fetchCompetitions(params?: {
  country?: string;
  type?: 'league' | 'cup' | 'tournament';
  search?: string;
}): Promise<TsaCompetition[]> {
  try {
    const response = await client.get<TsaPaginated<TsaCompetition>>(
      '/football/competitions',
      { params },
    );
    return response.data.data;
  } catch (error) {
    logApiError('competitions', error);
    return [];
  }
}

export async function fetchSeasons(competitionId: string): Promise<TsaSeason[]> {
  try {
    // apiGet: 429'da retry eder (bkz. fetchMatches'teki not) — resolveSeasonId uzerinden
    // syncFileLeagueGap'in de ilk adimi, retry'siz 429 orada da sessiz "bosluk yok" sanilmasina
    // yol aciyordu.
    const data = await apiGet<TsaPaginated<TsaSeason>>(
      `/football/competitions/${competitionId}/seasons`,
    );
    return data.data;
  } catch (error) {
    logApiError('seasons', error);
    return [];
  }
}

export async function fetchStandings(
  competitionId: string,
  seasonId: string,
): Promise<TsaStandingRow[]> {
  try {
    const response = await client.get<{ data: TsaStandingRow[] }>(
      `/football/competitions/${competitionId}/seasons/${seasonId}/standings`,
    );
    return response.data.data;
  } catch (error) {
    logApiError('standings', error);
    return [];
  }
}

export interface FetchMatchesParams {
  competitionId?: string;
  seasonId?: string;
  teamId?: string;
  dateFrom?: string; // YYYY-MM-DD
  dateTo?: string; // YYYY-MM-DD
  status?: 'scheduled' | 'live' | 'finished' | 'postponed' | 'cancelled';
  matchday?: number;
  page?: number;
  perPage?: number;
  sort?: '-utc_date' | 'utc_date';
}

export async function fetchMatches(
  params: FetchMatchesParams = {},
): Promise<TsaMatch[]> {
  try {
    // apiGet (429'da Retry-After kadar bekleyip tekrar dener) kullanilir, duz client.get
    // DEGIL: arka plan drain dongusu rate limitin cogunu surekli tukettigi icin bu cagri
    // sik sik 429 aliyordu; eskiden burada retry olmadigindan 429 sessizce []'e donusuyor,
    // syncFileLeagueGap/syncFixturesIntoDb bunu "yeni mac yok" sanip o turu atliyordu —
    // sonuc: son haftalarin maclari DB'ye hic girmiyor, 1/2-2/1 rozeti onlari sayamiyordu.
    const data = await apiGet<TsaPaginated<TsaMatch>>('/football/matches', {
      competition_id: params.competitionId,
      season_id: params.seasonId,
      team_id: params.teamId,
      date_from: params.dateFrom,
      date_to: params.dateTo,
      status: params.status,
      matchday: params.matchday,
      page: params.page,
      per_page: params.perPage,
      sort: params.sort,
    });
    return data.data;
  } catch (error) {
    logApiError('matches', error);
    return [];
  }
}

/**
 * Liste endpoinden farkli olarak devre arasi (IY) skorunu icerir.
 * 404 = bu mac icin gercekten veri yok (kalici, tekrar denemeye gerek yok).
 * Diger hatalar (ag kopmasi, 429, 5xx gibi gecici olanlar) FIRLATILIR; cagiran
 * (syncEngine) bunu "veri yok" ile karistirmasin, kuyrukta tekrar denesin.
 */
export async function fetchMatchDetail(matchId: string): Promise<TsaMatchDetail | null> {
  try {
    const data = await apiGet<{ data: TsaMatchDetail }>(`/football/matches/${matchId}`);
    return data.data;
  } catch (error) {
    if (axios.isAxiosError(error) && error.response?.status === 404) return null;
    logApiError('match detail', error);
    throw error;
  }
}

/** fetchMatchDetail ile ayni kurallar (404 = gercekten yok, digerleri gecici hata olarak firlatilir). */
export async function fetchMatchOdds(matchId: string): Promise<TsaMatchOdds | null> {
  try {
    const data = await apiGet<{ data: TsaMatchOdds }>(`/football/matches/${matchId}/odds`);
    return data.data;
  } catch (error) {
    if (axios.isAxiosError(error) && error.response?.status === 404) return null;
    logApiError('match odds', error);
    throw error;
  }
}
