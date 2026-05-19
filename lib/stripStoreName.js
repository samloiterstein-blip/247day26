"use strict";

/**
 * Remove store / unit numbers (everything from first "#" onward). Never persist #123-style suffixes.
 */
function stripStoreNumberFromLabel(str) {
  let s = String(str || "").trim();
  if (!s) return "";
  const hashIdx = s.indexOf("#");
  if (hashIdx >= 0) {
    s = s.slice(0, hashIdx);
  }
  s = s.replace(/\s+/g, " ").trim();
  return s;
}

module.exports = { stripStoreNumberFromLabel };
