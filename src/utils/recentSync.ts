import type { TsaMatch, TsaTeamRef } from '../types/thestatsapi';
import type { FixtureOdds } from '../types/football';

// ---------------------------------------------------------------------------
// "Guncelle" dugmesinin saf mantigi: API'den gelen bitmis maclari DB satirlariyla
// karsilastirip neyin yazilacagini ve hangi macin IY/oraninin istenecegini belirler.
// DB/API bilmez (bkz. services/globalUpdate.ts).
// ---------------------------------------------------------------------------

/** DB'deki bitmis macin eslestirme icin gereken kolonlari. */
export interface StoredMatch {
  id: string;
  utc_date: string;
  home_team_id: string;
  away_team_id: string;
  ht_home: number | null;
  ht_fetched_at: number | null;
  odds_json: string | null;
  odds_fetched_at: number | null;
}

export interface TeamIdentity {
  id: string;
  name: string;
  /** DB'deki bir takima eslendi mi? (API kaynakli ligde her zaman true) */
  known: boolean;
}

export interface ResultToWrite {
  match: TsaMatch;
  home: TeamIdentity;
  away: TeamIdentity;
  isNew: boolean;
}

export interface DataNeed {
  /** IY/oranin yazilacagi DB satiri. */
  matchId: string;
  /** Satir baska id ile kayitliysa (dosya kaynakli) API'deki mac id'si; degilse null. */
  apiId: string | null;
  utcDate: string;
  needsHt: boolean;
  needsOdds: boolean;
  /** Son gunlerin maci: kuyrugun onune alinir. */
  urgent: boolean;
}

/** Ayni macin iki kaynaktaki saati arasinda izin verilen fark. */
const SAME_MATCH_MS = 36 * 3600 * 1000;
/** Macin baslamasindan bu kadar sonra da veri yoksa kaynakta gercekten yoktur. */
const SETTLED_MS = 24 * 3600 * 1000;
/** Bosuna donen bir istek en erken bu kadar sonra tekrarlanir. */
const RETRY_COOLDOWN_MS = 30 * 60 * 1000;

/**
 * Hic sorulmadiysa sorulur. Daha once sorulup bos dondiyse, yalnizca o soru mactan
 * HEMEN sonra soruldugu icin (kaynak henuz yayinlamamis olabilir) tekrar sorulur.
 */
function worthAsking(fetchedAt: number | null, kickoff: number, now: number): boolean {
  if (fetchedAt == null) return true;
  return fetchedAt - kickoff < SETTLED_MS && now - fetchedAt >= RETRY_COOLDOWN_MS;
}

function hasClosing(oddsJson: string | null): boolean {
  if (!oddsJson) return false;
  try {
    return (JSON.parse(oddsJson) as FixtureOdds).home?.closing != null;
  } catch {
    return false;
  }
}

/**
 * `matches`: guncel sezonun bitmis API maclari. `stored`: ayni araliktaki DB satirlari.
 * `recentSince`: bundan sonra baslayan maclarin eksik verisi yeniden istenir; daha eski
 * maclardan yalnizca YENI eklenenlerin verisi (normal sirayla) istenir.
 */
export function planRecentSync(
  matches: TsaMatch[],
  stored: StoredMatch[],
  resolve: (team: TsaTeamRef) => TeamIdentity,
  recentSince: number,
  now: number,
): { writes: ResultToWrite[]; needs: DataNeed[] } {
  const byId = new Map(stored.map((r) => [r.id, r]));
  const claimed = new Set(matches.filter((m) => byId.has(m.id)).map((m) => m.id));
  const items = matches.map((m) => ({
    m,
    home: resolve(m.home_team),
    away: resolve(m.away_team),
    row: byId.get(m.id),
  }));

  // Ayni mac DB'de baska id ile (dosya satiri) olabilir: ayni ev ya da deplasman takimi,
  // yakin saat. Bir takim 36 saat icinde iki mac oynamaz.
  for (const it of items) {
    if (it.row) continue;
    const kickoff = Date.parse(it.m.utc_date);
    const gap = (r: StoredMatch) => Math.abs(Date.parse(r.utc_date) - kickoff);
    const twin = stored
      .filter(
        (r) =>
          !claimed.has(r.id) &&
          gap(r) <= SAME_MATCH_MS &&
          (r.home_team_id === it.home.id || r.away_team_id === it.away.id),
      )
      .sort((a, b) => gap(a) - gap(b))[0];
    if (twin) {
      it.row = twin;
      claimed.add(twin.id);
    }
  }

  const writes: ResultToWrite[] = [];
  const needs: DataNeed[] = [];
  for (const { m, home, away, row } of items) {
    // Iki takim da taninmadi ve ayni saatte sahipsiz bir satir var: baska adla yazilmis
    // ayni mac olabilir, ikinci kopya olusturulmaz.
    if (
      !row &&
      !home.known &&
      !away.known &&
      stored.some((r) => !claimed.has(r.id) && r.utc_date === m.utc_date)
    ) {
      continue;
    }
    if (!row || row.id === m.id) writes.push({ match: m, home, away, isNew: !row });

    const kickoff = Date.parse(m.utc_date);
    const urgent = kickoff >= recentSince;
    if (row && !urgent) continue;
    const needsHt = !row || (row.ht_home == null && worthAsking(row.ht_fetched_at, kickoff, now));
    const needsOdds =
      !row || (!hasClosing(row.odds_json) && worthAsking(row.odds_fetched_at, kickoff, now));
    if (!needsHt && !needsOdds) continue;
    needs.push({
      matchId: row?.id ?? m.id,
      apiId: row && row.id !== m.id ? m.id : null,
      utcDate: m.utc_date,
      needsHt,
      needsOdds,
      urgent,
    });
  }
  return { writes, needs };
}
