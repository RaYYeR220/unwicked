/** RPC error text goes to /health and logs; a keyed RPC URL (or a key in its query) must never be in it. */
export function sanitizeError(message: string): string {
  return message
    .replace(/\b(?:https?|wss?):\/\/[^\s"'<>)]+/gi, "<url>")
    .replace(/([?&;](?:api[-_]?key|key|token|auth|secret)=)[^\s&"']+/gi, "$1<redacted>");
}
