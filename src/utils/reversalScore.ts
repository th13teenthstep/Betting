import type { FixtureOdds } from '../types/football';

// ---------------------------------------------------------------------------
// "Tahmin" sekmesinin saf mantigi: Excel'deki 4 sorgu ve puan tablosu.
// DB/API bilmez (veriyi services/predictionService.ts hazirlar).
// Her sorguda `null` = veri eksik, cevap verilemiyor -> mac listede gosterilmez.
// ---------------------------------------------------------------------------

export type OddsKind = 'opening' | 'closing';
/** 1 / X / 2 oranlari. */
export type Triple = [number, number, number];

/** 4 sorgunun cevabi: true = "var" (1/2 ya da 2/1 bulundu). */
export interface Answers {
  /** Sorgu 1: ligin son biten haftasinda var mi? */
  week: boolean;
  /** Sorgu 2: takimlardan biri bu sezon yapti mi? */
  team: boolean;
  /** Sorgu 3: benzer acilis oranli gecmis maclarda var mi? */
  opening: boolean;
  /** Sorgu 4: benzer kapanis (oynanmamis macta guncel) oranli gecmis maclarda var mi? */
  closing: boolean;
}

/**
 * Excel'deki tablo. Anahtar sirasi: hafta, takim, acilis, kapanis (1 = var).
 * 1. sorgu bilerek ters calisir (haftada YOKSA puan yuksek). Tabloda olmayan
 * 6 kombinasyonun puani yoktur: o maclar listelenmez.
 */
const SCORE_TABLE: Record<string, number> = {
  '0111': 10,
  '0110': 9,
  '0101': 8,
  '1111': 7,
  '1110': 6,
  '1101': 5,
  '0011': 4,
  '0010': 3,
  '0001': 2,
  '1011': 1,
};

export function scoreOf(a: Answers): number | null {
  const key = [a.week, a.team, a.opening, a.closing].map((v) => (v ? '1' : '0')).join('');
  return SCORE_TABLE[key] ?? null;
}

export function oddsTriple(odds: FixtureOdds | null, kind: OddsKind): Triple | null {
  const home = odds?.home?.[kind];
  const draw = odds?.draw?.[kind];
  const away = odds?.away?.[kind];
  return home != null && draw != null && away != null ? [home, draw, away] : null;
}

// ---------------------------------------------------------------------------
// Sorgu 1: ligin son biten haftasi
// ---------------------------------------------------------------------------

export interface WeekSummary {
  matchday: number;
  matches_total: number;
  matches_with_ht: number;
  count_12: number;
  count_21: number;
}

/** Tipik haftanin bu oranindan kucuk "haftalar" tek tuk ertelenen/one alinan maclardir. */
const MIN_WEEK_RATIO = 0.4;

/**
 * En son BITMIS hafta. `openMatchdays`: fiksture gore su an oynanmakta olan haftalar.
 * `numbered`: fikstur hafta numarasi veriyor mu? Vermiyorsa eksik gorunen son hafta
 * henuz suruyor sayilir.
 */
export function lastFinishedWeek(
  weeks: WeekSummary[],
  openMatchdays: Set<number>,
  numbered: boolean,
): WeekSummary | null {
  if (weeks.length === 0) return null;
  const sizes = weeks.map((w) => w.matches_total).sort((a, b) => a - b);
  const median = sizes[Math.floor(sizes.length / 2)];
  const newestFirst = [...weeks].sort((a, b) => b.matchday - a.matchday);
  return (
    newestFirst.find(
      (w, i) =>
        w.matches_total >= median * MIN_WEEK_RATIO &&
        !openMatchdays.has(w.matchday) &&
        (numbered || i > 0 || w.matches_total >= median),
    ) ?? null
  );
}

/** Haftada ters donus goruldu ise "var" kesindir; "yok" demek icin tum maclarin IY'si gerekir. */
export function weekAnswer(week: WeekSummary | null): boolean | null {
  if (!week) return null;
  if (week.count_12 + week.count_21 > 0) return true;
  return week.matches_with_ht < week.matches_total ? null : false;
}

