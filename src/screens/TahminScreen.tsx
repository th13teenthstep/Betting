import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, FlatList, TouchableOpacity, StyleSheet } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import ApiLoadingBar from '../components/ApiLoadingBar';
import SyncProgressBar from '../components/SyncProgressBar';
import ToleranceChips from '../components/ToleranceChips';
import { useSyncProgress } from '../hooks/useSyncProgress';
import { isOddsStale } from '../services/analysisApi';
import {
  loadPredictionData,
  refreshPredictionData,
  REQUEST_GAP_MS,
  type PredictionData,
  type RefreshProgress,
} from '../services/predictionService';
import { describeApiError } from '../services/thestatsapi';
import {
  inHorizon,
  oddsTriple,
  rankMatches,
  type HiddenReason,
  type OddsKind,
  type ScoredMatch,
} from '../utils/reversalScore';
import { MOCK_COUNTRIES } from '../utils/mockData';
import leagueMetaJson from '../data/leagueMeta.json';

const LEAGUE_META = leagueMetaJson as unknown as Record<string, { name: string; country: string }>;

/** Lig id -> "bayrak ulke · lig" (uygulamanin lig listesindeki adlarla). */
const LEAGUE_TITLES = new Map<number, string>(
  MOCK_COUNTRIES.flatMap((c) =>
    c.leagues.map((l): [number, string] => [l.id, `${c.flag} ${c.name} · ${l.name}`]),
  ),
);
function leagueTitle(leagueId: number): string {
  const meta = LEAGUE_META[String(leagueId)];
  return LEAGUE_TITLES.get(leagueId) ?? (meta ? `${meta.country} · ${meta.name}` : '');
}

/** Sekmeye donuste yerel veriyi yeniden okumak icin gereken en az sure. */
const FOCUS_RELOAD_MS = 60 * 1000;

const DAY_OPTIONS = [
  { days: 1, label: 'Bugün' },
  { days: 3, label: '3 gün' },
  { days: 7, label: '7 gün' },
];

const HIDDEN_LABEL: Record<HiddenReason, string> = {
  pending: 'maçın oranı henüz yüklenmedi ("Hesapla"ya basın)',
  score: 'maçın kombinasyonu puan tablosunda yok',
  week: 'maçta ligin son haftasının İY verisi eksik ya da güncel değil',
  team: 'maçta takım verisi eksik ya da güncel değil',
  history: 'maçta geçmiş oran verisi yok',
  odds: 'maçın Bet365 açılış/güncel oranı yok',
};

const GUNLER = ['Paz', 'Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt'];
const AYLAR = ['Oca', 'Şub', 'Mar', 'Nis', 'May', 'Haz', 'Tem', 'Ağu', 'Eyl', 'Eki', 'Kas', 'Ara'];
const pad = (n: number) => String(n).padStart(2, '0');

