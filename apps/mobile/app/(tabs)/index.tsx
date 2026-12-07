import { useState } from 'react';
import { Text, TextInput, View, StyleSheet } from 'react-native';
import { FlashList } from '@shopify/flash-list';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useApp } from '../../src/app-context';

// Same API call and same pagination as the web list (FlashList recycles rows: smooth with thousands).
export default function Employees() {
  const { t, api, prefs } = useApp();
  const [q, setQ] = useState('');
  const query = useInfiniteQuery({
    queryKey: ['employees', q],
    queryFn: ({ pageParam }) => api.employees.list({ q: q || undefined, cursor: pageParam, limit: 100 }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows = query.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <View style={s.root}>
      <TextInput value={q} onChangeText={setQ} placeholder={t('employees.search')} style={s.search} accessibilityLabel={t('employees.search')} />
      <FlashList
        data={rows}
        estimatedItemSize={64}
        keyExtractor={(e) => String(e.id)}
        onEndReached={() => query.hasNextPage && query.fetchNextPage()}
        ListEmptyComponent={<Text style={s.empty}>{query.isLoading ? t('common.loading') : t('employees.empty')}</Text>}
        renderItem={({ item: e }) => (
          <View style={s.row} accessible accessibilityLabel={String(e.full_name_ar)}>
            <Text style={s.name}>{String(prefs.locale === 'en' && e.full_name_en ? e.full_name_en : e.full_name_ar)}</Text>
            <Text style={s.meta}>{String(e.employee_no)} · <Text style={{ writingDirection: 'ltr' }}>{String(e.phone ?? '')}</Text></Text>
          </View>
        )}
      />
    </View>
  );
}

const s = StyleSheet.create({
  root: { flex: 1 },
  search: { margin: 12, borderWidth: 1, borderColor: '#E2E8F0', borderRadius: 10, padding: 12, textAlign: 'auto' },
  row: { paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: '#E2E8F0' },
  name: { fontSize: 16, fontWeight: '600', textAlign: 'left' },   // 'left' = start edge under RTL in React Native
  meta: { fontSize: 13, color: '#475569', marginTop: 2, textAlign: 'left' },
  empty: { textAlign: 'center', marginTop: 40, color: '#475569' },
});
