import { getDb } from './database';

export interface FavoriteRow {
  match_id: string;
  league_id: number;
  season: number;
  home_name: string;
  away_name: string;
  utc_date: string;
  note: string;
  created_at: number;
}

export interface FavoriteInput {
  id: string;
  leagueId: number;
  season: number;
  homeName: string;
  awayName: string;
  utcDate: string;
}

export async function getFavoriteIds(): Promise<Set<string>> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ match_id: string }>(`SELECT match_id FROM favorites`);
  return new Set(rows.map((r) => r.match_id));
}

export async function getFavorites(): Promise<FavoriteRow[]> {
  const db = await getDb();
  return db.getAllAsync<FavoriteRow>(`SELECT * FROM favorites ORDER BY utc_date ASC`);
}

export async function getFavorite(matchId: string): Promise<FavoriteRow | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<FavoriteRow>(
    `SELECT * FROM favorites WHERE match_id = ?`,
    [matchId],
  );
  return row ?? null;
}

export async function addFavorite(f: FavoriteInput): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT OR IGNORE INTO favorites
       (match_id, league_id, season, home_name, away_name, utc_date, note, created_at)
     VALUES (?,?,?,?,?,?,'',?)`,
    [f.id, f.leagueId, f.season, f.homeName, f.awayName, f.utcDate, Date.now()],
  );
}

export async function removeFavorite(matchId: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(`DELETE FROM favorites WHERE match_id = ?`, [matchId]);
}

export async function updateFavoriteNote(matchId: string, note: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(`UPDATE favorites SET note = ? WHERE match_id = ?`, [note, matchId]);
}
