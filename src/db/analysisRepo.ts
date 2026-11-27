import { getDb } from './database';
import type { MatchRow } from './matchesRepo';
import type { FixtureOdds } from '../types/football';

export interface OddsMatchRow {
  row: MatchRow;
  odds: FixtureOdds | null;
}

/** IY/MS "ters donus" (1/2 veya 2/1) kosulu — teamStatsRepo.getReversalStatsByTeam ile ayni kural. */
const REVERSAL_SQL = `(
  ht_home IS NOT NULL AND ht_away IS NOT NULL AND ft_home IS NOT NULL AND ft_away IS NOT NULL
  AND ((ht_home > ht_away AND ft_home < ft_away) OR (ht_home < ht_away AND ft_home > ft_away))
)`;

/** Bu lig icin DB'de bitmis maci olan sezonlar (yeni -> eski). */
export async function getSeasonsForLeague(leagueId: number): Promise<number[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ season: number }>(
    `SELECT DISTINCT season FROM matches
     WHERE league_id = ? AND status = 'finished' ORDER BY season DESC`,
    [leagueId],
  );
  return rows.map((r) => r.season);
}

/** Bir ligin secili sezonlardaki bitmis maclari + (ayristirilmis) Bet365 oranlari. */
export async function loadSeasonsWithOdds(
  leagueId: number,
  seasons: number[],
): Promise<OddsMatchRow[]> {
  if (seasons.length === 0) return [];
  const db = await getDb();
  const marks = seasons.map(() => '?').join(',');
  const rows = await db.getAllAsync<MatchRow>(
    `SELECT * FROM matches
     WHERE league_id = ? AND season IN (${marks}) AND status = 'finished'
     ORDER BY utc_date DESC`,
    [leagueId, ...seasons],
  );
  return rows.map((row) => {
    let odds: FixtureOdds | null = null;
    if (row.odds_json) {
      try {
        odds = JSON.parse(row.odds_json) as FixtureOdds;
      } catch {
        odds = null;
      }
    }
    return { row, odds };
  });
}

export type OutcomeKey = 'home' | 'draw' | 'away';
export type OddsTriple = Record<OutcomeKey, number | null>;
export const OUTCOME_KEYS: OutcomeKey[] = ['home', 'draw', 'away'];

export interface OddsCriterion {
  /** Hedef oranlar (secili macin oranlari). */
  target: OddsTriple;
  /** Tolerans degeri: +-0.10 gibi sabit oran farki; null = bu kriter kapali. */
  tolerance: number | null;
}

export interface SimilarFilter {
  /** Acilis (1/X/2) kriteri; kendi toleransi var, kapanistan bagimsiz. */
  opening: OddsCriterion;
  /** Kapanis (1/X/2) kriteri; kendi toleransi var, acilistan bagimsiz. */
  closing: OddsCriterion;
}

const EPS = 1e-6;

function within(
  value: number | null | undefined,
  target: number | null,
  tol: number,
): boolean {
  if (target == null) return true; // hedefte oran yoksa o sonuc eslestirmeye katilmaz
  if (value == null) return false;
  return Math.abs(value - target) <= tol + EPS;
}

/**
 * Bir mac, bir kriterin TUM doldurulmus (1/X/2) alanlarini AYNI ANDA (AND) saglamali.
 * Bos birakilan alanlar atlanir (within() target==null ise true doner).
 */
function matchesCriterion(
  kind: 'opening' | 'closing',
  odds: FixtureOdds | null,
  c: OddsCriterion,
): boolean {
  if (c.tolerance == null) return true;
  if (!odds) return false;
  const tol = c.tolerance;
  return OUTCOME_KEYS.every((k) => within(odds[k][kind], c.target[k], tol));
}

/**
 * Verilen oran araliklarina uyan maclar (yeniden eskiye). Acilis ve kapanis BAGIMSIZ
 * kriterlerdir: ikisi de doldurulmussa (tolerans != null) mac HER IKISINI birden saglamali (AND).
 * Bir kriterin toleransi null ise o kriter tamamen atlanir.
 */
export function filterSimilar(all: OddsMatchRow[], f: SimilarFilter): MatchRow[] {
  // Siralama (Arayis ile ayni): once girilen oranlarla BIREBIR eslesen alan sayisi (cok olan
  // once), sonra 1/2-2/1 ters donus, sonra tarih (yeniden eskiye).
  const exactCount = (odds: FixtureOdds | null): number => {
    if (!odds) return 0;
    let n = 0;
    const add = (kind: 'opening' | 'closing', c: OddsCriterion) => {
      if (c.tolerance == null) return;
      for (const k of OUTCOME_KEYS) {
        const t = c.target[k];
        const v = odds[k][kind];
        if (t != null && v != null && Math.abs(v - t) < 0.005) n++;
      }
    };
    add('opening', f.opening);
    add('closing', f.closing);
    return n;
  };
  const isReversal = (r: MatchRow): boolean =>
    r.ht_home != null &&
    r.ht_away != null &&
    r.ft_home != null &&
    r.ft_away != null &&
    ((r.ht_home > r.ht_away && r.ft_home < r.ft_away) || (r.ht_home < r.ht_away && r.ft_home > r.ft_away));

  return all
    .filter(
      (m) => matchesCriterion('opening', m.odds, f.opening) && matchesCriterion('closing', m.odds, f.closing),
    )
    .map((m) => ({ row: m.row, exact: exactCount(m.odds) }))
    .sort(
      (a, b) =>
        b.exact - a.exact ||
        Number(isReversal(b.row)) - Number(isReversal(a.row)) ||
        Date.parse(b.row.utc_date) - Date.parse(a.row.utc_date),
    )
    .map((m) => m.row);
}

