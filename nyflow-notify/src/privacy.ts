import type { OutboundPayload } from "./types.js";

export const DEFAULT_SMALL_CELL_MIN_N = 5;

const FORBIDDEN_KEY_PATTERN =
  /^(hn|vn|cid|national_id|patient_name|full_name|first_name|last_name|card_uid|nfc_uid|uid|research_id|study_subject_id|token|secret|password|authorization)$/i;

const FORBIDDEN_TEXT_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: "HN", re: /\bHN\s*[:=#]?\s*\d{4,10}\b/i },
  { label: "VN", re: /\bVN\s*[:=#]?\s*[A-Z0-9]{6,16}\b/i },
  { label: "THAI_CID", re: /\b\d{1}-\d{4}-\d{5}-\d{2}-\d{1}\b|\b\d{13}\b/ },
  { label: "CARD_UID", re: /\b(?:card_uid|nfc_uid|uid)\s*[:=#]\s*[0-9a-fA-F:-]{6,}\b/i },
  { label: "RESEARCH_ID", re: /\b(?:opd-timer|r2r_subject|research_id)\s*[:=#]\s*\S+/i },
  { label: "SECRET_TOKEN", re: /\b(?:Bearer\s+[A-Za-z0-9._-]{12,}|sk_[A-Za-z0-9]{12,})\b/ },
];

export type OutboundCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/**
 * Enforces small-cell suppression (NYFlow V2 locked rule: n < 5).
 * Returns null for any non-zero count strictly below minN.
 */
export function applySmallCellSuppression(
  count: number,
  minN: number = DEFAULT_SMALL_CELL_MIN_N,
): number | null {
  if (!Number.isFinite(count) || count < 0) return null;
  if (count > 0 && count < minN) return null;
  return count;
}

/**
 * Inspects an arbitrary object tree for forbidden PHI / UID / research keys.
 */
export function findForbiddenKeys(node: unknown, path = "root"): string | null {
  if (node === null || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      const hit = findForbiddenKeys(node[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  for (const [k, v] of Object.entries(node)) {
    if (FORBIDDEN_KEY_PATTERN.test(k)) return `${path}.${k}`;
    const hit = findForbiddenKeys(v, `${path}.${k}`);
    if (hit) return hit;
  }
  return null;
}

function collectTextStrings(node: unknown, out: string[]): void {
  if (typeof node === "string") {
    out.push(node);
    return;
  }
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectTextStrings(item, out);
    return;
  }
  for (const v of Object.values(node)) collectTextStrings(v, out);
}

/**
 * Final outbound allowlist gate before any payload enters outbox or provider adapter.
 */
export function validateOutboundPayload(payload: OutboundPayload): OutboundCheckResult {
  const keyHit = findForbiddenKeys(payload, "payload");
  if (keyHit) {
    return { ok: false, reason: `forbidden_key:${keyHit}` };
  }
  const texts: string[] = [payload.text];
  if (payload.flex) collectTextStrings(payload.flex, texts);
  for (const text of texts) {
    for (const rule of FORBIDDEN_TEXT_PATTERNS) {
      if (rule.re.test(text)) {
        return { ok: false, reason: `forbidden_pattern:${rule.label}` };
      }
    }
  }
  return { ok: true };
}

/**
 * Redacts secret-like keys recursively before writing to audit logs or delivery logs.
 */
export function redactSecrets(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (/token|secret|password|key|authorization/i.test(k) && !/^(metric_key|dedup_key|idempotency_key|secret_ref)$/i.test(k)) {
      out[k] = "[REDACTED]";
    } else if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      out[k] = redactSecrets(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}
