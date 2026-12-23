export interface ApiErrorBody {
  /** Machine-readable error code (mapped via `errors` i18n namespace in web-ui). */
  code: string;
  /** Interpolation params for the localized error message. */
  params?: Record<string, string | number>;
  /** Fallback human-readable message rendered in the request locale. */
  error: string;
}

export interface NoticeMetadata {
  noticeCode?: string;
  noticeParams?: Record<string, string | number>;
}
