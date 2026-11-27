// ---------------------------------------------------------------------------
// "Su an yukleme var mi?" sayaci.
// ---------------------------------------------------------------------------
// Arka planda surmesi gereken HER yukleme bunun icinden gecer: tek API istegi (apiGet) ve
// istekler arasinda bekleyen donguler. Sayac sifirdan buyukken foreground service acik tutulur
// (bkz. backgroundSync.ts). Istekler arasinda bekleyen YENI bir dongu eklerken onu da
// trackBackgroundWork ile sarin; yoksa uygulama arka plana atilinca durur.

let active = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export async function trackBackgroundWork<T>(work: () => Promise<T>): Promise<T> {
  active++;
  emit();
  try {
    return await work();
  } finally {
    active--;
    emit();
  }
}

export function hasBackgroundWork(): boolean {
  return active > 0;
}

export function subscribeBackgroundWork(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
