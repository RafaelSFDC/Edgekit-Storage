import { QueryClient, QueryCache, MutationCache } from '@tanstack/react-query';
import { ApiError } from '../services/api';
import { queryKeys } from '../hooks/api/query-keys';

/**
 * React Query client configuration
 * Provides caching, background updates, and error handling
 * Optimized for realtime updates with offline recovery
 */

let _queryClient: QueryClient | null = null;

/**
 * A 401 from any query or mutation means the session is gone.
 * Flip the auth cache so the route guard redirects to /login instead of
 * leaving the user on a protected page with failing requests.
 */
function handleAuthRejection(error: unknown) {
  if (error instanceof ApiError && error.status === 401) {
    queryClient.setQueryData(queryKeys.auth.me(), { authenticated: false });
  }
}

export function getQueryClient(): QueryClient {
  if (!_queryClient) {
    _queryClient = new QueryClient({
      queryCache: new QueryCache({ onError: handleAuthRejection }),
      mutationCache: new MutationCache({ onError: handleAuthRejection }),
      defaultOptions: {
        queries: {
          staleTime: 30 * 1000,
          gcTime: 5 * 60 * 1000,
          retry: (failureCount, error: any) => {
            // Halt retries immediately on client errors (4xx)
            if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
              return false;
            }
            if (error?.status >= 400 && error?.status < 500) {
              return false;
            }
            return failureCount < 3;
          },
          retryDelay: (attemptIndex) =>
            Math.min(1000 * 2 ** attemptIndex, 30000),
          refetchOnWindowFocus: false,
          refetchOnReconnect: false,
          refetchOnMount: false,
        },
        mutations: {
          retry: false,
        },
      },
    });
  }
  return _queryClient;
}

export const queryClient = getQueryClient();

/**
 * Mark active queries as stale when going online.
 * Debounced to avoid thundering herd.
 */
if (typeof window !== 'undefined') {
  let onlineRefetchTimeout: ReturnType<typeof setTimeout> | null = null;
  window.addEventListener('online', () => {
    if (onlineRefetchTimeout) clearTimeout(onlineRefetchTimeout);
    onlineRefetchTimeout = setTimeout(() => {
      queryClient.refetchQueries({ predicate: (q) => q.isStale() });
    }, 800);
  });
}
