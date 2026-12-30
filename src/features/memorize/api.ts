import { api } from '../../shared/api/client';

export const memorizeApi = {
  sync: (courseId: string) =>
    api.post<{ ok?: boolean; inserted: number; total: number }>(`/api/hub/memorize/course/${courseId}/sync`),
  listCards: <T = unknown>(courseId: string, filter = 'all') =>
    api.get<T[]>(`/api/hub/memorize/course/${courseId}/cards?filter=${encodeURIComponent(filter)}`),
  createCard: (courseId: string, payload: { front: string; backFull: string; keywords: string[] }) =>
    api.post<{ ok: boolean; id: string }>(`/api/hub/memorize/course/${courseId}/cards`, payload),
  toggleFavorite: (cardId: string, isFavorite: boolean) =>
    api.patch<{ ok: boolean }>(`/api/hub/memorize/cards/${cardId}/favorite`, { isFavorite }),
  reviewCard: (cardId: string, payload: { rating: 1 | 2 | 3 | 4; mode: string; userInput: string }) =>
    api.post<{ masteryState: string; nextReviewAt: string }>(`/api/hub/memorize/cards/${cardId}/review`, payload),
  aiCheck: (cardId: string, userInput: string) =>
    api.post<{
      scorePercent: number;
      matchedKeywords: string[];
      missingKeywords: string[];
      feedback: string;
    }>(`/api/hub/memorize/cards/${cardId}/ai-check`, { userInput }),
};
