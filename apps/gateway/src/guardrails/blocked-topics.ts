import type { ChatCompletionRequest } from "@tomato-ai/contracts";

const NON_ALNUM_RUN_REGEX = /[^\p{L}\p{N}]+/gu;

/**
 * Normalizes text for safe, deterministic word/phrase matching without dynamic RegExp.
 */
export function normalizeForTopicMatch(text: string): string {
  return text.toLowerCase().replace(NON_ALNUM_RUN_REGEX, " ").trim();
}

/**
 * Checks whether any client-supplied message contains a blocked topic word or phrase.
 * Returns only a boolean so callers never accidentally echo internal policy terms or prompt text.
 */
export function hasBlockedTopic(
  request: ChatCompletionRequest,
  blockedTopics: readonly string[]
): boolean {
  if (!blockedTopics || blockedTopics.length === 0) {
    return false;
  }

  const normalizedTopics: string[] = [];
  for (const topic of blockedTopics) {
    const norm = normalizeForTopicMatch(topic);
    if (norm.length > 0) {
      normalizedTopics.push(` ${norm} `);
    }
  }
  if (normalizedTopics.length === 0) {
    return false;
  }

  for (const msg of request.messages) {
    if (typeof msg.content !== "string" || msg.content.length === 0) {
      continue;
    }
    const normContent = normalizeForTopicMatch(msg.content);
    if (normContent.length === 0) {
      continue;
    }
    const padded = ` ${normContent} `;
    for (const needle of normalizedTopics) {
      if (padded.includes(needle)) {
        return true;
      }
    }
  }

  return false;
}
