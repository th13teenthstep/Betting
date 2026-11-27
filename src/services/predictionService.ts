import leagueMetaJson from '../data/leagueMeta.json';
import {
  getFinishedSince,
  getLatestFinishedDate,
  getLeagueIdsWithSeasonHt,
  getOddsHistory,
  getTeamSeasonStats,
} from '../db/predictionRepo';
import { CURRENT_SEASON, ensureWeekStats, getWeekStats } from '../db/weekStatsRepo';
import {
  inHorizon,
  lastFinishedWeek,
  localAnswers,
  weekAnswer,
  type Candidate,
  type LeagueContext,
  type LoadedOdds,
  type PastOdds,
  type WeekSummary,
} from '../utils/reversalScore';
import { createTeamMatcher, teamKey } from '../utils/teamMatch';
import { hasApiCompetition, loadFixtureOdds, peekFixtureOdds } from './analysisApi';
import { fetchFixtures } from './api';
import { trackBackgroundWork } from './backgroundWork';
import { getLeagueFixtures, peekLeagueFixtures, type LeagueFixture } from './fixtureService';
import { isQuotaBlocked, isQuotaError, isTransientApiError, retryTransient } from './thestatsapi';

const LEAGUE_META = leagueMetaJson as unknown as Record<string, { country: string }>;

/** leagueMeta'da "ulke" yerine kita/dunya yazan turnuvalar: oran aramasi sadece turnuvanin icinde. */
const INTERNATIONAL = new Set(['Europe', 'World', 'Africa', 'Asia', 'North America', 'South America']);
/** Sorgu 3-4: gecen + guncel sezon. */
const HISTORY_SEASONS = [CURRENT_SEASON - 1, CURRENT_SEASON];

/** Ekranda secilebilen en genis aralik. */
export const MAX_DAYS = 7;
/** Istekler arasi bekleme: API sinirina (dakikada 12) uygun. */
export const REQUEST_GAP_MS = 5500;

const DAY_MS = 24 * 3600 * 1000;
/** Dosyadaki saat ile API'deki UTC saat arasindaki olasi fark icin tolerans. */
const DATE_TOLERANCE_MS = 36 * 3600 * 1000;
/** Baslama saatinden bu kadar sonra mac bitmis olmalidir. */
const MATCH_OVER_MS = 3 * 3600 * 1000;
/** Oynanmamis maci bu pencerede olan hafta "su an oynaniyor" sayilir. */
const OPEN_WEEK_PAST_MS = 3 * DAY_MS;
const OPEN_WEEK_AHEAD_MS = 4 * DAY_MS;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface PredictionData {
  /** Onumuzdeki MAX_DAYS gundeki oynanmamis maclar (onbellekteki fiksturlerden). */
  matches: Candidate[];
  leagues: Map<number, LeagueContext>;
  /** Mac id -> onbellekteki oran. */
  odds: Record<string, LoadedOdds>;
  /** IY verisi olan (puanlanabilecek) lig sayisi ve bunlardan fiksturu inmis olanlar. */
  eligibleLeagues: number;
  fixtureLeagues: number;
}

/** "Verisi olan" ligler: bu sezon IY skoru var ve API karsiligi biliniyor. */
async function getEligibleLeagueIds(): Promise<number[]> {
  return (await getLeagueIdsWithSeasonHt(CURRENT_SEASON)).filter(hasApiCompetition);
}

/** Sorgu 3-4'un arayacagi ligler: ulkenin tum ligleri; uluslararasi turnuvada yalnizca kendisi. */
function oddsScope(leagueId: number): number[] {
  const country = LEAGUE_META[String(leagueId)]?.country;
  if (!country || INTERNATIONAL.has(country)) return [leagueId];
  return Object.keys(LEAGUE_META)
    .filter((id) => LEAGUE_META[id].country === country)
    .map(Number);
}

/**
 * Oynanmis olmasi gereken ama yerel `matches` tablosunda olmayan maclar. Eski onbellekte
 * hala "scheduled" gorunen, baslama saati cok gecmis maclar da sayilir.
 */
