import React from 'react';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import type { FavoritesStackParamList } from '../types/football';
import FavoritesListScreen from '../screens/FavoritesListScreen';
import FavoriteDetailScreen from '../screens/FavoriteDetailScreen';

const Stack = createNativeStackNavigator<FavoritesStackParamList>();

const HEADER = {
  headerStyle: { backgroundColor: '#1A73E8' },
  headerTintColor: '#FFF',
  headerTitleStyle: { fontWeight: '700' as const, fontSize: 18 },
  headerBackTitle: 'Geri',
};

/** Favoriler sekmesi: yildizlanan maclarin listesi -> detay (not). */
export default function FavoritesNavigator() {
  return (
    <Stack.Navigator screenOptions={{ animation: 'slide_from_right' }}>
      <Stack.Screen
        name="FavoritesList"
        component={FavoritesListScreen}
        options={{ title: 'Favoriler', ...HEADER }}
      />
      <Stack.Screen
        name="FavoriteDetail"
        component={FavoriteDetailScreen}
        options={{ title: 'Maç Detayı', ...HEADER }}
      />
    </Stack.Navigator>
  );
}
