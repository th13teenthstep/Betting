import { getDb } from './database';
import type { PastOdds, TeamSeason, Triple } from '../utils/reversalScore';

// "Tahmin" sekmesinin yerel DB okumalari (hepsi salt okunur).

const HAS_HT = `(ht_home IS NOT NULL AND ht_away IS NOT NULL AND ft_home IS NOT NULL AND ft_away IS NOT NULL)`;
/** IY/MS "ters donus" (1/2 veya 2/1) — teamStatsRepo ile ayni kural. */
const REVERSAL = `(${HAS_HT} AND ((ht_home > ht_away AND ft_home < ft_away) OR (ht_home < ht_away AND ft_home > ft_away)))`;

/** Bu sezon en az bir macinda IY skoru olan ligler. */
export async function getLeagueIdsWithSeasonHt(season: number): Promise<number[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ league_id: number }>(
    `SELECT DISTINCT league_id FROM matches WHERE season = ? AND ${HAS_HT}`,
    [season],
  );
  return rows.map((r) => r.league_id);
}

/** DB takim adi -> bu sezonki mac / IY'si bilinen mac / ters donus sayisi. */
export async function getTeamSeasonStats(
  leagueId: number,
  season: number,
): Promise<Map<string, TeamSeason>> {
  const db = await getDb();
  const side = (column: 'home_team_name' | 'away_team_name') =>
    `SELECT ${column} AS team,
            CASE WHEN ${HAS_HT} THEN 1 ELSE 0 END AS has_ht,
            CASE WHEN ${REVERSAL} THEN 1 ELSE 0 END AS reversal
     FROM matches WHERE league_id = ? AND season = ? AND status = 'finished'`;
  const rows = await db.getAllAsync<{ team: string; played: number; with_ht: number; reversals: number }>(
    `SELECT team, COUNT(*) AS played, SUM(has_ht) AS with_ht, SUM(reversal) AS reversals
     FROM (${side('home_team_name')} UNION ALL ${side('away_team_name')})
     GROUP BY team`,
    [leagueId, season, leagueId, season],
  );
  return new Map(
    rows.map((r) => [r.team, { played: r.played, withHt: r.with_ht, reversals: r.reversals }]),
  );
}

export async function getLatestFinishedDate(
  leagueId: number,
  season: number,
): Promise<string | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ d: string | null }>(
    `SELECT MAX(utc_date) AS d FROM matches WHERE league_id = ? AND season = ? AND status = 'finished'`,
    [leagueId, season],
  );
  return row?.d ?? null;
}

export interface FinishedPair {
  home: string;
  away: string;
  utc_date: string;
}

/** `since` tarihinden (YYYY-MM-DD) itibaren DB'deki bitmis maclar. */
export async function getFinishedSince(
  leagueId: number,
  season: number,
  since: string,
): Promise<FinishedPair[]> {
  const db = await getDb();
  return db.getAllAsync<FinishedPair>(
    `SELECT home_team_name AS home, away_team_name AS away, utc_date FROM matches
     WHERE league_id = ? AND season = ? AND status = 'finished' AND utc_date >= ?`,
    [leagueId, season, since],
  );
}

/** Verilen lig/sezonlardaki, IY'si ve orani bilinen bitmis maclar. */
export async function getOddsHistory(leagueIds: number[], seasons: number[]): Promise<PastOdds[]> {
  if (leagueIds.length === 0 || seasons.length === 0) return [];
  const db = await getDb();
  const marks = (list: number[]) => list.map(() => '?').join(',');
  const odd = (outcome: string, kind: string) => `json_extract(odds_json, '$.${outcome}.${kind}')`;
  const rows = await db.getAllAsync<Record<'oh' | 'od' | 'oa' | 'ch' | 'cd' | 'ca', number | null> & { reversal: number }>(
    `SELECT ${odd('home', 'opening')} AS oh, ${odd('draw', 'opening')} AS od, ${odd('away', 'opening')} AS oa,
            ${odd('home', 'closing')} AS ch, ${odd('draw', 'closing')} AS cd, ${odd('away', 'closing')} AS ca,
            CASE WHEN ${REVERSAL} THEN 1 ELSE 0 END AS reversal
     FROM matches
     WHERE league_id IN (${marks(leagueIds)}) AND season IN (${marks(seasons)})
       AND status = 'finished' AND odds_json IS NOT NULL AND ${HAS_HT}`,
    [...leagueIds, ...seasons],
  );
  const triple = (h: number | null, d: number | null, a: number | null): Triple | null =>
    h != null && d != null && a != null ? [h, d, a] : null;
  return rows.map((r) => ({
    opening: triple(r.oh, r.od, r.oa),
    closing: triple(r.ch, r.cd, r.ca),
    reversal: r.reversal === 1,
  }));
}