function macZamani(iso: string): string {
  const d = new Date(iso);
  return `${GUNLER[d.getDay()]} ${d.getDate()} ${AYLAR[d.getMonth()]} · ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function alinmaZamani(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function scoreColor(score: number): string {
  if (score >= 8) return '#2E7D32';
  if (score >= 5) return '#EF6C00';
  return '#78828F';
}

function QueryChip({ label, found, detail }: { label: string; found: boolean; detail?: string }) {
  return (
    <View style={[styles.query, found && styles.queryFound]}>
      <Text style={[styles.queryText, found && styles.queryTextFound]}>
        {label}: {found ? 'var' : 'yok'}
        {detail ? ` ${detail}` : ''}
      </Text>
    </View>
  );
}

const PredictionCard = React.memo(function PredictionCard({ item }: { item: ScoredMatch }) {
  const stale = isOddsStale(item.oddsAt);
  const odds = (kind: OddsKind) =>
    oddsTriple(item.odds, kind)
      ?.map((v) => v.toFixed(2))
      .join(' / ') ?? '–';
  return (
    <View style={styles.card}>
      <View style={styles.cardTop}>
        <View style={[styles.score, { backgroundColor: scoreColor(item.score) }]}>
          <Text style={styles.scoreValue}>{item.score}</Text>
          <Text style={styles.scoreLabel}>puan</Text>
        </View>
        <View style={styles.cardInfo}>
          <Text style={styles.league} numberOfLines={1}>
            {leagueTitle(item.match.leagueId)}
          </Text>
          <Text style={styles.teams}>
            {item.match.homeName} - {item.match.awayName}
          </Text>
          <Text style={styles.time}>{macZamani(item.match.utcDate)}</Text>
        </View>
      </View>

      <View style={styles.queries}>
        <QueryChip label={`${item.weekNo}. hafta`} found={item.week} />
        <QueryChip
          label="Takım"
          found={item.team}
          detail={item.team ? `(ev ${item.homeReversals} · dep ${item.awayReversals})` : undefined}
        />
        <QueryChip
          label="Açılış"
          found={item.opening.reversals > 0}
          detail={`${item.opening.reversals}/${item.opening.total}`}
        />
        <QueryChip
          label="Kapanış"
          found={item.closing.reversals > 0}
          detail={`${item.closing.reversals}/${item.closing.total}`}
        />
      </View>

      <Text style={styles.odds}>
        Açılış {odds('opening')} {'   '}Güncel {odds('closing')}
      </Text>
      <Text style={[styles.oddsAt, stale && styles.oddsStale]}>
        {stale ? 'Eski oran! Son alınan: ' : 'Oran alındı: '}
        {alinmaZamani(item.oddsAt)}
      </Text>
    </View>
  );
});

const renderItem = ({ item }: { item: ScoredMatch }) => <PredictionCard item={item} />;
const keyExtractor = (item: ScoredMatch) => item.match.id;

/**
 * "Tahmin" sekmesi: yaklasan maclari 4 sorguya gore puanlayip (10 -> 1) siralar.
 * Ekran acilinca yalnizca yerel veri kullanilir; API istegi "Hesapla" ile atilir.
 */
export default function TahminScreen() {
  const [days, setDays] = useState(3);
  const [tolerance, setTolerance] = useState(0.1);
  const [data, setData] = useState<PredictionData | null>(null);
  const [progress, setProgress] = useState<RefreshProgress | null>(null);
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  /** Suren "Hesapla" islemi. */
  const runRef = useRef<{ cancelled: boolean } | null>(null);
  /** Gec biten eski bir okuma yenisinin ustune yazmasin. */
  const loadSeq = useRef(0);
  const loadedAt = useRef(0);

  const reload = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const next = await loadPredictionData();
      if (seq !== loadSeq.current) return;
      loadedAt.current = Date.now();
      setData(next);
    } catch (e) {
      console.warn('[Tahmin] veri okunamadi:', e);
      if (seq === loadSeq.current) setError(describeApiError(e));
    }
  }, []);

  // Sekmeye donuste: baska ekranlarda inen sonuc/oranlar da hesaba katilsin. Okuma binlerce
  // satir getirdigi icin her hizli sekme gecisinde tekrarlanmaz.
  useFocusEffect(
    useCallback(() => {
      if (!runRef.current && Date.now() - loadedAt.current > FOCUS_RELOAD_MS) void reload();
    }, [reload]),
  );

  // Arka plan IY dolgusu bitince yeniden oku.
  const sync = useSyncProgress();
  const wasSyncActive = useRef(false);
  useEffect(() => {
    if (wasSyncActive.current && !sync.active && !runRef.current) void reload();
    wasSyncActive.current = sync.active;
  }, [sync.active, reload]);

  useEffect(
    () => () => {
      if (runRef.current) runRef.current.cancelled = true;
    },
    [],
  );

  const start = async () => {
    if (runRef.current) return;
    const run = { cancelled: false };
    runRef.current = run;
    setRunning(true);
    setStopping(false);
    setError(null);
    setNote(null);
    try {
      const { failed } = await refreshPredictionData(days, {
        cancelled: () => run.cancelled,
        onProgress: setProgress,
        onData: (next) => {
          loadSeq.current++;
          setData(next);
        },
        onOdds: (id, odds) =>
          setData((prev) => prev && { ...prev, odds: { ...prev.odds, [id]: odds } }),
      });
      if (failed > 0) {
        setNote(`${failed} istek başarısız oldu; "Hesapla" ile tekrar deneyebilirsiniz.`);
      }
    } catch (e) {
      if (!run.cancelled) setError(describeApiError(e));
    } finally {
      runRef.current = null;
      setRunning(false);
      setProgress(null);
      void reload();
    }
  };

  const stop = () => {
    if (!runRef.current) return;
    runRef.current.cancelled = true;
    setStopping(true);
  };

  const ranked = useMemo(() => {
    if (!data) return null;
    const now = Date.now();
    const visible = data.matches.filter((m) => inHorizon(m.utcDate, days, now));
    return { total: visible.length, ...rankMatches(visible, data.leagues, data.odds, tolerance) };
  }, [data, days, tolerance]);

  const hiddenLines = ranked
    ? (Object.keys(HIDDEN_LABEL) as HiddenReason[])
        .filter((reason) => ranked.hidden[reason] > 0)
        .map((reason) => `• ${ranked.hidden[reason]} ${HIDDEN_LABEL[reason]}`)
    : [];

  let empty: string | null = null;
  if (data && ranked && ranked.rows.length === 0) {
    if (data.eligibleLeagues === 0) empty = 'Bu sezon İY verisi olan lig bulunamadı.';
    else if (data.fixtureLeagues === 0) empty = 'Henüz fikstür yüklenmedi. "Hesapla" düğmesine basın.';
    else if (ranked.total === 0) empty = 'Seçili aralıkta bilinen maç yok. "Hesapla" ile fikstürü yenileyin.';
    else empty = 'Seçili aralıkta puan alan maç yok.';
  }

  const header = (
    <View>
      <SyncProgressBar state={sync} />
      <View style={styles.panel}>
        <View style={styles.dayRow}>
          {DAY_OPTIONS.map((o) => (
            <TouchableOpacity
              key={o.days}
              onPress={() => setDays(o.days)}
              activeOpacity={0.7}
              style={[styles.dayBtn, days === o.days && styles.dayBtnActive]}
            >
              <Text style={[styles.dayText, days === o.days && styles.dayTextActive]}>{o.label}</Text>
            </TouchableOpacity>
          ))}
        </View>
        <ToleranceChips
          label="Oran toleransı (1 · X · 2 birlikte)"
          value={tolerance}
          onChange={setTolerance}
        />
        <TouchableOpacity
          onPress={running ? stop : start}
          disabled={stopping}
          activeOpacity={0.8}
          style={[styles.mainBtn, running && styles.stopBtn, stopping && styles.btnDisabled]}
        >
          <Text style={styles.mainBtnText}>
            {stopping ? 'Durduruluyor…' : running ? 'Durdur' : 'Hesapla'}
          </Text>
        </TouchableOpacity>
        <Text style={styles.hint}>
          Puan, Excel tablosundaki kriter sırasıdır; olasılık değildir.
        </Text>
      </View>

      <ApiLoadingBar
        visible={running}
        title={progress?.phase === 'odds' ? 'Oranlar alınıyor' : 'Fikstür ve sonuçlar alınıyor'}
        progress={progress ? { ...progress, perItemMs: REQUEST_GAP_MS } : undefined}
      />
      {error && <Text style={styles.error}>{error}</Text>}
      {note && <Text style={styles.note}>{note}</Text>}

      {ranked && ranked.total > 0 && (
        <View style={styles.summary}>
          <Text style={styles.summaryTitle}>
            {ranked.total} maçtan {ranked.rows.length} tanesine puan verildi
          </Text>
          {hiddenLines.map((line) => (
            <Text key={line} style={styles.summaryLine}>
              {line}
            </Text>
          ))}
        </View>
      )}
      {empty && <Text style={styles.empty}>{empty}</Text>}
    </View>
  );

  return (
    <FlatList
      style={styles.screen}
      contentContainerStyle={styles.content}
      data={ranked?.rows ?? []}
      keyExtractor={keyExtractor}
      renderItem={renderItem}
      ListHeaderComponent={header}
    />
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#F5F6FA' },
  content: { paddingBottom: 30 },
  panel: { backgroundColor: '#FFF', borderRadius: 12, padding: 12, margin: 8 },
  dayRow: { flexDirection: 'row', gap: 6 },
  dayBtn: { flex: 1, backgroundColor: '#F0F0F0', borderRadius: 10, paddingVertical: 8, alignItems: 'center' },
  dayBtnActive: { backgroundColor: '#1A73E8' },
  dayText: { fontSize: 13, fontWeight: '700', color: '#555' },
  dayTextActive: { color: '#FFF' },
  mainBtn: { marginTop: 12, backgroundColor: '#1A73E8', borderRadius: 10, paddingVertical: 12, alignItems: 'center' },
  stopBtn: { backgroundColor: '#C62828' },
  btnDisabled: { opacity: 0.5 },
  mainBtnText: { color: '#FFF', fontWeight: '800', fontSize: 14 },
  hint: { fontSize: 11, color: '#888', marginTop: 8, textAlign: 'center' },
  error: { fontSize: 12, color: '#C62828', paddingHorizontal: 12, paddingVertical: 4 },
  note: { fontSize: 12, color: '#E65100', paddingHorizontal: 12, paddingVertical: 4 },
  summary: { paddingHorizontal: 12, paddingBottom: 6 },
  summaryTitle: { fontSize: 13, fontWeight: '800', color: '#555' },
  summaryLine: { fontSize: 11, color: '#888', marginTop: 2 },
  empty: { textAlign: 'center', color: '#888', padding: 30, fontSize: 14 },
  card: { backgroundColor: '#FFF', borderRadius: 12, padding: 10, marginHorizontal: 8, marginBottom: 6 },
  cardTop: { flexDirection: 'row', gap: 10 },
  score: { width: 52, borderRadius: 10, alignItems: 'center', justifyContent: 'center', paddingVertical: 6 },
  scoreValue: { color: '#FFF', fontSize: 22, fontWeight: '800' },
  scoreLabel: { color: '#FFF', fontSize: 10, fontWeight: '600' },
  cardInfo: { flex: 1 },
  league: { fontSize: 11, color: '#777' },
  teams: { fontSize: 15, fontWeight: '800', color: '#1A1A1A', marginTop: 2 },
  time: { fontSize: 12, color: '#1A73E8', fontWeight: '700', marginTop: 2 },
  queries: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 8 },
  query: { backgroundColor: '#F0F0F0', borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4 },
  queryFound: { backgroundColor: '#FFF3E0' },
  queryText: { fontSize: 11, fontWeight: '700', color: '#666' },
  queryTextFound: { color: '#E65100' },
  odds: { fontSize: 12, color: '#444', marginTop: 8, fontVariant: ['tabular-nums'] },
  oddsAt: { fontSize: 10, color: '#999', marginTop: 2 },
  oddsStale: { color: '#C62828', fontWeight: '700' },
});
