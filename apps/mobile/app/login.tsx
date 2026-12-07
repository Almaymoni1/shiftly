import { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View, useColorScheme } from 'react-native';
import { router } from 'expo-router';
import { usePreventScreenCapture } from 'expo-screen-capture';
import { ApiError } from '@shiftly/api-client';
import { useApp } from '../src/app-context';

export default function Login() {
  usePreventScreenCapture();   // no screenshots/screen recording of the sign-in screen
  const { t, api, prefs, setLocale } = useApp();
  const dark = useColorScheme() === 'dark';
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [ticket, setTicket] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit() {
    setBusy(true); setError(null);
    try {
      const r = ticket ? await api.auth.verifyMfa(ticket, code) : await api.auth.login(login, password);
      if ('mfaRequired' in r && r.mfaRequired && r.ticket) return setTicket(r.ticket);
      router.replace('/(tabs)');
    } catch (e) {
      setError(!(e instanceof ApiError) ? t('common.networkError') : e.code === 'locked' ? t('auth.locked') : t('auth.invalid'));
    } finally { setBusy(false); }
  }

  const c = dark ? colors.dark : colors.light;
  return (
    <View style={[s.root, { backgroundColor: c.bg }]}>
      <Text style={[s.title, { color: c.text }]}>{t('app.name')}</Text>
      {ticket ? (
        <TextInput value={code} onChangeText={setCode} keyboardType="number-pad" maxLength={6} autoFocus textContentType="oneTimeCode"
                   accessibilityLabel={t('auth.mfaTitle')} placeholder="000000" style={[s.input, s.code, { color: c.text, borderColor: c.border }]} />
      ) : (
        <>
          <TextInput value={login} onChangeText={setLogin} autoCapitalize="none" autoComplete="username" textContentType="username"
                     placeholder={t('auth.loginField')} style={[s.input, { color: c.text, borderColor: c.border }]} />
          <TextInput value={password} onChangeText={setPassword} secureTextEntry autoComplete="current-password" textContentType="password"
                     placeholder={t('auth.password')} style={[s.input, { color: c.text, borderColor: c.border }]} />
        </>
      )}
      {error && <Text accessibilityRole="alert" style={{ color: c.danger }}>{error}</Text>}
      <Pressable accessibilityRole="button" onPress={submit} disabled={busy} style={[s.button, { backgroundColor: c.primary }]}>
        {busy ? <ActivityIndicator color="#fff" /> : <Text style={s.buttonText}>{t('auth.login')}</Text>}
      </Pressable>
      <Pressable onPress={() => setLocale(prefs.locale === 'ar' ? 'en' : 'ar')}><Text style={{ color: c.primary, textAlign: 'center' }}>{t('lang.switch')}</Text></Pressable>
    </View>
  );
}

const colors = {
  light: { bg: '#F8FAFC', text: '#0F172A', border: '#E2E8F0', primary: '#1D4ED8', danger: '#B91C1C' },
  dark: { bg: '#020617', text: '#F1F5F9', border: '#334155', primary: '#60A5FA', danger: '#F87171' },
};
const s = StyleSheet.create({
  root: { flex: 1, justifyContent: 'center', padding: 24, gap: 14 },
  title: { fontSize: 28, fontWeight: '700', textAlign: 'center', marginBottom: 12 },
  input: { borderWidth: 1, borderRadius: 10, padding: 14, fontSize: 16, textAlign: 'auto' },
  code: { textAlign: 'center', fontSize: 24, letterSpacing: 8, writingDirection: 'ltr' },
  button: { borderRadius: 10, padding: 15, alignItems: 'center' },
  buttonText: { color: '#fff', fontWeight: '600', fontSize: 16 },
});
