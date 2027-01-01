/**
 * Lightweight, safe URL query parameter state synchronizer for ExamCraft.
 * Preserves active tab, course, import workbench job/item/filter/file/page across F5 refreshes,
 * and clears private params cleanly on logout or account switch.
 */

export interface AppUrlRouteParams {
  tab?: string;
  courseId?: string;
  importSubTab?: string;
  jobId?: string;
  itemId?: string;
  filter?: string;
  fileIdx?: number;
  pageIdx?: number;
}

export function readUrlRouteParams(): AppUrlRouteParams {
  if (typeof window === 'undefined') return {};
  try {
    const sp = new URLSearchParams(window.location.search);
    const fileIdxRaw = sp.get('fileIdx');
    const pageIdxRaw = sp.get('pageIdx');
    const fileIdx = fileIdxRaw !== null && /^\d+$/.test(fileIdxRaw) ? Number(fileIdxRaw) : undefined;
    const pageIdx = pageIdxRaw !== null && /^\d+$/.test(pageIdxRaw) ? Number(pageIdxRaw) : undefined;
    return {
      tab: sp.get('tab') || undefined,
      courseId: sp.get('courseId') || undefined,
      importSubTab: sp.get('importSubTab') || undefined,
      jobId: sp.get('jobId') || undefined,
      itemId: sp.get('itemId') || undefined,
      filter: sp.get('filter') || undefined,
      fileIdx,
      pageIdx,
    };
  } catch {
    return {};
  }
}

export function patchUrlRouteParams(patch: Partial<Record<keyof AppUrlRouteParams, string | number | null | undefined>>): void {
  if (typeof window === 'undefined') return;
  try {
    const url = new URL(window.location.href);
    const sp = url.searchParams;
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === undefined || v === '') {
        sp.delete(k);
      } else {
        sp.set(k, String(v));
      }
    }
    const nextSearch = sp.toString();
    const nextUrl = `${url.pathname}${nextSearch ? `?${nextSearch}` : ''}${url.hash}`;
    if (nextUrl !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
      window.history.replaceState(window.history.state, '', nextUrl);
    }
  } catch {
    // ignore history errors in sandboxed iframes
  }
}

export function clearUrlRouteParams(): void {
  if (typeof window === 'undefined') return;
  try {
    if (window.location.search) {
      window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.hash}`);
    }
  } catch {
    // ignore
  }
}
