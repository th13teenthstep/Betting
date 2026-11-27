import BackgroundTimer from 'react-native-background-timer';
import {
  fetchMatchDetail,
  fetchMatchOdds,
  isQuotaBlocked,
  isQuotaError,
  isTransientApiError,
} from '../services/thestatsapi';
import { extractBet365Odds } from './oddsMapper';
import {
  deferQueueItem,
  finishQueueItem,
  getNextQueueItem,
  getPendingQueueCount,
  mergeFileOdds,
  updateHt,
  updateOdds,
} from './matchesRepo';

// ---------------------------------------------------------------------------
// Rate limit: TheStatsAPI dakikada 12 istek. Her HTTP cagrisindan once en az
// bu kadar bekleriz (12/dk'nin biraz altinda, ~10.9/dk) — boylece on planda
// kullanicinin tetikledigi diger isteklere de pay kalir.
// ---------------------------------------------------------------------------
const MIN_CALL_GAP_MS = 5500;

/** Hata sonrasi bekleme: her ardisik hatada bu kadar artar, en fazla RETRY_MAX_MS. */
const RETRY_STEP_MS = 5000;
const RETRY_MAX_MS = 60_000;
/** Bu kadar ardisik hatadan (~1 saat) sonra duraklar; kuyruk korunur, uygulama acilinca surer. */
const MAX_CONSECUTIVE_FAILURES = 65;

export interface SyncProgressState {
  active: boolean;
  total: number;
  remaining: number;
  percent: number;
  etaMinutes: number;
}

function idleState(): SyncProgressState {
  return { active: false, total: 0, remaining: 0, percent: 100, etaMinutes: 0 };
}

let sessionTotal = 0;
let currentRemaining = 0;
let running = false;
let lastCallAt = 0;
let stopRequested = false;
let failures = 0;

/** Arka plan servisindeki "Durdur" aksiyonundan cagrilir; bir sonraki loop turunda dongu durur. */
export function requestStop(): void {
  // Dongu calismiyorken isaret kalirsa sonraki oturum tek maçtan sonra dururdu.
  if (running) stopRequested = true;
}

/** Kuyruk dongusu calisiyor mu (hata sonrasi bekleme dahil)? */
export function isDrainRunning(): boolean {
  return running;
}

const listeners = new Set<(state: SyncProgressState) => void>();

function computeState(): SyncProgressState {
  if (!running && currentRemaining === 0) return idleState();

  const total = Math.max(sessionTotal, currentRemaining, 1);
  const done = Math.max(0, total - currentRemaining);
  const percent = Math.min(100, Math.round((done / total) * 100));
  // Kalan her mac en kotu durumda 2 istek (IY + oran) gerektirir.
  const etaMinutes = Math.ceil((currentRemaining * 2 * MIN_CALL_GAP_MS) / 60000);

  return { active: currentRemaining > 0, total, remaining: currentRemaining, percent, etaMinutes };
}

function notify(): void {
  const state = computeState();
  listeners.forEach((l) => l(state));
}

export function subscribeSyncProgress(
  listener: (state: SyncProgressState) => void,
): () => void {
  listeners.add(listener);
  listener(computeState());
  return () => {
    listeners.delete(listener);
  };
}

export function getSyncProgressState(): SyncProgressState {
  return computeState();
}

async function throttle(): Promise<void> {
  const wait = MIN_CALL_GAP_MS - (Date.now() - lastCallAt);
  if (wait > 0) {
    // Duz setTimeout, uygulama arka plana atilinca (ekran kapali/baska uygulama)
    // Android'de calismayi durdurabiliyor; BackgroundTimer bunu RNBA'nin foreground
    // service'i ile birlikte garanti eder.
    await new Promise((resolve) => BackgroundTimer.setTimeout(resolve, wait));
  }
  lastCallAt = Date.now();
}

