/** One line of a message for the home list: markdown marks, list numbers and line breaks would only add noise there. */
export function plainSummary(text: string) {
  return text.replace(/\*\*|__|`/g, "").replace(/(^|\s)(?:#{1,6}|>|[-*+]|\d+[.)])\s+/g, "$1").replace(/\s+/g, " ").trim();
}
/** Android's markdown view gives lists, quotes, code and tables no width of their own: a reply holding one takes the
 * bubble's full width, else a reply opening with a list collapses to its markers and stretches down the page. */
export function hasBlockMarkdown(text: string) {
  return /^\s*(?:(?:\d+[.)]|[-*+])\s|>|```|\|)/m.test(text);
}
