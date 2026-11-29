import AIDetector from "avoid-ai-writing-detector";

// Mirrors the detector's plain-mode preprocessing so highlight boundaries can
// be mapped back to exact UTF-16 code-unit spans in the caller's original text.
// Detector 3.39.1 maps highlight boundaries through a source map, but in plain
// mode buildSentenceRegions leaves trimBoundaryWhitespace=false and splits
// sentences on [.!?]+ before a closing quote. As a result, a highlight's start
// or end can sit on a leading/trailing separator or blanked region and pull
// stripped blockquotes, ignore regions, *roleplay* markers, zero-width chars,
// half of a CRLF sequence, or a preceding sentence's closing quote into the
// returned slice.

const IGNORE_MARKER_LINE_RE =
  /^ {0,3}<!--[ \t]*avoid-ai-writing:ignore-(start|end)[ \t]*-->[ \t]*$/i;
const MARKER_FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HTML_CODE_OPEN_RE = /<(pre|code|script|style)\b[^>]*>/iy;
const HTML_CODE_CLOSE_RE = {
  pre: /<\/pre/gi,
  code: /<\/code/gi,
  script: /<\/script/gi,
  style: /<\/style/gi,
};

const BLOCKQUOTE_LINE_RE =
  /^\s*>(?:$|[\s\p{L}>"“*_[]|[-+]\s|\d{1,9}[.)]\s)/u;

const QUOTED_SPAN_RE =
  /(?<![\p{L}\p{N}])"(?:\\"[^"`\n]{0,300}\\"|[^"`\n]){0,300}"(?![\p{L}\p{N}])|“[^“”`\n]{0,300}”/gu;

function blankRange(chars, start, end) {
  for (let i = start; i < end && i < chars.length; i += 1) {
    if (chars[i] !== "\n") chars[i] = " ";
  }
}

function initialFrontmatterRange(text) {
  const lines = [];
  const lineRe = /[^\r\n]*(?:\r\n|\n|\r|$)/g;
  let match;
  while ((match = lineRe.exec(text)) !== null && match[0]) {
    const body = match[0].replace(/(?:\r\n|\n|\r)$/, "");
    lines.push({ body, start: match.index, end: match.index + body.length });
  }

  if (lines.length < 3 || !/^---[ \t]*$/.test(lines[0].body.replace(/^\uFEFF/, ""))) {
    return null;
  }

  let closingLine = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (/^---[ \t]*$/.test(lines[i].body)) {
      closingLine = i;
      break;
    }
  }
  if (closingLine === -1) return null;

  const yamlKey = /^[ \t]*(?:[A-Za-z0-9_.-]+|"[^"\r\n]+"|'[^'\r\n]+')[ \t]*:/;
  const firstContent = lines
    .slice(1, closingLine)
    .find((line) => line.body.trim() && !/^[ \t]*#/.test(line.body));
  if (!firstContent || !yamlKey.test(firstContent.body)) return null;

  return { start: 0, end: lines[closingLine].end };
}

function findIgnoreMarkers(text) {
  const n = text.length;
  const markers = [];
  const lineEndAt = (from) => {
    let i = from;
    while (i < n && text[i] !== "\n" && text[i] !== "\r") i += 1;
    return i;
  };
  const nextLineAt = (end) => (text[end] === "\r" && text[end + 1] === "\n" ? end + 2 : end + 1);
  const isLineStart = (i) =>
    i === 0 || text[i - 1] === "\n" || (text[i - 1] === "\r" && text[i] !== "\n");

  const backtickRuns = (from, to) => {
    const list = [];
    for (let i = from; i < to;) {
      if (text[i] !== "`") {
        i += 1;
        continue;
      }
      const start = i;
      while (i < to && text[i] === "`") i += 1;
      list.push({ start, end: i, length: i - start, closeEnd: -1 });
    }
    const nextByLength = new Map();
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const next = nextByLength.get(list[i].length);
      if (next) list[i].closeEnd = next.end;
      nextByLength.set(list[i].length, list[i]);
    }
    return new Map(list.map((run) => [run.start, run]));
  };

  let pos = 0;
  const frontmatter = initialFrontmatterRange(text);
  if (frontmatter) pos = frontmatter.end;

  let lineEnd = -1;
  let runs = null;
  let prevBlank = true;
  let inIndented = false;
  let listContext = false;

  while (pos < n) {
    if (pos > lineEnd) {
      lineEnd = lineEndAt(pos);
      runs = null;
      if (isLineStart(pos)) {
        const line = text.slice(pos, lineEnd);
        const blank = line.trim() === "";
        const fence = MARKER_FENCE_RE.exec(line);
        if (fence && !(fence[1][0] === "`" && fence[2].includes("`"))) {
          let close = n;
          for (let scan = nextLineAt(lineEnd); scan < n;) {
            const end = lineEndAt(scan);
            const closing = MARKER_FENCE_RE.exec(text.slice(scan, end));
            if (
              closing &&
              closing[1][0] === fence[1][0] &&
              closing[1].length >= fence[1].length &&
              closing[2].trim() === ""
            ) {
              close = end;
              break;
            }
            scan = nextLineAt(end);
          }
          pos = close;
          prevBlank = false;
          inIndented = false;
          continue;
        }
        const indented = !blank && /^(?: {4}|\t)/.test(line);
        if (indented && (inIndented || (prevBlank && !listContext))) {
          inIndented = true;
          prevBlank = false;
          pos = lineEnd;
          continue;
        }
        if (!blank) {
          inIndented = false;
          if (/^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:\s|$)/.test(line)) listContext = true;
          else if (/^\S/.test(line)) listContext = false;
        }
        prevBlank = blank;
        const marker = IGNORE_MARKER_LINE_RE.exec(line);
        if (marker) {
          markers.push({ kind: marker[1].toLowerCase(), start: pos, end: lineEnd });
          pos = lineEnd;
          continue;
        }
      }
    }

    const ch = text[pos];
    if (ch === "<") {
      if (text.startsWith("<!--", pos)) {
        const close = text.indexOf("-->", pos + 4);
        pos = close === -1 ? n : close + 3;
        continue;
      }
      HTML_CODE_OPEN_RE.lastIndex = pos;
      const open = HTML_CODE_OPEN_RE.exec(text);
      if (open) {
        const closeRe = HTML_CODE_CLOSE_RE[open[1].toLowerCase()];
        closeRe.lastIndex = pos + open[0].length;
        const close = closeRe.exec(text);
        pos = close === null ? n : close.index;
        continue;
      }
    } else if (ch === "`") {
      if (!runs) runs = backtickRuns(pos, lineEnd);
      const run = runs.get(pos);
      if (run && run.closeEnd !== -1) {
        pos = run.closeEnd;
        continue;
      }
      pos += run ? run.length : 1;
      continue;
    }
    pos += 1;
  }

  return markers;
}