// ---------------------------------------------------------------------------
// Sorgu 2: takimlardan biri bu sezon yapti mi?
// ---------------------------------------------------------------------------

export interface TeamSeason {
  played: number;
  withHt: number;
  reversals: number;
}

export interface TeamSide {
  /** null: takim DB'de bulunamadi. */
  stats: TeamSeason | null;
  /** Fiksturde bitmis gorunen bir maci DB'de henuz yok. */
  stale: boolean;
}

/** Biri yaptiysa "var" kesindir; "yok" demek icin iki takimin verisi de tam olmali. */
export function teamAnswer(home: TeamSide, away: TeamSide): boolean | null {
  if ((home.stats?.reversals ?? 0) + (away.stats?.reversals ?? 0) > 0) return true;
  const complete = (s: TeamSide) =>
    s.stats != null && !s.stale && s.stats.withHt === s.stats.played;
  return complete(home) && complete(away) ? false : null;
}

// ---------------------------------------------------------------------------
// Sorgu 3-4: benzer oranli gecmis maclar
// ---------------------------------------------------------------------------

/** Oynanmis (IY'si bilinen) bir macin oranlari ve ters donus bilgisi. */
export interface PastOdds {
  opening: Triple | null;
  closing: Triple | null;
  reversal: boolean;
}

export interface SimilarCount {
  /** 1, X, 2 ucu birden tolerans icinde olan gecmis mac sayisi. */
  total: number;
  /** Bunlardan 1/2 ya da 2/1 bitenler. */
  reversals: number;
}

const EPS = 1e-6;

export function countSimilar(
  history: PastOdds[],
  kind: OddsKind,
  target: Triple,
  tolerance: number,
): SimilarCount {
  const max = tolerance + EPS;
  let total = 0;
  let reversals = 0;
  for (const m of history) {
    const t = m[kind];
    if (
      !t ||
      Math.abs(t[0] - target[0]) > max ||
      Math.abs(t[1] - target[1]) > max ||
      Math.abs(t[2] - target[2]) > max
    ) {
      continue;
    }
    total++;
    if (m.reversal) reversals++;
  }
  return { total, reversals };
}

// ---------------------------------------------------------------------------
// Puanlama ve siralama
// ---------------------------------------------------------------------------

/** Bir ligin maclarini puanlamak icin gereken yerel veri. */
export interface LeagueContext {
  /** Sorgu 1 cevabi ve baktigi hafta. */
  week: boolean | null;
  weekNo: number | null;
  /** API takim adi -> DB takim adi. */
  resolveTeam: (apiName: string) => string | null;
  teams: Map<string, TeamSeason>;
  staleTeams: Set<string>;
  /** Sorgu 3-4 arama havuzu (ulkenin tum ligleri ya da uluslararasi turnuvanin kendisi). */
  history: PastOdds[];
  /** Havuzda hem acilis hem kapanis orani olan mac var mi? */
  hasHistory: boolean;
}

export interface Candidate {
  id: string;
  leagueId: number;
  utcDate: string;
  homeName: string;
  awayName: string;
}

export interface LoadedOdds {
  odds: FixtureOdds | null;
  /** API'den alindigi an (ms epoch). */
  fetchedAt: number;
}

export interface ScoredMatch {
  match: Candidate;
  score: number;
  weekNo: number;
  week: boolean;
  team: boolean;
  homeReversals: number;
  awayReversals: number;
  opening: SimilarCount;
  closing: SimilarCount;
  /** Iki oran sorgusunda bulunan ters donus orani (ayni puandakileri siralar). */
  ratio: number;
  odds: FixtureOdds;
  oddsAt: number;
}

/**
 * week/team/history: yerel veri eksik. pending: oran henuz istenmedi.
 * odds: bu macin orani yok. score: kombinasyon Excel tablosunda yok.
 */
