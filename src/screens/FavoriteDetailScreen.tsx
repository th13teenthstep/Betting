import React, { useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
} from 'react-native';
import { useNavigation, useRoute } from '@react-navigation/native';
import type { RouteProp } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { FavoritesStackParamList } from '../types/football';
import { getFavorite, removeFavorite, updateFavoriteNote, type FavoriteRow } from '../db/favoritesRepo';
import leagueMetaJson from '../data/leagueMeta.json';

type MetaEntry = { name: string; country: string; logo: string; flag: string | null };
const LEAGUE_META = leagueMetaJson as unknown as Record<string, MetaEntry>;

const AYLAR = ['Oca', 'Şub', 'Mar', 'Nis', 'May', 'Haz', 'Tem', 'Ağu', 'Eyl', 'Eki', 'Kas', 'Ara'];
function pad(n: number) {
  return String(n).padStart(2, '0');
}
function tarihSaat(iso: string): string {
  const d = new Date(iso);
  return `${d.getDate()} ${AYLAR[d.getMonth()]} ${d.getFullYear()} · ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const NOTE_SAVE_DELAY_MS = 600;

type Route = RouteProp<FavoritesStackParamList, 'FavoriteDetail'>;
type Nav = NativeStackNavigationProp<FavoritesStackParamList, 'FavoriteDetail'>;

/** Yildizlanan bir macin detayi: su an icin sadece serbest not. */
export default function FavoriteDetailScreen() {
  const { matchId } = useRoute<Route>().params;
  const navigation = useNavigation<Nav>();

  const [fav, setFav] = useState<FavoriteRow | null>(null);
  const [note, setNote] = useState('');
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    getFavorite(matchId).then((row) => {
      setFav(row);
      setNote(row?.note ?? '');
    });
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    };
  }, [matchId]);

  const onChangeNote = (text: string) => {
    setNote(text);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      updateFavoriteNote(matchId, text);
    }, NOTE_SAVE_DELAY_MS);
  };

  const cikar = async () => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    await removeFavorite(matchId);
    navigation.goBack();
  };

  if (!fav) return null;

  const meta = LEAGUE_META[String(fav.league_id)];

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      keyboardVerticalOffset={Platform.OS === 'ios' ? 90 : 0}
    >
      <View style={styles.card}>
        <Text style={styles.league}>{meta ? `${meta.flag ?? ''} ${meta.name}` : `Lig ${fav.league_id}`}</Text>
        <Text style={styles.teams}>
          {fav.home_name} - {fav.away_name}
        </Text>
        <Text style={styles.date}>{tarihSaat(fav.utc_date)}</Text>
      </View>

      <View style={styles.noteCard}>
        <Text style={styles.label}>Notların</Text>
        <TextInput
          style={styles.noteInput}
          value={note}
          onChangeText={onChangeNote}
          placeholder="Bu maç hakkında not al…"
          placeholderTextColor="#AAA"
          multiline
          textAlignVertical="top"
        />
      </View>

      <TouchableOpacity style={styles.removeBtn} onPress={cikar} activeOpacity={0.8}>
        <Text style={styles.removeBtnText}>★ Favorilerden çıkar</Text>
      </TouchableOpacity>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#F5F6FA', padding: 12 },
  card: { backgroundColor: '#FFF', borderRadius: 12, padding: 14, marginBottom: 10 },
  league: { fontSize: 12, fontWeight: '700', color: '#1A73E8', marginBottom: 4 },
  teams: { fontSize: 18, fontWeight: '800', color: '#1A1A1A' },
  date: { fontSize: 12, color: '#888', marginTop: 4 },
  noteCard: { backgroundColor: '#FFF', borderRadius: 12, padding: 14, flex: 1 },
  label: { fontSize: 12, fontWeight: '700', color: '#555', marginBottom: 8 },
  noteInput: { flex: 1, fontSize: 14, color: '#222', minHeight: 120 },
  removeBtn: {
    marginTop: 12,
    paddingVertical: 12,
    borderRadius: 10,
    alignItems: 'center',
    backgroundColor: '#FBE9E7',
  },
  removeBtnText: { color: '#C62828', fontWeight: '800', fontSize: 14 },
});