function maskIgnoreRegions(text) {
  if (!/avoid-ai-writing:ignore-/i.test(text)) return text;
  const chars = text.split("");
  let depth = 0;
  let openAt = -1;
  for (const marker of findIgnoreMarkers(text)) {
    if (marker.kind === "start") {
      if (depth === 0) openAt = marker.start;
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      if (depth === 0) {
        blankRange(chars, openAt, marker.end);
      }
    }
  }
  if (depth > 0) {
    blankRange(chars, openAt, chars.length);
  }
  return chars.join("");
}

function appendMapRange(target, source, start, end) {
  for (let index = start; index < end; index += 1) {
    target.push(source[index]);
  }
}

// Mirrors detector/patterns.js stripBlockquotes verbatim: splits on /\r?\n/
// and blanks bare-CR blockquote segments in place rather than converting bare
// \r into \n, so downstream QUOTED_SPAN_RE and ROLEPLAY_MARKER_RE (which stop
// at \n but allow \r) stay in sync with the detector.
function stripBlockquotes(text, sourceMap) {
  const rawLines = text.split(/\r?\n/);
  const stripIndexes = new Set();
  for (let i = 0; i < rawLines.length; i += 1) {
    if (rawLines[i].includes("\r")) {
      rawLines[i] = rawLines[i]
        .split("\r")
        .map((line) => (BLOCKQUOTE_LINE_RE.test(line) ? " ".repeat(line.length) : line))
        .join("\r");
    } else if (BLOCKQUOTE_LINE_RE.test(rawLines[i])) {
      stripIndexes.add(i);
    }
  }

  const kept = rawLines
    .map((_, index) => index)
    .filter((index) => !stripIndexes.has(index));

  const lineStarts = [];
  let offset = 0;
  for (let i = 0; i < rawLines.length; i += 1) {
    lineStarts.push(offset);
    offset += rawLines[i].length;
    if (i < rawLines.length - 1) {
      if (text[offset] === "\r") offset += 1;
      if (text[offset] === "\n") offset += 1;
    }
  }

  const mapped = [];
  for (let i = 0; i < kept.length; i += 1) {
    const lineIndex = kept[i];
    const start = lineStarts[lineIndex];
    appendMapRange(mapped, sourceMap, start, start + rawLines[lineIndex].length);
    if (i < kept.length - 1) {
      const separatorStart = start + rawLines[lineIndex].length;
      const newlineIndex = text[separatorStart] === "\r" ? separatorStart + 1 : separatorStart;
      mapped.push(sourceMap[newlineIndex]);
    }
  }

  return {
    text: kept.map((index) => rawLines[index]).join("\n"),
    sourceMap: mapped,
  };
}