export type HiddenReason = 'week' | 'team' | 'history' | 'pending' | 'odds' | 'score';

type LocalAnswers =
  | { missing: 'week' | 'team' | 'history' }
  | {
      missing: null;
      league: LeagueContext;
      week: boolean;
      weekNo: number;
      team: boolean;
      homeReversals: number;
      awayReversals: number;
    };

/**
 * Macin oranindan bagimsiz kismi. Eksik veri varsa mac zaten listelenmeyecek,
 * o yuzden orani da istenmez (API kotasi harcanmaz).
 */
export function localAnswers(match: Candidate, league: LeagueContext | undefined): LocalAnswers {
  if (!league || league.week == null || league.weekNo == null) return { missing: 'week' };
  const side = (apiName: string): TeamSide => {
    const name = league.resolveTeam(apiName);
    return {
      stats: name != null ? league.teams.get(name) ?? null : null,
      stale: name != null && league.staleTeams.has(name),
    };
  };
  const home = side(match.homeName);
  const away = side(match.awayName);
  const team = teamAnswer(home, away);
  if (team == null) return { missing: 'team' };
  if (!league.hasHistory) return { missing: 'history' };
  return {
    missing: null,
    league,
    week: league.week,
    weekNo: league.weekNo,
    team,
    homeReversals: home.stats?.reversals ?? 0,
    awayReversals: away.stats?.reversals ?? 0,
  };
}

/** Puan (10 -> 1), sonra bulunan ters donus orani, sonra baslama saati. */
export function rankMatches(
  matches: Candidate[],
  leagues: Map<number, LeagueContext>,
  odds: Record<string, LoadedOdds>,
  tolerance: number,
): { rows: ScoredMatch[]; hidden: Record<HiddenReason, number> } {
  const hidden: Record<HiddenReason, number> = {
    week: 0,
    team: 0,
    history: 0,
    pending: 0,
    odds: 0,
    score: 0,
  };
  const rows: ScoredMatch[] = [];

  for (const match of matches) {
    const local = localAnswers(match, leagues.get(match.leagueId));
    if (local.missing) {
      hidden[local.missing]++;
      continue;
    }
    const loaded = odds[match.id];
    if (!loaded) {
      hidden.pending++;
      continue;
    }
    const openTarget = oddsTriple(loaded.odds, 'opening');
    const closeTarget = oddsTriple(loaded.odds, 'closing');
    if (!loaded.odds || !openTarget || !closeTarget) {
      hidden.odds++;
      continue;
    }
    const opening = countSimilar(local.league.history, 'opening', openTarget, tolerance);
    const closing = countSimilar(local.league.history, 'closing', closeTarget, tolerance);
    const score = scoreOf({
      week: local.week,
      team: local.team,
      opening: opening.reversals > 0,
      closing: closing.reversals > 0,
    });
    if (score == null) {
      hidden.score++;
      continue;
    }
    const total = opening.total + closing.total;
    rows.push({
      match,
      score,
      weekNo: local.weekNo,
      week: local.week,
      team: local.team,
      homeReversals: local.homeReversals,
      awayReversals: local.awayReversals,
      opening,
      closing,
      ratio: total > 0 ? (opening.reversals + closing.reversals) / total : 0,
      odds: loaded.odds,
      oddsAt: loaded.fetchedAt,
    });
  }

  rows.sort(
    (a, b) =>
      b.score - a.score ||
      b.ratio - a.ratio ||
      Date.parse(a.match.utcDate) - Date.parse(b.match.utcDate),
  );
  return { rows, hidden };
}

/** Henuz baslamamis ve secili gun araliginda mi? (days=1: telefonun yerel gunune gore bugun) */
export function inHorizon(utcDate: string, days: number, now: number): boolean {
  const end = new Date(now);
  end.setHours(0, 0, 0, 0);
  end.setDate(end.getDate() + days);
  const t = Date.parse(utcDate);
  return t > now && t < end.getTime();
}