async function findMissingResults(
  leagueId: number,
  fixtures: LeagueFixture[],
  resolveTeam: (apiName: string) => string | null,
): Promise<LeagueFixture[]> {
  const playedBefore = Date.now() - MATCH_OVER_MS;
  const finished = fixtures.filter(
    (f) => f.status === 'finished' || Date.parse(f.utcDate) < playedBefore,
  );
  if (finished.length === 0) return [];
  const earliest = Math.min(...finished.map((f) => Date.parse(f.utcDate)));
  const since = new Date(earliest - DATE_TOLERANCE_MS).toISOString().slice(0, 10);
  const rows = await getFinishedSince(leagueId, CURRENT_SEASON, since);
  const latest = await getLatestFinishedDate(leagueId, CURRENT_SEASON);

  return finished.filter((f) => {
    const t = Date.parse(f.utcDate);
    const home = resolveTeam(f.homeName);
    const away = resolveTeam(f.awayName);
    // Takim adi eslesmiyorsa tek tek aranamaz: yalnizca DB'nin son macindan yeni ise eksik say.
    if (home == null || away == null) {
      return latest == null || t > Date.parse(latest) + DATE_TOLERANCE_MS;
    }
    const same = (db: string, resolved: string, api: string) =>
      db === resolved || teamKey(db) === teamKey(api);
    return !rows.some(
      (r) =>
        Math.abs(Date.parse(r.utc_date) - t) <= DATE_TOLERANCE_MS &&
        same(r.home, home, f.homeName) &&
        same(r.away, away, f.awayName),
    );
  });
}

async function buildLeagueContext(
  leagueId: number,
  fixtures: LeagueFixture[],
  weeks: WeekSummary[],
  history: PastOdds[],
): Promise<LeagueContext> {
  const teams = await getTeamSeasonStats(leagueId, CURRENT_SEASON);
  const resolveTeam = createTeamMatcher([...teams.keys()], leagueId);

  const now = Date.now();
  const openMatchdays = new Set<number>();
  for (const f of fixtures) {
    if (f.matchday == null || f.status === 'finished') continue;
    const t = Date.parse(f.utcDate);
    if (f.status === 'live' || (t > now - OPEN_WEEK_PAST_MS && t < now + OPEN_WEEK_AHEAD_MS)) {
      openMatchdays.add(f.matchday);
    }
  }
  const week = lastFinishedWeek(weeks, openMatchdays, fixtures.some((f) => f.matchday != null));

  const staleTeams = new Set<string>();
  let weekStale = false;
  for (const f of await findMissingResults(leagueId, fixtures, resolveTeam)) {
    for (const apiName of [f.homeName, f.awayName]) {
      const name = resolveTeam(apiName);
      if (name != null) staleTeams.add(name);
    }
    // Eksik mac secilen haftaya ya da daha yeni bitmis bir haftaya aitse "son hafta" guvenilmez.
    if (
      week &&
      (f.matchday == null || (f.matchday >= week.matchday && !openMatchdays.has(f.matchday)))
    ) {
      weekStale = true;
    }
  }

  return {
    week: weekStale ? null : weekAnswer(week),
    weekNo: week?.matchday ?? null,
    resolveTeam,
    teams,
    staleTeams,
    history,
    hasHistory: history.some((m) => m.opening) && history.some((m) => m.closing),
  };
}

/** Yalnizca yerel veriden (API istegi ATMADAN) puanlama girdilerini hazirlar. */
export async function loadPredictionData(): Promise<PredictionData> {
  const eligible = await getEligibleLeagueIds();
  await ensureWeekStats(CURRENT_SEASON);
  const weekRows = await getWeekStats(CURRENT_SEASON);

  const now = Date.now();
  const matches: Candidate[] = [];
  const leagues = new Map<number, LeagueContext>();
  const odds: Record<string, LoadedOdds> = {};
  /** Ayni ulkenin ligleri havuzu paylasir. */
  const historyByScope = new Map<string, PastOdds[]>();
  let fixtureLeagues = 0;

  for (const leagueId of eligible) {
    const fixtures = await peekLeagueFixtures(leagueId);
    if (!fixtures) continue;
    fixtureLeagues++;
    const upcoming = fixtures.filter(
      (f) => f.status === 'scheduled' && inHorizon(f.utcDate, MAX_DAYS, now),
    );
    if (upcoming.length === 0) continue;

    const scope = oddsScope(leagueId);
    const scopeKey = scope.join(',');
    let history = historyByScope.get(scopeKey);
    if (!history) {
      history = await getOddsHistory(scope, HISTORY_SEASONS);
      historyByScope.set(scopeKey, history);
    }
    leagues.set(
      leagueId,
      await buildLeagueContext(
        leagueId,
        fixtures,
        weekRows.filter((w) => w.league_id === leagueId),
        history,
      ),
    );

    for (const f of upcoming) {
      matches.push({
        id: f.id,
        leagueId,
        utcDate: f.utcDate,
        homeName: f.homeName,
        awayName: f.awayName,
      });
      const cached = await peekFixtureOdds(f.id);
      if (cached) odds[f.id] = { odds: cached.odds, fetchedAt: cached.fetchedAt };
    }
  }

  return { matches, leagues, odds, eligibleLeagues: eligible.length, fixtureLeagues };
}