async function processNext(): Promise<boolean> {
  const item = await getNextQueueItem();
  if (!item) return false;

  let htDone = item.needs_ht === 0;
  let oddsDone = item.needs_odds === 0;
  // Dosya kaynakli maclarda API'yi api_id ile cagiririz, sonucu match_id'ye (DB satirina) yazariz.
  const apiId = item.api_id ?? item.match_id;
  const isFileMatch = item.api_id != null;

  // Aylik kota ya da baglanti sorunu ogenin kabahati degil: finishQueueItem 5. basarisiz
  // denemede ogeyi SILDIGI icin deneme saymadan disari firlatilir, loop() bekler/duraklatir.
  const isOutage = (e: unknown) => isQuotaError(e) || isTransientApiError(e);

  try {
    if (item.needs_ht === 1) {
      await throttle();
      try {
        const detail = await fetchMatchDetail(apiId);
        if (detail) {
          await updateHt(
            item.match_id,
            detail.score.half_time_home ?? null,
            detail.score.half_time_away ?? null,
          );
        }
        // Istek basarili oldu (veri olsun ya da olmasin, orn. 404): tekrar denemeye gerek yok.
        htDone = true;
      } catch (e) {
        if (isOutage(e)) throw e;
        // 5xx gibi bu maca ozgu olabilecek hata: htDone false kalir, sinirli sayida tekrar denenir.
      }
    }

    if (item.needs_odds === 1) {
      await throttle();
      try {
        const odds = await fetchMatchOdds(apiId);
        const bet365 = extractBet365Odds(odds);
        if (isFileMatch) await mergeFileOdds(item.match_id, bet365);
        else await updateOdds(item.match_id, bet365);
        // Bet365 verisi bu mac icin hic yoksa bile (basarili istek, bos veri) "denendi" sayip
        // kuyruktan dusuruyoruz, yoksa sonsuza kadar tekrar denemeye calisirdik. Ama bu SADECE
        // istek basarili olduysa gecerli - asagidaki catch bunu hatalardan ayirir.
        oddsDone = true;
      } catch (e) {
        if (isOutage(e)) throw e; // bkz. yukaridaki not
      }
    }
  } catch (e) {
    // Sona alinir: hep zaman asimina ugrayan tek bir mac digerlerini bekletmesin.
    if (isTransientApiError(e)) await deferQueueItem(item, { htDone, oddsDone });
    throw e;
  }

  await finishQueueItem(item, { htDone, oddsDone });
  return true;
}

/** Oturumu bitirir ve wake lock'u birakir. `remaining`: ekranda gosterilecek kalan sayi. */
function endDrain(remaining: number): void {
  running = false;
  stopRequested = false;
  currentRemaining = remaining;
  if (remaining === 0) sessionTotal = 0;
  notify();
  BackgroundTimer.stop();
}

async function loop(): Promise<void> {
  // Hata sonrasi beklerken "Durdur"a basildiysa yeni istek atmadan cik.
  if (stopRequested) return endDrain(0);

  let processed: boolean;
  try {
    processed = await processNext();
    failures = 0;
  } catch (error) {
    failures++;
    const remaining = await getPendingQueueCount().catch(() => currentRemaining);
    // Baglanti kopmasi vb.: dongu DURMAZ, bekleyip tekrar dener (arka planda ekran acilisi
    // olmayacagi icin durursa kendiliginden hic baslamaz). Kota hatasinda hemen duraklar.
    if (!isQuotaError(error) && failures <= MAX_CONSECUTIVE_FAILURES) {
      const wait = Math.min(failures * RETRY_STEP_MS, RETRY_MAX_MS);
      console.warn(`[Sync] hata, ${wait / 1000} sn sonra tekrar denenecek:`, error);
      currentRemaining = remaining;
      notify();
      BackgroundTimer.setTimeout(loop, wait);
      return;
    }
    console.warn('[Sync] kuyruk duraklatiliyor:', error);
    return endDrain(remaining);
  }

  currentRemaining = await getPendingQueueCount().catch(() => currentRemaining);
  notify();

  if (!processed || currentRemaining === 0 || stopRequested) return endDrain(0);

  BackgroundTimer.setTimeout(loop, 10);
}

/** Kuyruk bos degilse arka plan dolgu islemini (yeniden) baslatir. */
export async function ensureDrainRunning(): Promise<void> {
  currentRemaining = await getPendingQueueCount();
  sessionTotal = Math.max(sessionTotal, currentRemaining);
  notify();

  if (running || currentRemaining === 0) return;
  // Aylik kota bitikse dongu bos yere baslamasin (her ekran acilisi bu fonksiyonu cagirir);
  // kuyruk korunur, kota yenilenince/plan yukselince ilk cagrida devam eder.
  if (isQuotaBlocked()) return;

  running = true;
  failures = 0;
  // `BackgroundTimer.setTimeout` (Android) sadece bir Handler.postDelayed'dir — wake lock
  // tutmaz. Ekran kapanip cihaz Doze'a girince CPU uyur ve bu zamanlayici hic calismaz;
  // dongu ekran acilana/uygulama on plana gelene kadar donmus gorunur. `start()` (ayni
  // kutuphanenin PARTIAL_WAKE_LOCK tutan ayri native metodu) CPU'yu tum oturum boyunca
  // uyanik tutar; `stop()` ile dongu bitince serbest birakilir.
  BackgroundTimer.start();
  notify(); // foreground service denetleyicisi dongunun basladigini ogrensin
  loop();
}
