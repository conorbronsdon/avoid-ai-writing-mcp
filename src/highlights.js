import AIDetector from "avoid-ai-writing-detector";

// Maps the detector's highlight regions to exact UTF-16 code-unit spans in the
// caller's original text.
//
// Detector 3.42.0 already reports highlight offsets in source coordinates
// through its own source map. audit_text runs it in plain source mode, though,
// and there buildSentenceRegions leaves trimBoundaryWhitespace=false and splits
// sentences on [.!?]+ before a closing quote. A highlight's start or end can
// therefore sit on a leading/trailing separator or on a region the detector
// blanked, and pull stripped blockquotes, ignore regions, *roleplay* markers,
// zero-width chars, half of a CRLF sequence, or a preceding sentence's closing
// quote into the returned slice.
//
// To trim those boundaries, this file mirrors the plain-mode preprocessing
// that runs before buildSentenceRegions in detector 3.42.0: maskIgnoreRegions,
// stripBlockquotes, maskQuotedSpans and normalizeText (the last one is the
// detector's own export). Plain mode does not mask front matter, HTML
// comments or code before sentence splitting (maskRenderedMarkdown runs only
// in rendered-markdown mode, and maskCode only inside individual checks), so
// the detector scores those as prose and they are left in the highlight. The
// one adjustment made for them is snapDelimiters below, which keeps a
// highlight from starting or ending partway through their delimiters.
//
// MIRRORED_DETECTOR_VERSION records the detector release this mirror was last
// checked against. A test fails when the installed detector differs, so a
// detector bump has to re-check the mirror before it can land.
export const MIRRORED_DETECTOR_VERSION = "3.42.0";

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

// List-item fences (detector #481), mirrored from scanSimpleListFences and
// decideListFences: a fence opened on a simple list item's line is code, so
// the ignore-marker scan skips it. The detector reads them only when the
// whole input passes the refusal checks below; otherwise there are none.
const SIMPLE_LIST_FENCE_RE = /^( {0,3})([-*+]|\d{1,9}[.)])( {1,4})(`{3,}|~{3,})(.*)$/;
const SIMPLE_ITEM_RE = /^( {0,3})([-*+]|\d{1,9}[.)])(?: |$)/;
const TOP_FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_LIKE_LINE_RE = /^ *(?:(?:[-*+]|\d{1,9}[.)]) +)*(?:`{3,}|~{3,})/;
const COLUMN_ZERO_FENCE_RE = /^(?:`{3,}|~{3,})/;
const LIST_FENCE_REFUSE_TEXT_RE = /[\r\t\u0085\u2028\u2029]/;
const LIST_FENCE_REFUSE_LINE_RE = /<|^ {0,3}[-=*_](?:[ \t]*[-=*_])*[ \t]*$/;
const listFamily = (marker) => (/\d/.test(marker) ? marker[marker.length - 1] : marker);

function scanSimpleListFences(text) {
  if (LIST_FENCE_REFUSE_TEXT_RE.test(text)) return null;
  const raw = text.split("\n");
  const starts = [];
  for (let i = 0, at = 0; i < raw.length; i += 1) {
    starts.push(at);
    at += raw[i].length + 1;
  }
  const line = (i) => raw[i].replace(/\r$/, "");
  const out = [];
  let top = null;
  let prevBlank = true;
  let run = null;
  for (let i = 0; i < raw.length; i += 1) {
    const l = line(i);
    if (top) {
      const c = TOP_FENCE_RE.exec(l);
      if (c && c[1][0] === top.char && c[1].length >= top.len && /^[ \t]*$/.test(c[2])) top = null;
      prevBlank = false;
      run = null;
      continue;
    }
    const op = SIMPLE_LIST_FENCE_RE.exec(l);
    if (op && !(op[4][0] === "`" && op[5].includes("`"))) {
      const [, indent, marker, spaces, fenceRun] = op;
      const family = listFamily(marker);
      if (prevBlank || (run && run.indent === indent.length && run.family === family)) {
        const content = indent.length + marker.length + spaces.length;
        let close = -1;
        for (let j = i + 1; j < raw.length; j += 1) {
          const b = line(j);
          if (/^ *$/.test(b)) continue;
          const width = /^ */.exec(b)[0].length;
          if (width < content) return null;
          const c = /^ *(`{3,}|~{3,})[ \t]*$/.exec(b);
          if (
            c &&
            width <= content + 3 &&
            c[1][0] === fenceRun[0] &&
            c[1].length >= fenceRun.length
          ) {
            close = j;
            break;
          }
        }
        if (close === -1) return null;
        if (
          close + 1 < raw.length &&
          !/^ *$/.test(line(close + 1)) &&
          !SIMPLE_ITEM_RE.test(line(close + 1))
        ) {
          return null;
        }
        out.push({
          start: starts[i],
          end: starts[close] + line(close).length,
          closerStart: starts[close],
        });
        run = { indent: indent.length, family };
        prevBlank = false;
        i = close;
        continue;
      }
    }
    if (LIST_FENCE_REFUSE_LINE_RE.test(l)) return null;
    if (FENCE_LIKE_LINE_RE.test(l) && !COLUMN_ZERO_FENCE_RE.test(l)) return null;
    const f = TOP_FENCE_RE.exec(l);
    if (f) {
      if (f[1][0] === "`" && f[2].includes("`")) return null;
      top = { char: f[1][0], len: f[1].length };
      prevBlank = false;
      run = null;
      continue;
    }
    const blank = /^ *$/.test(l);
    const item = blank ? null : SIMPLE_ITEM_RE.exec(l);
    if (item) {
      const family = listFamily(item[2]);
      run =
        prevBlank || (run && run.indent === item[1].length && run.family === family)
          ? { indent: item[1].length, family }
          : null;
    } else {
      run = null;
    }
    prevBlank = blank;
  }
  return out;
}

