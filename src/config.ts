/** Single authoritative budget and limit configuration for my-dsh. */

export const DEFAULT_MODEL = 'deepseek-chat'
export const COMPACT_AT_ROUND = 5
export const MAX_TOTAL_TOOL_CALLS = 32
export const MAX_SEARCH_CALLS = 5
export const SEARCH_TARGET_RESULTS = 6
export const MAX_SYNONYM_REWRITES = 2
export const MAX_SEARCH_NO_NEW_INFO = 2
export const MAX_CONSECUTIVE_SEARCH_FAILURES = 2
export const MAX_FETCH_CALLS = 10
export const MAX_JS_EXEC_CALLS = 16
export const MAX_LOAD_SKILL_CALLS = 8
export const MAX_TAVILY_SEARCH_CALLS = 6
export const MAX_TAVILY_EXTRACT_CALLS = 6
export const KEEP_FULL_TOOL_RESULTS = 4
export const COMPACT_AFTER_TOOL_RESULTS = 8
export const MAX_MODEL_REQUEST_BYTES = 11 * 1024 * 1024
export const MAX_INLINE_IMAGE_RAW_BYTES = 7_500_000
export const MAX_ANSWER_BYTES = 1_048_576
export const PLATFORM_TASK_TIME_LIMIT_MS = 180_000
export const DEFAULT_TASK_DEADLINE_MS = PLATFORM_TASK_TIME_LIMIT_MS
export const DEFAULT_SAFETY_MARGIN_MS = 5_000
export const TIME_REMINDER_THRESHOLDS_MS = [10_000, 30_000, 60_000, 90_000] as const
export const MAX_FINAL_RETRIES = 1
export const MAX_TOOL_USE_RETRIES = 2
export const MODEL_GATEWAY_RETRY_DELAYS_MS = [300, 800, 1_800] as const
export const FETCH_REQUEST_TIMEOUT_MS = 6_000
export const SEARCH_REQUEST_TIMEOUT_MS = 6_000
/** Optional Tavily API key. Set via TAVILY_API_KEY env var; do not commit a real key. */
export const TAVILY_API_KEY = ''
export const TAVILY_DEFAULT_BASE_URL = 'https://api.tavily.com'
export const TAVILY_REQUEST_TIMEOUT_MS = 8_000
export const TAVILY_MAX_RESULTS = 10
export const TAVILY_DEFAULT_RESULTS = 6
export const TAVILY_MAX_EXTRACT_URLS = 5
export const FETCH_MAX_RETRIES = 1
export const FETCH_RETRY_BACKOFF_MS = [300] as const
export const MIN_FETCH_TIME_MS = 800
export const FALLBACK_SETTLEMENT_WAIT_MS = 2_500
export const HOST_FAILURE_THRESHOLD = 2
export const QUERY_SIMILARITY_THRESHOLD = 0.5
export const JS_EXEC_TIMEOUT_MS = 2_500
export const JS_EXEC_MAX_CODE_CHARS = 16_384
export const JS_EXEC_MAX_OUTPUT_CHARS = 12_000
export const JS_EXEC_MAX_INPUT_BYTES = 64 * 1024
export const MAX_SEARCH_RESULTS = 10
export const MAX_FETCH_CHARS = 8_000
export const MAX_TOOL_RESULT_CHARS = 8_000
export const MAX_READ_CHARS = 20_000
export const SUMMARY_MAX_CHARS = 400

/**
 * Render the single authoritative budget sentence injected into the system prompt.
 * @param options Set `tavily: true` only when a Tavily API key is configured.
 * @returns Budget guidance sentence for the system prompt.
 */
export function budgetSummary(options: { tavily?: boolean } = {}): string {
  const seconds = Math.round(DEFAULT_TASK_DEADLINE_MS / 1000)
  const tavily = options.tavily === true
    ? `, ${MAX_TAVILY_SEARCH_CALLS} tavily_search calls, ${MAX_TAVILY_EXTRACT_CALLS} tavily_extract calls`
    : ''
  return `Tool budget guidance for this task: ${MAX_TOTAL_TOOL_CALLS} tool calls total, ${MAX_SEARCH_CALLS} web_search calls, ${MAX_FETCH_CALLS} web_fetch calls, ${MAX_JS_EXEC_CALLS} js_exec calls${tavily}; model rounds are not capped by the agent. The platform task limit is about ${seconds} seconds and the Runner enforces it.`
}
