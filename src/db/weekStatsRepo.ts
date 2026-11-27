import { getDb } from './database';

export interface WeekStatRow {
  league_id: number;
  season: number;
  matchday: number;
  matches_total: number;
  matches_with_ht: number;
  /** IY ev sahibi onde, MS deplasman galibi. */
  count_12: number;
  /** IY deplasman onde, MS ev sahibi galibi. */
  count_21: number;
  updated_at: number;
}

/** Guncel sezon: her acilista yeniden hesaplanir. Eski sezonlar bir kez hesaplanip saklanir. */
export const CURRENT_SEASON = 2026;

/** En az bir macinda IY skoru olan sezonlar (yeni -> eski). */
export async function getSeasonsWithHt(): Promise<number[]> {
  const db = await getDb();
  // (season, status) indeksi uzerinden hizli DISTINCT; IY kontrolu sezon basina ilk eslesmede durur
  // (eskiden 71k+ satirlik tabloda tam tarama yapiyordu).
  const rows = await db.getAllAsync<{ season: number }>(
    `SELECT s.season FROM (SELECT DISTINCT season FROM matches) s
     WHERE EXISTS (SELECT 1 FROM matches m WHERE m.season = s.season
                   AND m.ht_home IS NOT NULL AND m.ht_away IS NOT NULL)
     ORDER BY s.season DESC`,
  );
  return rows.map((r) => r.season);
}

/** Sezon icin week_stats hazir degilse (ya da guncel sezonsa) yeniden uretir. */
export async function ensureWeekStats(season: number): Promise<void> {
  if (season < CURRENT_SEASON) {
    const db = await getDb();
    const row = await db.getFirstAsync<{ c: number }>(
      `SELECT COUNT(*) AS c FROM week_stats WHERE season = ?`,
      [season],
    );
    if ((row?.c ?? 0) > 0) return;
  }
  await refreshWeekStats(season);
}

/**
 * matches tablosundan bir sezonun bitmis maclarini lig x hafta bazinda ozetleyip
 * week_stats tablosuna yazar (hafta: kaynakta varsa matchday, yoksa iki takimdan
 * "kacinci macini oynadigi" buyuk olan; bkz. utils/rounds.ts ile ayni kural).
 *
 * Tum hesap TEK SQL ifadesinde (pencere fonksiyonu) yapilir. Eskiden binlerce mac satiri
 * JS'e cekilip orada dongulenir, sonra uzun bir transaction acilirdi. Tek SQLite baglantisi
 * arka plan senkronuyla paylasildigi icin bu, diger tum sorgulari kuyrukta bekletip uygulamayi
 * donduruyordu; withTransactionAsync ise ayni baglantida senkronun yazilariyla ic ice gecip
 * arka plandan donuste cokmelere yol acabiliyordu. Artik veri JS'e hic gelmez ve transaction yok.
 */
export async function refreshWeekStats(season: number): Promise<void> {
  const db = await getDb();
  const now = Date.now();

  await db.runAsync(
    `INSERT OR REPLACE INTO week_stats
       (league_id, season, matchday, matches_total, matches_with_ht, count_12, count_21, updated_at)
     WITH base AS (
       SELECT id, league_id, matchday, utc_date, home_team_id, away_team_id,
              ht_home, ht_away, ft_home, ft_away
       FROM matches
       WHERE season = ? AND status = 'finished'
     ),
     team_games AS (
       SELECT id, league_id, home_team_id AS team, utc_date FROM base
       UNION ALL
       SELECT id, league_id, away_team_id AS team, utc_date FROM base
     ),
     ranked AS (
       SELECT id,
              ROW_NUMBER() OVER (PARTITION BY league_id, team ORDER BY utc_date, id) AS nth
       FROM team_games
     ),
     wk AS (SELECT id, MAX(nth) AS nth FROM ranked GROUP BY id)
     SELECT b.league_id, ?, COALESCE(b.matchday, wk.nth) AS week,
            COUNT(*),
            SUM(CASE WHEN b.ht_home IS NOT NULL AND b.ht_away IS NOT NULL
                      AND b.ft_home IS NOT NULL AND b.ft_away IS NOT NULL THEN 1 ELSE 0 END),
            SUM(CASE WHEN b.ht_home IS NOT NULL AND b.ht_away IS NOT NULL
                      AND b.ft_home IS NOT NULL AND b.ft_away IS NOT NULL
                      AND b.ht_home > b.ht_away AND b.ft_home < b.ft_away THEN 1 ELSE 0 END),
            SUM(CASE WHEN b.ht_home IS NOT NULL AND b.ht_away IS NOT NULL
                      AND b.ft_home IS NOT NULL AND b.ft_away IS NOT NULL
                      AND b.ht_home < b.ht_away AND b.ft_home > b.ft_away THEN 1 ELSE 0 END),
            ?
     FROM base b JOIN wk ON wk.id = b.id
     GROUP BY b.league_id, week`,
    [season, season, now],
  );
  // Artik var olmayan (eski hesaptan kalan) satirlari sil.
  await db.runAsync(`DELETE FROM week_stats WHERE season = ? AND updated_at <> ?`, [season, now]);
}

export async function getWeekStats(season: number): Promise<WeekStatRow[]> {
  const db = await getDb();
  return db.getAllAsync<WeekStatRow>(
    `SELECT * FROM week_stats WHERE season = ? ORDER BY league_id, matchday`,
    [season],
  );
}