function maskQuotedSpans(text, sourceMap) {
  const closingToOpeningQuote = new Map();
  if (!text.includes('"') && !text.includes("“")) {
    return { text, closingToOpeningQuote };
  }
  const masked = text.replace(QUOTED_SPAN_RE, (span, offset) => {
    if (span.length === 2 || [...span].length > 302) return span;
    closingToOpeningQuote.set(sourceMap[offset + span.length - 1], sourceMap[offset]);
    return span[0] + span.slice(1, -1).replace(/[^.!?]/g, " ") + span[span.length - 1];
  });
  return { text: masked, closingToOpeningQuote };
}

function preprocessPlainText(originalText) {
  const initialMap = Array.from({ length: originalText.length }, (_, index) => index);
  const afterIgnore = maskIgnoreRegions(originalText);
  const afterBlockquotes = stripBlockquotes(afterIgnore, initialMap);
  const afterQuotes = maskQuotedSpans(afterBlockquotes.text, afterBlockquotes.sourceMap);
  const afterNorm = AIDetector.normalizeText(afterQuotes.text, afterBlockquotes.sourceMap);
  return {
    text: afterNorm.text,
    sourceMap: afterNorm.sourceMap,
    closingToOpeningQuote: afterQuotes.closingToOpeningQuote,
  };
}

function lowerBound(sorted, target) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function isStrandedClosingQuote(preprocessed, sourceMap, pStart, pEnd, closingToOpeningQuote) {
  if (closingToOpeningQuote.has(sourceMap[pStart])) return true;
  if (pStart === 0 || !/[.!?]/.test(preprocessed[pStart - 1])) return false;
  const ch = preprocessed[pStart];
  if (ch === "”") return true;
  if (ch === '"' && pStart + 1 < pEnd && /\s/.test(preprocessed[pStart + 1])) return true;
  return false;
}

function hasUnclosedSmartQuote(preprocessed, pStart, pEnd) {
  const lastOpen = preprocessed.lastIndexOf("“", pEnd - 1);
  if (lastOpen < pStart) return false;
  const lastClose = preprocessed.lastIndexOf("”", pEnd - 1);
  return lastOpen > lastClose;
}

export function mapHighlightsToOriginalText(highlights, originalText) {
  if (highlights.length === 0) return [];

  const { text: preprocessed, sourceMap, closingToOpeningQuote } = preprocessPlainText(
    originalText,
  );

  return highlights.map((highlight) => {
    let pStart = lowerBound(sourceMap, highlight.start);
    let pEnd = lowerBound(sourceMap, highlight.end);

    while (pStart < pEnd && /\s/.test(preprocessed[pStart])) pStart += 1;

    while (
      pStart < pEnd &&
      isStrandedClosingQuote(preprocessed, sourceMap, pStart, pEnd, closingToOpeningQuote)
    ) {
      pStart += 1;
      while (pStart < pEnd && /\s/.test(preprocessed[pStart])) pStart += 1;
    }

    while (pEnd > pStart && /\s/.test(preprocessed[pEnd - 1])) pEnd -= 1;

    if (
      pStart < pEnd &&
      pEnd < preprocessed.length &&
      /[.!?]/.test(preprocessed[pEnd - 1])
    ) {
      const openingOffset = closingToOpeningQuote.get(sourceMap[pEnd]);
      const closesQuoteInSpan =
        (openingOffset !== undefined && openingOffset >= sourceMap[pStart]) ||
        (preprocessed[pEnd] === "”" && hasUnclosedSmartQuote(preprocessed, pStart, pEnd));
      if (closesQuoteInSpan) pEnd += 1;
    }

    if (pStart >= pEnd) {
      return {
        ...highlight,
        start: Math.max(0, Math.min(highlight.start, originalText.length)),
        end: Math.max(0, Math.min(highlight.end, originalText.length)),
      };
    }

    return {
      ...highlight,
      start: sourceMap[pStart],
      end: sourceMap[pEnd - 1] + 1,
    };
  });
}
