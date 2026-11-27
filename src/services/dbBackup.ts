import * as SQLite from 'expo-sqlite';
import { Directory, File, Paths } from 'expo-file-system';
import * as DocumentPicker from 'expo-document-picker';
import { DB_NAME, getDb } from '../db/database';
import { CURRENT_SEASON, refreshWeekStats } from '../db/weekStatsRepo';

// ---------------------------------------------------------------------------
// DB yedegi: telefona indir / dosyadan al (BIRLESTIR).
//
// Neden: aylik API kotasi bitince ya da yeni APK kurulunca (yeni kurulum paketle gelen eski
// betting.db ile baslar) o ana kadar API'den cekilmis maclar/IY/oranlar ve favoriler kaybolmasin.
//
// Disari aktarma, calisan DB'nin tutarli bir kopyasini (VACUUM INTO) alir, API ANAHTARINI
// (api_cache'teki settings:* kayitlari) dosyadan CIKARIR (dosya baskasiyla paylasilabilir)
// ve kopyayi telefonun "Download" klasorune kaydeder.
// Iceri alma mevcut DB'yi SILMEZ/DEGISTIRMEZ-EZMEZ: eksik maclari ekler, mevcut maclarda
// bos olan IY/oran/sonuc alanlarini tamamlar, favorileri birlestirir.
// ---------------------------------------------------------------------------

const TMP_EXPORT = 'export-tmp.db';
const TMP_IMPORT = 'import-tmp.db';

function dbDir(): string {
  const d = String(SQLite.defaultDatabaseDirectory);
  return d.replace(/^file:\/\//, '').replace(/\/+$/, '');
}
const dbPath = (name: string) => `${dbDir()}/${name}`;
const sqlStr = (s: string) => `'${s.replace(/'/g, "''")}'`;

async function dropDbFiles(name: string): Promise<void> {
  try {
    await SQLite.deleteDatabaseAsync(name);
  } catch {
    /* yoksa sorun degil */
  }
}

function two(n: number) {
  return String(n).padStart(2, '0');
}
function stamp(): string {
  const d = new Date();
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}_${two(d.getHours())}-${two(d.getMinutes())}-${two(d.getSeconds())}`;
}

/**
 * Telefonun ortak "Download" klasoru. Android kullanici numarasi uygulamanin ic yolundan
 * alinir (ikinci profil / guvenli klasorde 0 degildir).
 */
function downloadsDir(): Directory {
  const user = /\/data\/user\/(\d+)\//.exec(Paths.document.uri)?.[1] ?? '0';
  return new Directory(`file:///storage/emulated/${user}/Download/`);
}

/**
 * Dosyayi telefona kaydeder. Once dogrudan "Download" klasorune yazar (Android 11+ izin
 * istemez); olmazsa (eski Android) kullaniciya klasor sectirir. Vazgecilirse null.
 */
async function saveToPhone(file: File): Promise<{ saved: File; folder: string } | null> {
  const downloads = downloadsDir();
  try {
    await file.copy(downloads);
    return { saved: new File(downloads, file.name), folder: 'İndirilenler (Download) klasörü' };
  } catch (e) {
    console.warn('[Yedek] Download klasorune yazilamadi, klasor sectiriliyor:', e);
  }

  let dir: Directory;
  try {
    dir = await Directory.pickDirectoryAsync();
  } catch (e) {
    if (/cancel/i.test(String(e))) return null;
    throw e;
  }
  await file.copy(dir);
  const saved = dir.list().find((x): x is File => x instanceof File && x.name === file.name);
  if (!saved) throw new Error('Dosya seçilen klasöre yazılamadı.');
  return { saved, folder: 'seçtiğiniz klasör' };
}

export interface ExportResult {
  fileName: string;
  sizeMb: number;
  /** Kaydedildigi yer (ekranda gosterilir). */
  folder: string;
}

