import aliasesJson from '../data/teamAliases.json';

/**
 * API (TheStatsAPI) ve dosya kaynakli veritabani (football-data) ayni takimi farkli
 * yazar ("Manchester United" / "Man United"). Bu yardimci, API adini DB'deki ada eslestirir.
 *
 * Sira: (1) acik takma ad tablosu, (2) normalize edilmis tam esitlik,
 * (3) tek adayli icerme ("Charlotte" ⊂ "Charlotte FC"). Belirsizse null doner.
 */

/**
 * normalize(API adi) -> normalize(DB adi). Elle dogrulanmis istisnalar.
 * "<ligId>:<anahtar>" bicimindeki girdi sadece o lig icin gecerlidir ve genel girdiye onceliklidir
 * (orn. Portekiz'in "Vitória SC"si ile Brezilya'nin "Vitória"si ayni anahtara duser).
 */
const ALIASES = aliasesJson as Record<string, string>;

const STOP = new Set(['fc', 'cf', 'sc', 'afc', 'ac', 'fk', 'sk']);

/** `normalize` Android'de her cagrida Java'ya gider (pahali): her ad icin bir kez hesaplanir. */
const keyCache = new Map<string, string>();

export function teamKey(name: string): string {
  let key = keyCache.get(name);
  if (key === undefined) {
    key = name
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/\./g, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .split(' ')
      .filter((t) => t && !STOP.has(t))
      .join('');
    keyCache.set(name, key);
  }
  return key;
}

/**
 * Bir DB ad listesi icin eslestirici: liste BIR KEZ hazirlanir, her API adi bir kez cozulur.
 * Her ad icin listeyi bastan isleyen bir yardimci EKLEMEYIN: kupalarda (yuzlerce takim)
 * Fikstur ekrani her guncellemede saniyelerce donuyordu.
 */
export function createTeamMatcher(
  dbNames: string[],
  leagueId?: number,
): (apiName: string) => string | null {
  const keyed = dbNames.map((n) => ({ n, k: teamKey(n) }));
  const byKey = new Map<string, string>();
  for (const d of keyed) if (!byKey.has(d.k)) byKey.set(d.k, d.n);
  const partialPool = keyed.filter((d) => d.k.length >= 4);
  const resolved = new Map<string, string | null>();

  return (apiName) => {
    const hit = resolved.get(apiName);
    if (hit !== undefined) return hit;

    const k = teamKey(apiName);
    const target = (leagueId != null ? ALIASES[`${leagueId}:${k}`] : undefined) ?? ALIASES[k] ?? k;
    let result = byKey.get(target) ?? null;
    if (result === null && target.length >= 4) {
      const partial = partialPool.filter((d) => d.k.includes(target) || target.includes(d.k));
      if (partial.length === 1) result = partial[0].n;
    }
    resolved.set(apiName, result);
    return result;
  };
}
