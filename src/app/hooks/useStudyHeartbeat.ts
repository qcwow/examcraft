import { useEffect } from 'react';
import { api } from '../../shared/api/client';

/**
 * Sends a 60-second active study time heartbeat for the authenticated user and active course.
 */
export function useStudyHeartbeat(params: {
  authenticated: boolean;
  userId?: string | null;
  courseId?: string | null;
}) {
  const { authenticated, userId, courseId } = params;
  useEffect(() => {
    if (!authenticated || !userId || !courseId) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        api.post('/api/hub/study-time/ping', { courseId, seconds: 60 }).catch(() => {});
      }
    }, 60000);
    return () => clearInterval(timer);
  }, [authenticated, userId, courseId]);
}