/** DB'nin temiz bir kopyasini olusturup telefona kaydeder. Kullanici vazgecerse null doner. */
export async function exportDatabase(): Promise<ExportResult | null> {
  await getDb(); // tablolar hazir olsun
  await dropDbFiles(TMP_EXPORT);

  // AYRI baglanti: arka plan senkronu ana baglantida yazarken VACUUM
  // "transaction / statements in progress" hatasi vermesin.
  const source = await SQLite.openDatabaseAsync(DB_NAME, { useNewConnection: true });
  try {
    await source.execAsync(`PRAGMA busy_timeout = 10000`);
    await source.execAsync(`VACUUM INTO ${sqlStr(dbPath(TMP_EXPORT))}`);
  } finally {
    await source.closeAsync();
  }

  // Kopyadan API anahtarini ve kota bilgisini cikar.
  const copy = await SQLite.openDatabaseAsync(TMP_EXPORT);
  try {
    // secure_delete: silinen anahtar dosyanin bos alanlarinda okunabilir kalmasin.
    await copy.execAsync(`PRAGMA secure_delete = ON`);
    await copy.execAsync(`DELETE FROM api_cache WHERE key LIKE 'settings:%'`);
    await copy.execAsync(`PRAGMA journal_mode = DELETE`);
  } finally {
    await copy.closeAsync();
  }

  const fileName = `betting-yedek-${stamp()}.db`;
  const tmp = new File(Paths.cache, fileName);
  if (tmp.exists) tmp.delete();
  // copy() asenkron: beklenmezse kaynak, kopyalama bitmeden asagida siliniyor.
  await new File(`file://${dbPath(TMP_EXPORT)}`).copy(tmp);
  await dropDbFiles(TMP_EXPORT);

  try {
    const bytes = tmp.size ?? 0;
    const result = await saveToPhone(tmp);
    if (!result) return null;
    // Basari ancak telefondaki dosya tam boyuttaysa bildirilir.
    if (bytes === 0 || result.saved.size !== bytes) {
      throw new Error('Kaydedilen dosya eksik. Telefonda boş yer olduğunu kontrol edip tekrar deneyin.');
    }
    return { fileName, sizeMb: Math.round((bytes / (1024 * 1024)) * 10) / 10, folder: result.folder };
  } finally {
    tmp.delete(); // uygulamanin onbellegindeki ara kopya
  }
}

export interface ImportResult {
  fileName: string;
  backupMatches: number;
  addedMatches: number;
  updatedMatchesWithData: number;
  addedFavorites: number;
}

const MATCH_TEXT_PRIORITY_COLS = ['status', 'ft_home', 'ft_away', 'winner'];
const MATCH_HT_COLS = ['ht_home', 'ht_away', 'ht_fetched_at'];
const MATCH_ODDS_COLS = ['odds_json', 'odds_fetched_at'];

async function columnsOf(db: SQLite.SQLiteDatabase, schema: 'main' | 'imp', table: string): Promise<string[]> {
  const rows = await db.getAllAsync<{ name: string }>(`PRAGMA ${schema}.table_info(${table})`);
  return rows.map((r) => r.name);
}

/**
 * Kullanicinin sectigi DB yedegini mevcut DB ile BIRLESTIRIR. Iptal edilirse null doner.
 * Gecersiz/uyumsuz dosyada hata firlatir ve mevcut veriye DOKUNMAZ.
 */