function listItemFences(input) {
  const lists = scanSimpleListFences(input);
  const refused =
    lists === null ||
    /(?:^|\n)[^\S\n]*>/.test(input) ||
    AIDetector.normalizeText(input).text !== input;
  return refused ? [] : lists;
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
  const lists = listItemFences(text);
  let listIndex = 0;

  while (pos < n) {
    if (pos > lineEnd) {
      lineEnd = lineEndAt(pos);
      runs = null;
      if (isLineStart(pos)) {
        while (listIndex < lists.length && lists[listIndex].end < pos) listIndex += 1;
        const list = lists[listIndex];
        if (list && pos === list.start) {
          pos = lineEndAt(list.closerStart);
          prevBlank = false;
          inIndented = false;
          listContext = true;
          continue;
        }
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

const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

// Delimiter tokens of the Markdown constructs plain mode scores as prose:
// initial YAML front matter fences, fenced code block fence lines, and HTML
// comment openers and closers outside fenced code. Each token is a half-open
// [start, end) range in the original text, marked as an opener or a closer.
function markupDelimiters(text) {
  const tokens = [];
  const lines = [];
  const lineRe = /[^\r\n]*(?:\r\n|\n|\r|$)/g;
  let match;
  while ((match = lineRe.exec(text)) !== null && match[0]) {
    const body = match[0].replace(/(?:\r\n|\n|\r)$/, "");
    lines.push({ body, start: match.index, end: match.index + body.length });
  }

  let first = 0;
  const frontmatter = initialFrontmatterRange(text);
  if (frontmatter) {
    const closing = lines.findIndex((line) => line.end === frontmatter.end);
    tokens.push({ start: lines[0].start, end: lines[0].end, open: true });
    tokens.push({ start: lines[closing].start, end: lines[closing].end, open: false });
    first = closing + 1;
  }

  let fence = null;
  let inComment = false;
  for (let i = first; i < lines.length; i += 1) {
    const { body, start } = lines[i];
    if (fence) {
      const closing = FENCE_LINE_RE.exec(body);
      if (
        closing &&
        closing[1][0] === fence.char &&
        closing[1].length >= fence.length &&
        closing[2].trim() === ""
      ) {
        tokens.push({ start, end: lines[i].end, open: false });
        fence = null;
      }
      continue;
    }
    let pos = 0;
    if (!inComment) {
      const opening = FENCE_LINE_RE.exec(body);
      if (opening && !(opening[1][0] === "`" && opening[2].includes("`"))) {
        tokens.push({ start, end: lines[i].end, open: true });
        fence = { char: opening[1][0], length: opening[1].length };
        continue;
      }
    }
    while (pos < body.length) {
      if (inComment) {
        const close = body.indexOf("-->", pos);
        if (close === -1) break;
        tokens.push({ start: start + close, end: start + close + 3, open: false });
        inComment = false;
        pos = close + 3;
      } else {
        const open = body.indexOf("<!--", pos);
        if (open === -1) break;
        tokens.push({ start: start + open, end: start + open + 4, open: true });
        inComment = true;
        pos = open + 4;
      }
    }
  }
  return tokens;
}

// Keeps a highlight from starting or ending inside a delimiter, and drops a
// closer the highlight starts on or an opener it ends on, so the slice never
// begins with "-->" or a closing fence left over from the previous sentence.
function snapDelimiters(tokens, originalText, start, end) {
  if (tokens.length === 0) return { start, end };
  const isSpace = (ch) => /\s/.test(ch);
  for (const token of tokens) {
    if (token.start < start && start < token.end) start = token.start;
    if (token.start < end && end < token.end) end = token.end;
  }
  let moved = true;
  while (moved && start < end) {
    moved = false;
    for (const token of tokens) {
      if (!token.open && token.start === start && token.end <= end) {
        start = token.end;
        while (start < end && isSpace(originalText[start])) start += 1;
        moved = true;
      }
      if (token.open && token.end === end && token.start >= start) {
        end = token.start;
        while (end > start && isSpace(originalText[end - 1])) end -= 1;
        moved = true;
      }
    }
  }
  return { start, end };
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
  const delimiters = markupDelimiters(originalText);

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

    const snapped = snapDelimiters(
      delimiters,
      originalText,
      sourceMap[pStart],
      sourceMap[pEnd - 1] + 1,
    );
    if (snapped.start >= snapped.end) {
      return { ...highlight, start: sourceMap[pStart], end: sourceMap[pEnd - 1] + 1 };
    }
    return { ...highlight, start: snapped.start, end: snapped.end };
  });
}
