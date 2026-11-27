import React, { useCallback, useState } from 'react';
import { View, Text, FlatList, TouchableOpacity, StyleSheet } from 'react-native';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { FavoritesStackParamList } from '../types/football';
import { getFavorites, type FavoriteRow } from '../db/favoritesRepo';
import leagueMetaJson from '../data/leagueMeta.json';

type MetaEntry = { name: string; country: string; logo: string; flag: string | null };
const LEAGUE_META = leagueMetaJson as unknown as Record<string, MetaEntry>;

const AYLAR = ['Oca', 'Şub', 'Mar', 'Nis', 'May', 'Haz', 'Tem', 'Ağu', 'Eyl', 'Eki', 'Kas', 'Ara'];
function pad(n: number) {
  return String(n).padStart(2, '0');
}
function tarihSaat(iso: string): string {
  const d = new Date(iso);
  return `${d.getDate()} ${AYLAR[d.getMonth()]} · ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

type Nav = NativeStackNavigationProp<FavoritesStackParamList, 'FavoritesList'>;

/** Fikstur'den yildizlanan maclarin listesi. */
export default function FavoritesListScreen() {
  const navigation = useNavigation<Nav>();
  const [favorites, setFavorites] = useState<FavoriteRow[] | null>(null);

  useFocusEffect(
    useCallback(() => {
      let iptal = false;
      getFavorites().then((rows) => {
        if (!iptal) setFavorites(rows);
      });
      return () => {
        iptal = true;
      };
    }, []),
  );

  if (favorites === null) return null;

  if (favorites.length === 0) {
    return (
      <View style={styles.empty}>
        <Text style={styles.emptyText}>Henüz favori maç yok.</Text>
        <Text style={styles.emptySub}>
          Fikstür sekmesinde bir maç kartındaki ☆ ikonuna dokunarak buraya ekleyebilirsin.
        </Text>
      </View>
    );
  }

  return (
    <FlatList
      style={styles.screen}
      contentContainerStyle={styles.list}
      data={favorites}
      keyExtractor={(f) => f.match_id}
      renderItem={({ item }) => {
        const meta = LEAGUE_META[String(item.league_id)];
        return (
          <TouchableOpacity
            style={styles.row}
            activeOpacity={0.6}
            onPress={() => navigation.navigate('FavoriteDetail', { matchId: item.match_id })}
          >
            <View style={styles.rowTop}>
              <Text style={styles.league} numberOfLines={1}>
                {meta ? `${meta.flag ?? ''} ${meta.name}` : `Lig ${item.league_id}`}
              </Text>
              <Text style={styles.date}>{tarihSaat(item.utc_date)}</Text>
            </View>
            <Text style={styles.teams} numberOfLines={1}>
              {item.home_name} - {item.away_name}
            </Text>
            {item.note.trim().length > 0 && (
              <Text style={styles.note} numberOfLines={1}>
                📝 {item.note.trim()}
              </Text>
            )}
          </TouchableOpacity>
        );
      }}
    />
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#F5F6FA' },
  list: { padding: 8, paddingBottom: 30 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 30, backgroundColor: '#F5F6FA', gap: 8 },
  emptyText: { fontSize: 16, fontWeight: '700', color: '#555' },
  emptySub: { fontSize: 13, color: '#888', textAlign: 'center' },
  row: {
    backgroundColor: '#FFF',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginVertical: 3,
  },
  rowTop: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 4 },
  league: { flex: 1, fontSize: 11, fontWeight: '700', color: '#1A73E8', marginRight: 6 },
  date: { fontSize: 11, color: '#888', fontWeight: '600' },
  teams: { fontSize: 14, fontWeight: '700', color: '#1A1A1A' },
  note: { fontSize: 12, color: '#888', marginTop: 3 },
});
