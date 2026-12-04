const RULES = [
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
  [/\bcc_[0-9a-f]{16,}\b/gi, 'cc_[REDACTED]'],
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]'],
  [/((?:"?(?:token|password|passwd|authorization|secret|api[_-]?key)"?\s*[:=]\s*"?))([^"'\s,;&}]+)/gi, '$1[REDACTED]'],
  [/((?:^|[?&;\s])(?:token|password|passwd|authorization|secret)=)([^&;\s]+)/gi, '$1[REDACTED]'],
];

/**
 * 日志/错误信息统一脱敏。这里只处理字符串，不改变业务错误码和堆栈结构。
 * 覆盖 Bearer、cc_ Token、sk_ Key 以及 token/password/authorization 键值。
 */
export function redactSecrets(value) {
  let text = String(value ?? '');
  for (const [pattern, replacement] of RULES) {
    text = text.replace(pattern, replacement);
  }
  return text;
}
