// Mobile token storage: iOS Keychain / Android Keystore through expo-secure-store.
// Tokens are never written to AsyncStorage, files or logs. WHEN_UNLOCKED_THIS_DEVICE_ONLY keeps
// them out of iCloud/Google backups and off other devices.
import * as SecureStore from 'expo-secure-store';
import * as Application from 'expo-application';
import Constants from 'expo-constants';
import { ApiClient, type TokenStore } from '@shiftly/api-client';

const OPTS: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
let access: string | null = null;   // short-lived; memory is enough

export const tokens: TokenStore = {
  getAccess: () => access,
  setAccess: (v) => { access = v; },
  getRefresh: () => SecureStore.getItemAsync('refresh', OPTS),
  setRefresh: async (v) => { if (v) await SecureStore.setItemAsync('refresh', v, OPTS); else await SecureStore.deleteItemAsync('refresh', OPTS); },
};

export function createApi(locale: () => string, onSignedOut: () => void) {
  return new ApiClient({
    baseUrl: String(Constants.expoConfig?.extra?.apiUrl),
    tokens, client: 'mobile', locale, onSignedOut,
    deviceId: Application.getAndroidId?.() ?? undefined,
  });
}
