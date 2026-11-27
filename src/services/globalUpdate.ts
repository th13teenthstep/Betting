import apiCompetitionsJson from '../data/apiCompetitions.json';
import leagueMetaJson from '../data/leagueMeta.json';
import { getCache, setCache } from '../db/apiCacheRepo';
import {
  enqueueNeeds,
  getKnownTeamIdentities,
  getSeasonApiId,
  getStoredMatchesSince,
  toMatchInsert,
  upsertMatches,
} from '../db/matchesRepo';
import { getLatestFinishedDate } from '../db/predictionRepo';
import { ensureDrainRunning } from '../db/syncEngine';
import { CURRENT_SEASON } from '../db/weekStatsRepo';
import { MOCK_COUNTRIES } from '../utils/mockData';
import { planRecentSync, type TeamIdentity } from '../utils/recentSync';
import { createTeamMatcher } from '../utils/teamMatch';
import { trackBackgroundWork } from './backgroundWork';
import { refreshLeagueFixtures } from './fixtureService';
import {
  apiGet,
  describeApiError,
  isQuotaBlocked,
  isQuotaError,
  isTransientApiError,
  retryTransient,
} from './thestatsapi';
import type { TsaSeason, TsaTeamRef } from '../types/thestatsapi';

// ---------------------------------------------------------------------------
// Ulkeler sayfasindaki "Guncelle" dugmesi: BUTUN ligler icin
//  1) fikstur (yaklasan maclar) yenilenir,
//  2) DB'deki son mactan bu yana biten maclarin skorlari yazilir,
//  3) son 7 gunun IY'si / orani eksik maclari kuyrugun ONUNE alinir (arka planda iner).
// Lig basina normalde tek istek. Durum modulde tutulur: ekran degisse de surer.
// ---------------------------------------------------------------------------

const COMPETITIONS = apiCompetitionsJson as Record<string, string>;
const LEAGUE_META = leagueMetaJson as unknown as Record<
  string,
  { source?: string; name: string; country: string }
>;

/** IY/orani eksik maclar bu kadar gun geriye kadar yeniden istenir. */
const RESULT_DAYS = 7;
/** Istekler arasi bekleme: API sinirina (dakikada 12) uygun. */
const REQUEST_GAP_MS = 5500;
const DAY_MS = 24 * 3600 * 1000;
const SEASONS_TTL_MS = 7 * DAY_MS;
const LAST_KEY = 'update:last';

export interface UpdateSummary {
  finishedAt: number;
  /** Yeni yazilan mac sonucu. */
  newResults: number;
  /** IY/orani istenecek mac. */
  queued: number;
  /** Guncellenemeyen lig. */
  failed: number;
  /** false: durduruldu ya da hata ile yarida kaldi. */
  completed: boolean;
}

export interface UpdateState {
  running: boolean;
  stopping: boolean;
  done: number;
  total: number;
  /** Su an guncellenen lig. */
  current: string;
  error: string | null;
  last: UpdateSummary | null;
}

let state: UpdateState = {
  running: false,
  stopping: false,
  done: 0,
  total: 0,
  current: '',
  error: null,
  last: null,
};
const listeners = new Set<(s: UpdateState) => void>();

function set(patch: Partial<UpdateState>): void {
  state = { ...state, ...patch };
  listeners.forEach((l) => l(state));
}

export function getUpdateState(): UpdateState {
  return state;
}

export function subscribeUpdate(listener: (s: UpdateState) => void): () => void {
  listeners.add(listener);
  listener(state);
  return () => {
    listeners.delete(listener);
  };
}

/** Onceki oturumdaki son guncelleme bilgisini yukler. */
export async function loadLastUpdate(): Promise<void> {
  if (state.last) return;
  const cached = await getCache<UpdateSummary>(LAST_KEY);
  if (cached?.data && !state.last) set({ last: cached.data });
}

/** Butun ligler, Ulkeler listesindeki sirayla. */
function allLeagues(): { id: number; label: string }[] {
  const listed = MOCK_COUNTRIES.flatMap((c) =>
    c.leagues.map((l) => ({ id: l.id, label: `${c.name} · ${l.name}` })),
  );
  const seen = new Set(listed.map((l) => l.id));
  const rest = Object.keys(COMPETITIONS)
    .map(Number)
    .filter((id) => !seen.has(id))
    .map((id) => ({ id, label: LEAGUE_META[String(id)]?.name ?? `Lig ${id}` }));
  return [...listed, ...rest].filter((l) => COMPETITIONS[String(l.id)] != null);
}

type Request = <T>(work: () => Promise<T>) => Promise<T>;

async function currentSeasonId(leagueId: number, request: Request): Promise<string | null> {
  const competitionId = COMPETITIONS[String(leagueId)];
  const known = await getSeasonApiId(leagueId, CURRENT_SEASON, competitionId);
  if (known) return known;

  const key = `seasons:${competitionId}`;
  const cached = await getCache<TsaSeason[]>(key);
  let seasons = cached && Date.now() - cached.fetchedAt < SEASONS_TTL_MS ? cached.data : null;
  if (!seasons) {
    const res = await request(() =>
      apiGet<{ data: TsaSeason[] }>(`/football/competitions/${competitionId}/seasons`),
    );
    seasons = res.data;
    await setCache(key, seasons);
  }
  return seasons.find((s) => s.start_year === CURRENT_SEASON)?.id ?? null;
}

