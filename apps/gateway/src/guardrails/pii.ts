import type { ChatCompletionRequest, ChatMessage } from "@tomato-ai/contracts";

export const REDACTED_EMAIL = "[REDACTED_EMAIL]";
export const REDACTED_AADHAAR = "[REDACTED_AADHAAR]";
export const REDACTED_PAN = "[REDACTED_PAN]";
export const REDACTED_PHONE = "[REDACTED_PHONE]";

export interface PiiCounts {
  email: number;
  aadhaar: number;
  pan: number;
  phone: number;
}

export interface TextPiiRedactionResult {
  readonly text: string;
  readonly piiDetected: boolean;
  readonly counts: PiiCounts;
}

export interface RequestPiiRedactionResult {
  readonly sanitizedRequest: ChatCompletionRequest;
  readonly piiDetected: boolean;
  readonly counts: PiiCounts;
}

// 1. Emails first so numeric local parts are never split by phone/Aadhaar matchers.
const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

// 2. Aadhaar BEFORE phone detection so 12-digit Aadhaar values are not mangled as phones.
const AADHAAR_GROUPED_REGEX =
  /(?<![+\dA-Za-z])\d{4}[ \t-]\d{4}[ \t-]\d{4}(?![\dA-Za-z])/g;
const AADHAAR_LABELED_UNGROUPED_REGEX =
  /(?<=\baadhaa?r\b[ \t:#=-]{0,6})\d{12}(?!\d)/gi;
const AADHAAR_BARE_REGEX = /(?<![+\dA-Za-z])[2-9]\d{11}(?![\dA-Za-z])/g;
const INDIAN_COUNTRY_CODE_PHONE_12_REGEX = /^91[6-9]\d{9}$/;

// 3. Indian PAN numbers (uppercase standard format; case-insensitive only when explicitly labeled).
const PAN_REGEX = /(?<![A-Za-z0-9])[A-Z]{5}\d{4}[A-Z](?![A-Za-z0-9])/g;
const PAN_LABELED_REGEX =
  /(?<=\bpan\b[ \t:#=-]{0,6})[A-Za-z]{5}\d{4}[A-Za-z](?![A-Za-z0-9])/gi;

// 4. Phone numbers (Indian & international) using horizontal whitespace only (never cross newlines).
const INTL_PLUS_PHONE_REGEX =
  /(?<![A-Za-z0-9])\+\d{1,3}(?:[ \t.-]?(?:\(\d{1,4}\)|\d{1,4})){1,5}(?![A-Za-z0-9])/g;
const INDIAN_PHONE_REGEX =
  /(?<![A-Za-z0-9+])(?:91[ \t.-]?|0)?[6-9]\d{4}[ \t.-]?\d{5}(?![A-Za-z0-9])/g;
const INDIAN_PHONE_3_3_4_REGEX =
  /(?<![A-Za-z0-9+])91[ \t.-]?[6-9]\d{2}[ \t.-]?\d{3}[ \t.-]?\d{4}(?![A-Za-z0-9])/g;
const NA_LOCAL_PHONE_REGEX =
  /(?<![A-Za-z0-9+])(?:\(\d{3}\)[ \t.-]?|\d{3}[ \t.-])\d{3}[ \t.-]\d{4}(?![A-Za-z0-9])/g;

function countDigits(input: string): number {
  let count = 0;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      count += 1;
    }
  }
  return count;
}

/**
 * Deterministic local PII redactor.
 * Ordering: emails -> Aadhaar -> PAN -> phone numbers.
 * Never returns or logs raw matched PII values.
 */
export function redactTextPii(input: string): TextPiiRedactionResult {
  const counts: PiiCounts = { email: 0, aadhaar: 0, pan: 0, phone: 0 };
  let text = input;

  text = text.replace(EMAIL_REGEX, () => {
    counts.email += 1;
    return REDACTED_EMAIL;
  });

  text = text.replace(AADHAAR_GROUPED_REGEX, () => {
    counts.aadhaar += 1;
    return REDACTED_AADHAAR;
  });

  text = text.replace(AADHAAR_LABELED_UNGROUPED_REGEX, () => {
    counts.aadhaar += 1;
    return REDACTED_AADHAAR;
  });

  text = text.replace(AADHAAR_BARE_REGEX, (match) => {
    // Preserve 12-digit Indian mobile numbers prefixed with country code 91 for the phone pass.
    if (INDIAN_COUNTRY_CODE_PHONE_12_REGEX.test(match)) {
      return match;
    }
    counts.aadhaar += 1;
    return REDACTED_AADHAAR;
  });

  text = text.replace(PAN_REGEX, () => {
    counts.pan += 1;
    return REDACTED_PAN;
  });

  text = text.replace(PAN_LABELED_REGEX, () => {
    counts.pan += 1;
    return REDACTED_PAN;
  });

  text = text.replace(INTL_PLUS_PHONE_REGEX, (match) => {
    const digits = countDigits(match);
    if (digits < 10 || digits > 15) {
      return match;
    }
    counts.phone += 1;
    return REDACTED_PHONE;
  });

  text = text.replace(INDIAN_PHONE_3_3_4_REGEX, (match) => {
    const digits = countDigits(match);
    if (digits !== 12) {
      return match;
    }
    counts.phone += 1;
    return REDACTED_PHONE;
  });

  text = text.replace(INDIAN_PHONE_REGEX, (match) => {
    const digits = countDigits(match);
    if (digits < 10 || digits > 12) {
      return match;
    }
    counts.phone += 1;
    return REDACTED_PHONE;
  });

  text = text.replace(NA_LOCAL_PHONE_REGEX, (match) => {
    if (countDigits(match) !== 10) {
      return match;
    }
    counts.phone += 1;
    return REDACTED_PHONE;
  });

  const piiDetected =
    counts.email > 0 || counts.aadhaar > 0 || counts.pan > 0 || counts.phone > 0;
  return { text, piiDetected, counts };
}

/**
 * Redacts supported text contents across all messages without mutating the input request.
 */
export function redactRequestPii(
  request: ChatCompletionRequest
): RequestPiiRedactionResult {
  const totalCounts: PiiCounts = { email: 0, aadhaar: 0, pan: 0, phone: 0 };
  let piiDetected = false;

  const messages: ChatMessage[] = request.messages.map((msg) => {
    if (typeof msg.content !== "string") {
      return { ...msg };
    }
    const res = redactTextPii(msg.content);
    if (res.piiDetected) {
      piiDetected = true;
      totalCounts.email += res.counts.email;
      totalCounts.aadhaar += res.counts.aadhaar;
      totalCounts.pan += res.counts.pan;
      totalCounts.phone += res.counts.phone;
    }
    return { ...msg, content: res.text } as ChatMessage;
  });

  return {
    sanitizedRequest: {
      ...request,
      messages
    },
    piiDetected,
    counts: totalCounts
  };
}
