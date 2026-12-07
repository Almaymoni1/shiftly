import { Tabs } from 'expo-router';
import { useApp } from '../../src/app-context';

export default function TabsLayout() {
  const { t } = useApp();
  return (
    <Tabs>
      <Tabs.Screen name="index" options={{ title: t('nav.employees') }} />
    </Tabs>
  );
}
