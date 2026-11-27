import { useEffect } from 'react';
import * as Notifications from 'expo-notifications';
import {
  requestNotificationPermission,
  startBackgroundController,
  stopBackgroundSync,
} from '../services/backgroundSync';

/**
 * Yuklemeleri uygulama arka plandayken de surduren foreground service'i yonetir
 * (bkz. services/backgroundSync.ts).
 */
export function useBackgroundSyncGuard(): void {
  useEffect(() => {
    requestNotificationPermission();
    const stopController = startBackgroundController();

    const responseSub = Notifications.addNotificationResponseReceivedListener((resp) => {
      if (resp.actionIdentifier === 'stop') stopBackgroundSync();
    });

    return () => {
      responseSub.remove();
      stopController();
    };
  }, []);
}
