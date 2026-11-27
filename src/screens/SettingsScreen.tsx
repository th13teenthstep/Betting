import React, { useCallback, useEffect, useState } from 'react';
import {
  View,
  Text,
  TextInput,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  StyleSheet,
} from 'react-native';
import {
  clearStoredApiKey,
  describeApiError,
  getApiKeyInfo,
  loadStoredQuota,
  refreshQuota,
  saveApiKey,
  subscribeQuota,
  type QuotaInfo,
} from '../services/thestatsapi';
import { exportDatabase, importDatabase } from '../services/dbBackup';

const AYLAR = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'];
const pad = (n: number) => String(n).padStart(2, '0');

function tarih(ms: number): string {
  const d = new Date(ms);
  return `${d.getDate()} ${AYLAR[d.getMonth()]} ${d.getFullYear()}`;
}
function saat(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default function SettingsScreen() {
  const [quota, setQuota] = useState<QuotaInfo | null>(null);
  const [quotaLoading, setQuotaLoading] = useState(true);
  const [quotaErr, setQuotaErr] = useState<string | null>(null);

  const [keyInfo, setKeyInfo] = useState<{ masked: string; source: 'stored' | 'build' | 'none' } | null>(null);
  const [newKey, setNewKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [keyMsg, setKeyMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const reloadKeyInfo = useCallback(() => getApiKeyInfo().then(setKeyInfo), []);

  const yenile = useCallback(async () => {
    setQuotaLoading(true);
    setQuotaErr(null);
    try {
      await refreshQuota();
    } catch (e) {
      setQuotaErr(describeApiError(e));
    } finally {
      setQuotaLoading(false);
    }
  }, []);

  // Kota gosterimi canli: arka plan senkronu dahil her API yanitiyla guncellenir.
  useEffect(() => {
    const unsub = subscribeQuota(setQuota);
    let iptal = false;
    (async () => {
      const known = await loadStoredQuota();
      if (iptal) return;
      // Hic bilgi yoksa (ilk acilis) bir kez sorgula; varsa kota harcamamak icin elle yenilenir.
      if (!known) await yenile();
      else setQuotaLoading(false);
    })();
    reloadKeyInfo();
    return () => {
      iptal = true;
      unsub();
    };
  }, [yenile, reloadKeyInfo]);

  const kaydet = async () => {
    setSaving(true);
    setKeyMsg(null);
    try {
      const q = await saveApiKey(newKey);
      setNewKey('');
      await reloadKeyInfo();
      setQuotaErr(null);
      setKeyMsg({
        ok: true,
        text: q
          ? `Anahtar doğrulandı ve kaydedildi. Aylık kota: ${q.remaining}/${q.limit} kaldı.`
          : 'Anahtar kaydedildi.',
      });
    } catch (e) {
      setKeyMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  };

  const varsayilana = async () => {
    await clearStoredApiKey();
    await reloadKeyInfo();
    setKeyMsg({ ok: true, text: 'Uygulamaya gömülü anahtara dönüldü. Kota bilgisi için “Yenile”ye basın.' });
  };

  const [busy, setBusy] = useState<null | 'export' | 'import'>(null);
  const [backupMsg, setBackupMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const yedekAl = async () => {
    setBusy('export');
    setBackupMsg(null);
    try {
      const r = await exportDatabase();
      if (r) {
        setBackupMsg({ ok: true, text: `Telefona kaydedildi: ${r.folder} → ${r.fileName} (${r.sizeMb} MB).` });
      }
    } catch (e) {
      setBackupMsg({ ok: false, text: `Yedek alınamadı: ${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setBusy(null);
    }
  };

  const yedekYukle = async () => {
    setBusy('import');
    setBackupMsg(null);
    try {
      const r = await importDatabase();
      if (r) {
        setBackupMsg({
          ok: true,
          text:
            `${r.fileName} yüklendi (yedekte ${r.backupMatches} maç). ` +
            `${r.addedMatches} yeni maç eklendi, ${r.updatedMatchesWithData} maçın eksik IY’si tamamlandı, ` +
            `${r.addedFavorites} yeni favori eklendi.`,
        });
      }
    } catch (e) {
      setBackupMsg({ ok: false, text: `Yüklenemedi: ${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setBusy(null);
    }
  };

  const pct = quota && quota.limit > 0 ? Math.max(0, Math.min(100, (100 * quota.remaining) / quota.limit)) : 0;
  const low = quota != null && quota.remaining / Math.max(quota.limit, 1) < 0.1;
  const barColor = quota == null ? '#C5CCD8' : quota.remaining === 0 ? '#C62828' : low ? '#E65100' : '#2E9E4F';

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Aylık API kotası</Text>

        {quota ? (
          <>
            <View style={styles.bigRow}>
              <Text style={[styles.big, { color: barColor }]}>{quota.remaining}</Text>
              <Text style={styles.bigSub}> / {quota.limit} istek kaldı</Text>
            </View>
            <View style={styles.track}>
              <View style={[styles.fill, { width: `${pct}%`, backgroundColor: barColor }]} />
            </View>
            <Text style={styles.meta}>
              Kullanılan: {quota.limit - quota.remaining} · %{Math.round(pct)} kaldı
            </Text>
            {quota.resetAt != null && <Text style={styles.meta}>Yenilenme: {tarih(quota.resetAt)}</Text>}
            <Text style={styles.metaSmall}>
              Son güncelleme: {saat(quota.updatedAt)} (her API isteğiyle kendiliğinden güncellenir)
            </Text>
            {quota.remaining === 0 && (
              <Text style={styles.warn}>Kota doldu: yeni veri alınamaz. Yeni anahtar girin ya da yenilenmeyi bekleyin.</Text>
            )}
          </>
        ) : quotaLoading ? (
          <ActivityIndicator style={{ marginVertical: 16 }} color="#1A73E8" />
        ) : (
          <Text style={styles.meta}>Kota bilgisi henüz alınamadı.</Text>
        )}

        {quotaErr && <Text style={styles.warn}>{quotaErr}</Text>}

        <TouchableOpacity style={[styles.btnLight, quotaLoading && { opacity: 0.5 }]} onPress={yenile} disabled={quotaLoading}>
          <Text style={styles.btnLightText}>↻ Şimdi yenile (1 istek harcar)</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>API anahtarı</Text>
        <Text style={styles.meta}>
          Kullanılan: <Text style={styles.mono}>{keyInfo?.masked ?? '…'}</Text>
          {keyInfo?.source === 'stored' ? '  (Ayarlar’dan girildi)' : keyInfo?.source === 'build' ? '  (uygulamaya gömülü)' : ''}
        </Text>

        <TextInput
          style={styles.input}
          value={newKey}
          onChangeText={(t) => {
            setNewKey(t);
            setKeyMsg(null);
          }}
          placeholder="Yeni API anahtarını yapıştırın"
          placeholderTextColor="#9AA3B2"
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          editable={!saving}
        />
        <TouchableOpacity
          style={[styles.btn, (saving || newKey.trim().length === 0) && { opacity: 0.5 }]}
          onPress={kaydet}
          disabled={saving || newKey.trim().length === 0}
        >
          {saving ? <ActivityIndicator color="#FFF" /> : <Text style={styles.btnText}>Doğrula ve kaydet</Text>}
        </TouchableOpacity>
        <Text style={styles.metaSmall}>Kaydetmeden önce anahtar 1 istekle doğrulanır; geçersizse mevcut anahtar korunur.</Text>

        {keyMsg && <Text style={keyMsg.ok ? styles.ok : styles.warn}>{keyMsg.text}</Text>}

        {keyInfo?.source === 'stored' && (
          <TouchableOpacity style={styles.btnLight} onPress={varsayilana}>
            <Text style={styles.btnLightText}>Gömülü anahtara dön</Text>
          </TouchableOpacity>
        )}
      </View>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>Veri yedeği (DB dosyası)</Text>
        <Text style={styles.meta}>
          Kota bitmeden ya da yeni APK kurmadan önce o ana kadar çekilen maçları, IY/oranları ve favorileri
          dosya olarak alın; sonra buradan geri yükleyin.
        </Text>

        <TouchableOpacity style={[styles.btn, busy && { opacity: 0.5 }]} onPress={yedekAl} disabled={busy != null}>
          {busy === 'export' ? <ActivityIndicator color="#FFF" /> : <Text style={styles.btnText}>⬇ DB dosyasını telefona indir</Text>}
        </TouchableOpacity>
        <Text style={styles.metaSmall}>
          Dosya telefonun İndirilenler (Download) klasörüne kaydedilir; Dosyalar uygulamasından
          bulabilirsiniz. API anahtarınız dosyaya KONMAZ.
        </Text>

        <TouchableOpacity style={[styles.btnLight, busy && { opacity: 0.5 }]} onPress={yedekYukle} disabled={busy != null}>
          {busy === 'import' ? <ActivityIndicator color="#1A73E8" /> : <Text style={styles.btnLightText}>⬆ Yedekten yükle ve güncelle</Text>}
        </TouchableOpacity>
        <Text style={styles.metaSmall}>
          Mevcut veri silinmez: eksik maçlar eklenir, boş IY/oranlar tamamlanır, favoriler birleştirilir. Önce
          daha önce indirdiğiniz .db dosyasını seçin.
        </Text>

        {backupMsg && <Text style={backupMsg.ok ? styles.ok : styles.warn}>{backupMsg.text}</Text>}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#F5F6FA' },
  content: { padding: 12, gap: 12, paddingBottom: 40 },
  card: { backgroundColor: '#FFF', borderRadius: 12, padding: 14, borderWidth: 1, borderColor: '#E3E8F0', gap: 6 },
  cardTitle: { fontSize: 15, fontWeight: '800', color: '#1A73E8', marginBottom: 4 },
  bigRow: { flexDirection: 'row', alignItems: 'baseline' },
  big: { fontSize: 38, fontWeight: '800', fontVariant: ['tabular-nums'] },
  bigSub: { fontSize: 15, color: '#667085', fontWeight: '600' },
  track: { height: 10, borderRadius: 5, backgroundColor: '#E8EEF9', overflow: 'hidden', marginTop: 6 },
  fill: { height: 10, borderRadius: 5 },
  meta: { fontSize: 13, color: '#555' },
  metaSmall: { fontSize: 11, color: '#8A8F98' },
  mono: { fontFamily: 'monospace', fontWeight: '700', color: '#222' },
  warn: { fontSize: 12.5, color: '#C62828' },
  ok: { fontSize: 12.5, color: '#2E7D32' },
  input: {
    marginTop: 8,
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 9,
    fontSize: 14,
    color: '#222',
    backgroundColor: '#FAFBFD',
  },
  btn: { marginTop: 6, backgroundColor: '#1A73E8', borderRadius: 8, paddingVertical: 11, alignItems: 'center' },
  btnText: { color: '#FFF', fontWeight: '700', fontSize: 14 },
  btnLight: { marginTop: 8, backgroundColor: '#E8EEF9', borderRadius: 8, paddingVertical: 9, alignItems: 'center' },
  btnLightText: { color: '#1A73E8', fontWeight: '700', fontSize: 13 },
});