export async function importDatabase(): Promise<ImportResult | null> {
  const picked = await DocumentPicker.getDocumentAsync({ type: '*/*', copyToCacheDirectory: true });
  if (picked.canceled || !picked.assets?.[0]) return null;
  const asset = picked.assets[0];

  const src = new File(asset.uri);
  await dropDbFiles(TMP_IMPORT);
  await src.copy(new File(`file://${dbPath(TMP_IMPORT)}`));
  try {
    src.delete(); // cache'teki kopya
  } catch {
    /* onemli degil */
  }

  const db = await getDb();
  try {
    // 1) Dogrula (ayri baglanti): SQLite mi, matches tablosu var mi?
    const probe = await SQLite.openDatabaseAsync(TMP_IMPORT);
    let backupMatches = 0;
    try {
      let tables: string[];
      try {
        tables = (await probe.getAllAsync<{ name: string }>(`SELECT name FROM sqlite_master WHERE type='table'`)).map(
          (r) => r.name,
        );
      } catch {
        throw new Error('Seçilen dosya geçerli bir SQLite veritabanı değil.');
      }
      if (!tables.includes('matches')) throw new Error('Bu dosya Betting yedeği değil (matches tablosu yok).');
      backupMatches = (await probe.getFirstAsync<{ c: number }>(`SELECT COUNT(*) AS c FROM matches`))?.c ?? 0;
    } finally {
      await probe.closeAsync();
    }

    // 2) Birlestir (ana baglantiya ATTACH)
    await db.execAsync(`ATTACH DATABASE ${sqlStr(dbPath(TMP_IMPORT))} AS imp`);
    let result: Omit<ImportResult, 'fileName' | 'backupMatches'>;
    try {
      const local = await columnsOf(db, 'main', 'matches');
      const remote = new Set(await columnsOf(db, 'imp', 'matches'));
      const cols = local.filter((c) => remote.has(c));
      for (const need of ['id', 'league_id', 'season', 'utc_date', 'status', 'home_team_id', 'home_team_name', 'away_team_id', 'away_team_name']) {
        if (!cols.includes(need)) throw new Error(`Yedek uyumsuz (“${need}” kolonu yok).`);
      }
      const has = (c: string) => cols.includes(c);

      const sets: string[] = [];
      // Sonuc alanlari: yerelde mac bitmemis, yedekte bitmisse yedekten.
      for (const c of MATCH_TEXT_PRIORITY_COLS.filter(has)) {
        sets.push(`${c} = CASE WHEN matches.status != 'finished' AND excluded.status = 'finished' THEN excluded.${c} ELSE matches.${c} END`);
      }
      // IY: yerelde eksikse yedekten (uc alan birlikte, tutarli kalsin).
      if (MATCH_HT_COLS.every(has)) {
        for (const c of MATCH_HT_COLS) {
          sets.push(`${c} = CASE WHEN matches.ht_home IS NULL OR matches.ht_away IS NULL THEN excluded.${c} ELSE matches.${c} END`);
        }
      }
      // Oran: yerelde yoksa ya da yedek daha tazeyse yedekten.
      if (MATCH_ODDS_COLS.every(has)) {
        const take = `matches.odds_json IS NULL OR (excluded.odds_json IS NOT NULL AND COALESCE(excluded.odds_fetched_at,0) > COALESCE(matches.odds_fetched_at,0))`;
        for (const c of MATCH_ODDS_COLS) sets.push(`${c} = CASE WHEN ${take} THEN excluded.${c} ELSE matches.${c} END`);
      }

      const colList = cols.join(', ');
      const count = async (sql: string) => (await db.getFirstAsync<{ c: number }>(sql))?.c ?? 0;
      const hasFav = (await db.getFirstAsync<{ c: number }>(`SELECT COUNT(*) AS c FROM imp.sqlite_master WHERE type='table' AND name='favorites'`))?.c === 1;
      const hasCache = (await db.getFirstAsync<{ c: number }>(`SELECT COUNT(*) AS c FROM imp.sqlite_master WHERE type='table' AND name='api_cache'`))?.c === 1;

      let addedMatches = 0;
      let updated = 0;
      let addedFavorites = 0;

      await db.withTransactionAsync(async () => {
        const matchesBefore = await count(`SELECT COUNT(*) AS c FROM matches`);
        const withHtBefore = has('ht_home') ? await count(`SELECT COUNT(*) AS c FROM matches WHERE ht_home IS NOT NULL`) : 0;

        await db.execAsync(
          `INSERT INTO matches (${colList}) SELECT ${colList} FROM imp.matches WHERE true
           ON CONFLICT(id) DO UPDATE SET ${sets.length ? sets.join(', ') : 'id = matches.id'}`,
        );

        addedMatches = (await count(`SELECT COUNT(*) AS c FROM matches`)) - matchesBefore;
        const withHtAfter = has('ht_home') ? await count(`SELECT COUNT(*) AS c FROM matches WHERE ht_home IS NOT NULL`) : 0;
        updated = Math.max(0, withHtAfter - withHtBefore);

        if (hasFav) {
          const favBefore = await count(`SELECT COUNT(*) AS c FROM favorites`);
          await db.execAsync(
            `INSERT OR IGNORE INTO favorites (match_id, league_id, season, home_name, away_name, utc_date, note, created_at)
             SELECT match_id, league_id, season, home_name, away_name, utc_date, note, created_at FROM imp.favorites`,
          );
          addedFavorites = (await count(`SELECT COUNT(*) AS c FROM favorites`)) - favBefore;
        }

        if (hasCache) {
          // Oran/IY/fikstur onbellegi: ayni anahtarda yedek DAHA TAZEYSE alinir. API anahtari/kota
          // (settings:*) asla ice alinmaz — yedekteki eski anahtar gecerli olani ezmesin.
          await db.execAsync(
            `INSERT INTO api_cache (key, payload, fetched_at)
             SELECT key, payload, fetched_at FROM imp.api_cache WHERE key NOT LIKE 'settings:%' AND true
             ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, fetched_at = excluded.fetched_at
             WHERE excluded.fetched_at > api_cache.fetched_at`,
          );
        }
      });
      result = { addedMatches, updatedMatchesWithData: updated, addedFavorites };
    } finally {
      await db.execAsync(`DETACH DATABASE imp`).catch(() => {});
    }

    // Hafta istatistikleri maclardan turetilir; yeni maclar gelmis olabilir.
    try {
      await refreshWeekStats(CURRENT_SEASON);
    } catch (e) {
      console.warn('[Yedek] hafta istatistikleri yenilenemedi:', e);
    }

    return { fileName: asset.name, backupMatches, ...result };
  } finally {
    await dropDbFiles(TMP_IMPORT);
  }
}