/** Dosya kaynakli ligde API takimi DB'deki kimlige eslenir (bkz. api.ts / syncFileLeagueGap). */
async function teamResolver(leagueId: number): Promise<(team: TsaTeamRef) => TeamIdentity> {
  if (LEAGUE_META[String(leagueId)]?.source !== 'file') {
    return (team) => ({ id: team.id, name: team.name, known: true });
  }
  const known = await getKnownTeamIdentities(leagueId);
  const match = createTeamMatcher(
    known.map((k) => k.name),
    leagueId,
  );
  const idByName = new Map(known.map((k) => [k.name, k.id]));
  return (team) => {
    const name = match(team.name);
    return name
      ? { id: idByName.get(name)!, name, known: true }
      : { id: team.id, name: team.name, known: false };
  };
}

async function updateLeague(
  leagueId: number,
  request: Request,
): Promise<{ added: number; queued: number }> {
  const nothing = { added: 0, queued: 0 };
  const now = Date.now();
  const recentSince = now - RESULT_DAYS * DAY_MS;
  // Sonuclar DB'deki son mactan itibaren BOSLUKSUZ alinir: uygulamanin diger senkronu
  // "en yeni mac biliniyorsa oncesi de bilinir" varsayar, arada bosluk kalirsa hic dolmaz.
  const latest = await getLatestFinishedDate(leagueId, CURRENT_SEASON);
  const start = latest ? Math.min(Date.parse(latest), recentSince) : recentSince;
  // Bir gun pay: API tarihi UTC, telefonun yerel gunu farkli olabilir.
  const from = new Date(start - DAY_MS);

  const matches = await refreshLeagueFixtures(leagueId, from, request);
  // Bu sezondan hic maci olmayan lige sonuc yazilmaz: lig ilk acildiginda tum sezon
  // cekiliyor, araya birkac hafta yazmak bunu engellerdi.
  if (!latest) return nothing;
  const finished = matches.filter((m) => m.status === 'finished');
  if (finished.length === 0) return nothing;
  const seasonId = await currentSeasonId(leagueId, request);
  const current = finished.filter((m) => m.season_id === seasonId);
  if (current.length === 0) return nothing;

  // Gelen maclarin en eskisini (ve ikiz arama payini) kapsayan DB satirlari.
  const earliest = Math.min(from.getTime(), ...current.map((m) => Date.parse(m.utc_date)));
  const stored = await getStoredMatchesSince(
    leagueId,
    CURRENT_SEASON,
    new Date(earliest - 2 * DAY_MS).toISOString().slice(0, 10),
  );
  const plan = planRecentSync(current, stored, await teamResolver(leagueId), recentSince, now);
  await upsertMatches(
    plan.writes.map(({ match, home, away }) => ({
      ...toMatchInsert(match, leagueId, CURRENT_SEASON),
      home_team_id: home.id,
      home_team_name: home.name,
      away_team_id: away.id,
      away_team_name: away.name,
    })),
  );
  await enqueueNeeds(plan.needs);
  return { added: plan.writes.filter((w) => w.isNew).length, queued: plan.needs.length };
}

let activeRun: { cancelled: boolean } | null = null;

export function stopUpdate(): void {
  if (!activeRun) return;
  activeRun.cancelled = true;
  set({ stopping: true });
}

/** Zaten calisiyorsa hicbir sey yapmaz. Hata firlatmaz; durum `subscribeUpdate` ile izlenir. */
export async function startUpdate(): Promise<void> {
  if (activeRun) return;
  const run = { cancelled: false };
  activeRun = run;
  const leagues = allLeagues();
  set({ running: true, stopping: false, done: 0, total: leagues.length, current: '', error: null });

  const summary = { newResults: 0, queued: 0, failed: 0, completed: false };
  let lastRequestAt = 0;
  const request: Request = async (work) => {
    const wait = lastRequestAt + REQUEST_GAP_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    try {
      return await retryTransient(work, () => run.cancelled);
    } finally {
      lastRequestAt = Date.now();
    }
  };

  try {
    // trackBackgroundWork: uygulama arka plana atilsa da liste sonuna kadar surer.
    await trackBackgroundWork(async () => {
      for (let i = 0; i < leagues.length; i++) {
        if (run.cancelled) return;
        set({ done: i, current: leagues[i].label });
        try {
          const result = await updateLeague(leagues[i].id, request);
          summary.newResults += result.added;
          summary.queued += result.queued;
        } catch (e) {
          // Kota bitti / baglanti yok: kalan ligleri denemenin anlami yok.
          if (isQuotaBlocked() || isQuotaError(e) || isTransientApiError(e)) throw e;
          summary.failed++;
          console.warn(`[Guncelle] lig ${leagues[i].id} guncellenemedi:`, e);
        }
      }
      summary.completed = !run.cancelled;
    });
  } catch (e) {
    if (!run.cancelled) set({ error: describeApiError(e) });
  } finally {
    const last: UpdateSummary = { finishedAt: Date.now(), ...summary };
    await setCache(LAST_KEY, last);
    // Bulunan maclarin IY/orani arka plan kuyrugundan iner (durdurulsa da).
    await ensureDrainRunning().catch((e) => console.warn('[Guncelle] kuyruk baslatilamadi:', e));
    activeRun = null;
    set({ running: false, stopping: false, last });
  }
}
