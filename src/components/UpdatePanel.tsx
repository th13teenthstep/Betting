import React, { useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { getPriorityQueueCount } from '../db/matchesRepo';
import type { SyncProgressState } from '../db/syncEngine';
import {
  getUpdateState,
  loadLastUpdate,
  startUpdate,
  stopUpdate,
  subscribeUpdate,
} from '../services/globalUpdate';

const pad = (n: number) => String(n).padStart(2, '0');
function zaman(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Ulkeler sayfasinin basligindaki "Guncelle" dugmesi ve durumu. */
export default function UpdatePanel({ sync }: { sync: SyncProgressState }) {
  const [update, setUpdate] = useState(getUpdateState);
  useEffect(() => {
    const unsubscribe = subscribeUpdate(setUpdate);
    loadLastUpdate().catch(() => {});
    return unsubscribe;
  }, []);

  // Son gunlerin maclarindan kuyrukta kalan sayi: kuyruk ilerledikce yeniden okunur.
  const [pending, setPending] = useState(0);
  useEffect(() => {
    let iptal = false;
    getPriorityQueueCount()
      .then((n) => !iptal && setPending(n))
      .catch(() => {});
    return () => {
      iptal = true;
    };
  }, [sync.remaining, sync.active, update.running]);

  const { running, stopping, last } = update;
  const percent = update.total > 0 ? Math.round((100 * update.done) / update.total) : 0;

  return (
    <View style={styles.box}>
      <TouchableOpacity
        onPress={running ? stopUpdate : () => void startUpdate()}
        disabled={stopping}
        activeOpacity={0.8}
        style={[styles.button, stopping && styles.buttonDisabled]}
      >
        <Ionicons name={running ? 'stop' : 'refresh'} size={18} color="#1A73E8" />
        <Text style={styles.buttonText}>
          {stopping ? 'Durduruluyor…' : running ? 'Durdur' : 'Güncelle'}
        </Text>
      </TouchableOpacity>

      {running ? (
        <>
          <View style={styles.track}>
            <View style={[styles.fill, { width: `${percent}%` }]} />
          </View>
          <Text style={styles.text} numberOfLines={1}>
            Ligler güncelleniyor: {Math.min(update.done + 1, update.total)}/{update.total} · {update.current}
          </Text>
        </>
      ) : last ? (
        <Text style={styles.text}>
          Son güncelleme: {zaman(last.finishedAt)}
          {last.completed ? '' : ' (yarıda kaldı)'} · {last.newResults} yeni sonuç
          {last.failed > 0 ? ` · ${last.failed} lig alınamadı` : ''}
        </Text>
      ) : (
        <Text style={styles.text}>
          Tüm liglerde son sonuçları, İY/oranları ve gelecek fikstürü yeniler.
        </Text>
      )}
      {!running && update.error && <Text style={styles.error}>{update.error}</Text>}
      {pending > 0 && (
        <Text style={styles.text}>
          Son maçların İY/oranı {sync.active ? 'yükleniyor' : 'bekliyor'}: {pending} maç kaldı
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { marginTop: 12, gap: 6 },
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: '#FFF',
    borderRadius: 10,
    paddingVertical: 10,
  },
  buttonDisabled: { opacity: 0.5 },
  buttonText: { color: '#1A73E8', fontWeight: '800', fontSize: 14 },
  track: { height: 5, borderRadius: 3, backgroundColor: 'rgba(255,255,255,0.25)', overflow: 'hidden' },
  fill: { height: 5, borderRadius: 3, backgroundColor: '#FFF' },
  text: { fontSize: 12, color: 'rgba(255,255,255,0.9)' },
  error: { fontSize: 12, fontWeight: '700', color: '#FFE082' },
});