/** Bu ligde acilis oranlari var mi? (dosya kaynakli bazi liglerde sadece kapanis var) */
export function hasOpeningData(all: OddsMatchRow[]): boolean {
  return all.some((m) => m.odds?.home.opening != null);
}

/**
 * "Arayis" sekmesi: lig/sezon ayrimi olmadan TUM bitmis maclar arasinda verilen acilis
 * ve/veya kapanis (1/X/2) kriterlerine uyanlari arar. Performans icin filtre SQL'de
 * (json_extract) yapilir — 70k+ satiri JS'e cekip parse etmeyiz. Bos birakilan (1/X/2)
 * alanlari (target null) o alan icin kriter uygulanmaz, filterSimilar ile ayni mantik.
 */
/** IY/MS sonucu ("1/2" gibi); IY ya da MS skoru eksikse NULL. */
const HTFT_SQL = `(CASE WHEN ht_home IS NULL OR ht_away IS NULL OR ft_home IS NULL OR ft_away IS NULL THEN NULL
  ELSE (CASE WHEN ht_home > ht_away THEN '1' WHEN ht_home < ht_away THEN '2' ELSE 'X' END)
    || '/' ||
    (CASE WHEN ft_home > ft_away THEN '1' WHEN ft_home < ft_away THEN '2' ELSE 'X' END) END)`;

export interface OddsSearchResult {
  rows: MatchRow[];
  /** Secili IY/MS filtresine uyan mac sayisi (filtre yoksa tum eslesenler). */
  total: number;
  /** Odds kriterlerine uyan TUM maclarin IY/MS dagilimi (filtreden bagimsiz); ALL = hepsi. */
  counts: Record<string, number>;
}

export async function searchFinishedMatchesByOdds(
  f: SimilarFilter,
  limit: number,
  htft: string | null = null,
): Promise<OddsSearchResult> {
  const db = await getDb();
  const conditions: string[] = [`status = 'finished'`, `odds_json IS NOT NULL`];
  const params: number[] = [];

  const addCriterion = (kind: 'opening' | 'closing', c: OddsCriterion) => {
    if (c.tolerance == null) return;
    for (const k of OUTCOME_KEYS) {
      const target = c.target[k];
      if (target == null) continue;
      conditions.push(`ABS(json_extract(odds_json, '$.${k}.${kind}') - ?) <= ?`);
      params.push(target, c.tolerance + EPS);
    }
  };
  addCriterion('opening', f.opening);
  addCriterion('closing', f.closing);

  const oddsWhere = conditions.join(' AND ');
  // IY/MS dagilimi: butun eslesen kume uzerinden (LIMIT'ten ve secili filtreden bagimsiz).
  const countRows = await db.getAllAsync<{ r: string | null; c: number }>(
    `SELECT ${HTFT_SQL} AS r, COUNT(*) AS c FROM matches WHERE ${oddsWhere} GROUP BY r`,
    params,
  );
  const counts: Record<string, number> = { ALL: 0 };
  for (const a of ['1', 'X', '2']) for (const b of ['1', 'X', '2']) counts[`${a}/${b}`] = 0;
  for (const cr of countRows) {
    counts.ALL += cr.c;
    if (cr.r) counts[cr.r] = cr.c;
  }

  const filterParams: (string | number)[] = [...params];
  let where = oddsWhere;
  if (htft && htft !== 'ALL') {
    where += ` AND ${HTFT_SQL} = ?`;
    filterParams.push(htft);
  }
  const total = htft && htft !== 'ALL' ? (counts[htft] ?? 0) : counts.ALL;
  // 1/2 ve 2/1 (IY/MS "ters donus") maclar once gelsin — sadece sonucu gosterim icin
  // SIRALAMAK yetmez: toplam sonuc LIMIT'ten fazlaysa, ters donus olan bir mac tarihe
  // gore 61. sirada kalip LIMIT disinda kesilebiliyordu (hic listeye girmiyordu). Bu
  // yuzden ters donus once gelecek sekilde LIMIT'TEN ONCE siralaniyor.
  // Siralama: once girilen oranlarla BIREBIR eslesen alan sayisi (cok olan once; ornegin
  // 1.9-3.2-3.2 aramasinda 3.2-3.2 birebir tutan 1.85-3.2-3.2, tek alan tutandan once gelir),
  // sonra ters donus, sonra tarih. Birebir sayisi da LIMIT'ten ONCE siralanir.
  const exactTerms: string[] = [];
  const exactParams: number[] = [];
  const addExact = (kind: 'opening' | 'closing', c: OddsCriterion) => {
    if (c.tolerance == null) return;
    for (const k of OUTCOME_KEYS) {
      const target = c.target[k];
      if (target == null) continue;
      exactTerms.push(`(CASE WHEN ABS(json_extract(odds_json, '$.${k}.${kind}') - ?) < 0.005 THEN 1 ELSE 0 END)`);
      exactParams.push(target);
    }
  };
  addExact('opening', f.opening);
  addExact('closing', f.closing);
  const exactExpr = exactTerms.length > 0 ? exactTerms.join(' + ') : '0';

  const rows = await db.getAllAsync<MatchRow>(
    `SELECT * FROM matches WHERE ${where}
     ORDER BY
       (${exactExpr}) DESC,
       CASE WHEN ${REVERSAL_SQL} THEN 0 ELSE 1 END,
       utc_date DESC
     LIMIT ?`,
    [...filterParams, ...exactParams, limit],
  );
  return { rows, total, counts };
}
