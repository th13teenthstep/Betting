import { AppState, type AppStateStatus } from 'react-native';
import BackgroundService from 'react-native-background-actions';
import * as Notifications from 'expo-notifications';
import {
  ensureDrainRunning,
  getSyncProgressState,
  isDrainRunning,
  requestStop,
  subscribeSyncProgress,
} from '../db/syncEngine';
import { formatEta } from '../components/SyncProgressBar';
import { hasBackgroundWork, subscribeBackgroundWork } from './backgroundWork';

// ---------------------------------------------------------------------------
// Arka planda yukleme
// ---------------------------------------------------------------------------
// Android, on planda olmayan uygulamada JS zamanlayicilarini durdurur ve bir sure sonra sureci
// dondurur. Yuklemenin surmesi icin foreground service (kalici bildirim) calisiyor olmali.
// Servis uygulama arka plana atilinca degil, YUKLEME BASLAR BASLAMAZ (ekran acikken) baslatilir
// ve yukleme bitene kadar acik kalir:
//  - arka plan kuyrugu (IY + oran),
//  - her API istegi ve istekler arasinda bekleyen donguler (bkz. backgroundWork.ts).
// Bildirim Android 12+'da kisa isler icin gosterilmez (sistem ~10 sn geciktirir).

/** Is kalmadiktan sonra servisi kapatmadan once beklenen sure. */
const IDLE_STOP_MS = 4000;
/**
 * "Durdur" bildirimi arka plana gectikten bu kadar sonra gonderilir: expo-notifications ilk
 * anlarda uygulamayi hala on planda sayip bildirimi hic gostermiyor.
 */
const STOP_NOTICE_DELAY_MS = 1500;
const STOP_CATEGORY = 'sync-controls';

const OPTIONS = {
  taskName: 'BettingSync',
  taskTitle: 'Betting – veri yükleniyor',
  taskDesc: 'İY ve oran verileri yükleniyor…',
  taskIcon: { name: 'ic_launcher', type: 'mipmap' },
  color: '#1A73E8',
  // "dataSync" turu Android 15+'ta gunde toplam 6 saatle sinirli (sonra sistem servisi kapatiyor,
  // surec donduruluyor); uzun dolum bundan uzun surer. Manifest'teki tur ile ayni olmali.
  foregroundServiceType: ['specialUse' as const],
};

/** Kullanici "Durdur"a basti: uygulamaya donene kadar servis yeniden acilmaz. */
let stoppedByUser = false;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let chain: Promise<void> = Promise.resolve();
let stopCategoryReady = false;

const wanted = () => !stoppedByUser && (hasBackgroundWork() || isDrainRunning());

/** Servis islemleri sirayla yapilir: baslatma / durdurma / guncelleme ic ice gecmesin. */
function serially(op: () => Promise<void>): void {
  chain = chain.then(op).catch((e) => console.warn('[ArkaPlan]', e));
}

function progressNotification() {
  if (!isDrainRunning()) {
    return { taskDesc: OPTIONS.taskDesc, progressBar: { max: 100, value: 0, indeterminate: true } };
  }
  const s = getSyncProgressState();
  return {
    taskDesc: `İY ve oran verileri yükleniyor · %${s.percent} · ${formatEta(s.etaMinutes)}`,
    progressBar: { max: 100, value: s.percent, indeterminate: false },
  };
}

async function start(): Promise<void> {
  if (!wanted() || BackgroundService.isRunning()) return;
  // Gorev KENDILIGINDEN bitmez: kutuphane gorev bitince stop() cagiriyor ve eski bir gorev yeni
  // baslayan servisi kapatabiliyordu. Servisi yalnizca bu dosya kapatir.
  await BackgroundService.start(() => new Promise<void>(() => {}), { ...OPTIONS, ...progressNotification() });
}

async function stop(): Promise<void> {
  if (BackgroundService.isRunning()) await BackgroundService.stop();
  await Notifications.dismissAllNotificationsAsync();
}

/** Is durumu degistikce: gerekiyorsa servisi hemen ac, is bitince kisa bir beklemeyle kapat. */
function evaluate(): void {
  if (wanted()) {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (!BackgroundService.isRunning()) serially(start);
  } else if (BackgroundService.isRunning() && !idleTimer) {
    idleTimer = setTimeout(() => {
      idleTimer = null;
      serially(async () => {
        if (!wanted()) await stop();
      });
    }, IDLE_STOP_MS);
  }
}

async function postStopNotification(): Promise<void> {
  if (!stopCategoryReady) {
    await Notifications.setNotificationCategoryAsync(STOP_CATEGORY, [
      { identifier: 'stop', buttonTitle: 'Durdur', options: { opensAppToForeground: false } },
    ]);
    stopCategoryReady = true;
  }
  await Notifications.scheduleNotificationAsync({
    content: {
      title: 'Senkronizasyon arka planda çalışıyor',
      body: 'Durdurmak için dokunun.',
      categoryIdentifier: STOP_CATEGORY,
    },
    trigger: null,
  });
}

/** Uygulama acilisinda bir kez cagrilir; donen fonksiyon abonelikleri kaldirir. */
export function startBackgroundController(): () => void {
  const offWork = subscribeBackgroundWork(evaluate);
  const offProgress = subscribeSyncProgress(() => {
    evaluate();
    serially(async () => {
      if (BackgroundService.isRunning()) await BackgroundService.updateNotification(progressNotification());
    });
  });

  const appState = AppState.addEventListener('change', (next: AppStateStatus) => {
    if (next === 'background') {
      evaluate();
      setTimeout(() => {
        serially(async () => {
          if (AppState.currentState !== 'active' && BackgroundService.isRunning()) await postStopNotification();
        });
      }, STOP_NOTICE_DELAY_MS);
    } else if (next === 'active') {
      stoppedByUser = false;
      // Sistem servisi kendisi kapatmis olabilir (kutuphane bunu JS'e bildirmiyor): sifirdan kur.
      serially(async () => {
        await stop();
        await start();
      });
      // Uzun bir baglanti kesintisinde duraklayan kuyruk varsa surdur.
      if (getSyncProgressState().active) {
        ensureDrainRunning().catch((e) => console.warn('[ArkaPlan] kuyruk surdurulemedi:', e));
      }
    }
  });

  return () => {
    offWork();
    offProgress();
    appState.remove();
  };
}

/** Bildirim izni ister; reddedilirse servis yine de calisir, sadece gorunur ilerleme olmaz. */
export async function requestNotificationPermission(): Promise<void> {
  try {
    await Notifications.requestPermissionsAsync();
  } catch {
    // izin istegi basarisiz olursa sessizce devam
  }
}

/** "Durdur" bildirim aksiyonundan: senkronu tamamen durdurur. */
export function stopBackgroundSync(): void {
  stoppedByUser = true;
  requestStop();
  serially(stop);
}
