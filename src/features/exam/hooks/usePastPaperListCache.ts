import { useCallback, useEffect, useRef, useState } from 'react';
import type { PastPaperPaginatedResponse } from '../../../shared/types';
import { examApi } from '../api';

export interface PastPaperQueryState {
  page: number;
  pageSize: number;
  sourceCategory: string;
  year: string;
  semester: string;
  variant: string;
  status: string;
  reviewStatus: string;
  edition: string;
  keyword: string;
}

interface CacheEntry {
  data: PastPaperPaginatedResponse;
  fetchedAt: number;
}

const STALE_MS = 30_000;
const responseCache = new Map<string, CacheEntry>();
const inFlightRequests = new Map<string, Promise<PastPaperPaginatedResponse>>();
let activeCacheUserId = '';

function makeCacheKey(userId: string, courseId: string, q: PastPaperQueryState): string {
  return [
    userId || 'anon',
    courseId,
    q.page,
    q.pageSize,
    q.sourceCategory,
    q.year,
    q.semester,
    q.variant,
    q.status,
    q.reviewStatus,
    q.edition,
    q.keyword.trim().toLowerCase(),
  ].join('|');
}

export function invalidatePastPaperListCache(courseId?: string): void {
  if (!courseId) {
    responseCache.clear();
    return;
  }
  for (const key of Array.from(responseCache.keys())) {
    if (key.includes(`|${courseId}|`)) {
      responseCache.delete(key);
    }
  }
}

export function clearAllPastPaperListCache(): void {
  responseCache.clear();
  inFlightRequests.clear();
}

export function usePastPaperListCache(
  userId: string,
  courseId: string,
  query: PastPaperQueryState
) {
  // Enforce strict per-account isolation on client cache
  if (userId && activeCacheUserId && activeCacheUserId !== userId) {
    clearAllPastPaperListCache();
  }
  if (userId) activeCacheUserId = userId;

  const cacheKey = makeCacheKey(userId, courseId, query);
  const initialHit = responseCache.get(cacheKey);

  const [data, setData] = useState<PastPaperPaginatedResponse | null>(initialHit?.data || null);
  const [loading, setLoading] = useState<boolean>(!initialHit);
  const [revalidating, setRevalidating] = useState<boolean>(false);
  const [error, setError] = useState<string>('');
  const [lastSource, setLastSource] = useState<'cache' | 'network'>(initialHit ? 'cache' : 'network');
  const [lastDurationMs, setLastDurationMs] = useState<number>(0);

  const mountedRef = useRef(true);
  const activeKeyRef = useRef(cacheKey);
  activeKeyRef.current = cacheKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchData = useCallback(
    async (options?: { force?: boolean; silent?: boolean }) => {
      const key = cacheKey;
      const existing = responseCache.get(key);
      const now = Date.now();
      const isFresh = Boolean(existing && now - existing.fetchedAt < STALE_MS);

      if (existing && !options?.force) {
        setData(existing.data);
        setLoading(false);
        setLastSource('cache');
        setLastDurationMs(0);
        if (isFresh) return existing.data;
        // Stale-while-revalidate: render cached data immediately, refresh in background
        setRevalidating(true);
      } else if (!options?.silent) {
        setLoading(true);
      }

      setError('');
      const t0 = performance.now();

      // Deduplicate identical concurrent in-flight requests
      let promise = inFlightRequests.get(key);
      if (!promise || options?.force) {
        promise = examApi
          .listPastPapersPaginated(courseId, {
            page: query.page,
            pageSize: query.pageSize,
            sourceCategory: query.sourceCategory,
            year: query.year,
            semester: query.semester,
            variant: query.variant,
            status: query.status,
            reviewStatus: query.reviewStatus,
            edition: query.edition,
            keyword: query.keyword,
          })
          .finally(() => {
            if (inFlightRequests.get(key) === promise) {
              inFlightRequests.delete(key);
            }
          });
        inFlightRequests.set(key, promise);
      }

      try {
        const res = await promise;
        responseCache.set(key, { data: res, fetchedAt: Date.now() });
        if (mountedRef.current && activeKeyRef.current === key) {
          setData(res);
          setLastSource(existing && !options?.force ? 'cache' : 'network');
          setLastDurationMs(Math.round(performance.now() - t0));
        }
        return res;
      } catch (err) {
        if (mountedRef.current && activeKeyRef.current === key) {
          setError((err as Error).message || '加载原卷列表失败');
        }
        return null;
      } finally {
        if (mountedRef.current && activeKeyRef.current === key) {
          setLoading(false);
          setRevalidating(false);
        }
      }
    },
    [
      cacheKey,
      courseId,
      query.edition,
      query.keyword,
      query.page,
      query.pageSize,
      query.reviewStatus,
      query.semester,
      query.sourceCategory,
      query.status,
      query.variant,
      query.year,
    ]
  );

  useEffect(() => {
    void fetchData();
  }, [fetchData]);

  const refresh = useCallback(
    async (invalidateCourse = true) => {
      if (invalidateCourse) invalidatePastPaperListCache(courseId);
      await fetchData({ force: true, silent: Boolean(data) });
    },
    [courseId, data, fetchData]
  );

  return {
    data,
    loading,
    revalidating,
    error,
    lastSource,
    lastDurationMs,
    refresh,
  };
}
