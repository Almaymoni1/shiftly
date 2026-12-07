// Small stand-in for @tanstack/react-query covering what the pages use:
// useQuery (enabled, refetchInterval), useInfiniteQuery, invalidateQueries.
import { createContext, createElement, useCallback, useContext, useEffect, useRef, useState } from 'react';
export class QueryClient { constructor() { this.subs = new Set(); } invalidateQueries() { for (const s of this.subs) s(); return Promise.resolve(); } }
const Ctx = createContext(null);
export const QueryClientProvider = ({ client, children }) => createElement(Ctx.Provider, { value: client }, children);
export const useQueryClient = () => useContext(Ctx);
const keyOf = (k) => JSON.stringify(k);

export function useQuery({ queryKey, queryFn, enabled = true, refetchInterval }) {
  const qc = useContext(Ctx);
  const [state, setState] = useState({ data: undefined, isLoading: enabled, error: null });
  const fn = useRef(queryFn); fn.current = queryFn;
  const run = useCallback(async () => {
    try { const data = await fn.current(); setState({ data, isLoading: false, error: null }); return { data }; }
    catch (error) { setState((s) => ({ ...s, isLoading: false, error })); return { error }; }
  }, []);
  const key = keyOf(queryKey);
  useEffect(() => { if (enabled) run(); }, [key, enabled, run]);
  useEffect(() => { qc.subs.add(run); return () => qc.subs.delete(run); }, [qc, run]);
  useEffect(() => {
    const ms = typeof refetchInterval === 'function' ? refetchInterval({ state }) : refetchInterval;
    if (!enabled || !ms) return;
    const t = setTimeout(run, ms); return () => clearTimeout(t);
  }, [state, enabled, refetchInterval, run]);
  return { ...state, refetch: run };
}

export function useInfiniteQuery({ queryKey, queryFn, initialPageParam, getNextPageParam }) {
  const [pages, setPages] = useState([]);
  const [isLoading, setLoading] = useState(true);
  const [isFetchingNextPage, setFetching] = useState(false);
  const key = keyOf(queryKey);
  const fn = useRef(queryFn); fn.current = queryFn;
  const [error, setError] = useState(null);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let live = true; setLoading(true); setError(null);
    fn.current({ pageParam: initialPageParam }).then((p) => { if (live) { setPages([p]); setLoading(false); } },
      (e) => { if (live) { setError(e); setLoading(false); } });
    return () => { live = false; };
  }, [key, nonce]);
  const next = pages.length ? getNextPageParam(pages.at(-1)) : undefined;
  const fetchNextPage = useCallback(async () => {
    if (next === undefined || isFetchingNextPage) return;
    setFetching(true);
    const p = await fn.current({ pageParam: next });
    setPages((ps) => [...ps, p]); setFetching(false);
  }, [next, isFetchingNextPage]);
  return { data: pages.length ? { pages } : undefined, isLoading, isError: !!error, error, refetch: () => setNonce((n) => n + 1), hasNextPage: next !== undefined, fetchNextPage, isFetchingNextPage };
}