export interface RefreshProgress {
  phase: 'fixtures' | 'odds';
  done: number;
  total: number;
}

export interface RefreshHooks {
  cancelled: () => boolean;
  onProgress: (progress: RefreshProgress) => void;
  /** Fiksturler bitti: guncel yerel veri. */
  onData: (data: PredictionData) => void;
  onOdds: (matchId: string, odds: LoadedOdds) => void;
}

/** Devam etmenin anlami olmayan hatalar (kota bitti, baglanti yok). */
const isFatal = (e: unknown) => isQuotaBlocked() || isQuotaError(e) || isTransientApiError(e);

/**
 * "Hesapla": (1) uygun liglerin fiksturunu alir, eksik sonuc varsa DB'ye ceker;
 * (2) secili araliktaki puanlanabilecek maclarin oranini alir. Taze onbellek icin istek
 * atilmaz. Kota/baglanti hatasinda firlatir; tek tek basarisiz olanlar sayilip gecilir.
 */
export function refreshPredictionData(
  days: number,
  hooks: RefreshHooks,
): Promise<{ failed: number }> {
  // trackBackgroundWork: istekler arasindaki beklemeler dahil, uygulama arka plana atilsa da surer.
  return trackBackgroundWork(async () => {
    let failed = 0;

    const eligible = await getEligibleLeagueIds();
    for (let i = 0; i < eligible.length; i++) {
      if (hooks.cancelled()) return { failed };
      hooks.onProgress({ phase: 'fixtures', done: i, total: eligible.length });
      const leagueId = eligible[i];
      try {
        const result = await retryTransient(() => getLeagueFixtures(leagueId), hooks.cancelled);
        if (result.stale) {
          if (isQuotaBlocked()) throw new Error(result.error);
          failed++;
        }
        let requested = !result.fromCache;

        const now = Date.now();
        if (result.fixtures.some((f) => f.status === 'scheduled' && inHorizon(f.utcDate, days, now))) {
          const teams = await getTeamSeasonStats(leagueId, CURRENT_SEASON);
          const resolveTeam = createTeamMatcher([...teams.keys()], leagueId);
          if ((await findMissingResults(leagueId, result.fixtures, resolveTeam)).length > 0) {
            if (requested) await sleep(REQUEST_GAP_MS);
            // Sonuclari DB'ye yazar; yeni maclarin IY'si arka plan kuyruguna girer.
            await fetchFixtures(leagueId, CURRENT_SEASON);
            requested = true;
          }
        }
        if (requested) await sleep(REQUEST_GAP_MS);
      } catch (e) {
        if (isFatal(e)) throw e;
        failed++;
      }
    }

    if (hooks.cancelled()) return { failed };
    const data = await loadPredictionData();
    hooks.onData(data);

    const now = Date.now();
    const todo = data.matches
      .filter(
        (m) =>
          inHorizon(m.utcDate, days, now) &&
          localAnswers(m, data.leagues.get(m.leagueId)).missing == null,
      )
      .sort((a, b) => Date.parse(a.utcDate) - Date.parse(b.utcDate));

    for (let i = 0; i < todo.length; i++) {
      if (hooks.cancelled()) break;
      hooks.onProgress({ phase: 'odds', done: i, total: todo.length });
      try {
        const r = await retryTransient(() => loadFixtureOdds(todo[i].id), hooks.cancelled);
        hooks.onOdds(todo[i].id, { odds: r.odds, fetchedAt: r.fetchedAt });
        if (r.network) await sleep(REQUEST_GAP_MS);
      } catch (e) {
        if (isFatal(e)) throw e;
        failed++;
        await sleep(REQUEST_GAP_MS);
      }
    }
    return { failed };
  });
}
