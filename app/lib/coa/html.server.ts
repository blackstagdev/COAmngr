// Tiny HTML-escaping + markup helpers shared by the app-proxy routes that
// return rendered markup instead of JSON. REBUILD-PROMPT.md §9: never
// interpolate API data into returned markup unescaped — a lab-supplied lot
// number would otherwise become injectable content.

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function escapeAttr(value: string): string {
  return escapeHtml(value);
}

// JSON embedded in an HTML attribute needs its own extra escaping beyond
// JSON.stringify — a literal `"` inside the JSON would otherwise close the
// attribute early.
export function jsonForAttr(value: unknown): string {
  return escapeAttr(JSON.stringify(value));
}
