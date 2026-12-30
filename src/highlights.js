import AIDetector from "avoid-ai-writing-detector";

// Maps the detector's highlight regions to exact UTF-16 code-unit spans in the
// caller's original text.
//
// Detector 3.44.1 already reports highlight offsets in source coordinates
// through its own source map, and trims whitespace at both ends of each
// sentence. audit_text runs it in plain source mode, where
// buildSentenceRegions still splits sentences on [.!?]+ before a closing
// quote. A highlight's start or end can therefore sit on text the detector
// skipped, and pull stripped blockquotes, ignore regions, *roleplay* markers,
// zero-width chars, half of a CRLF sequence, or a preceding sentence's closing
// quote into the returned slice.
//
// To trim those boundaries, this file mirrors the plain-mode preprocessing
// that runs before buildSentenceRegions in detector 3.44.1: maskIgnoreRegions,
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
export const MIRRORED_DETECTOR_VERSION = "3.44.1";

const IGNORE_MARKER_PRECHECK_RE = /avoid-ai-writing:ignore-/i;
const IGNORE_MARKER_LINE_RE =
  /^ {0,3}<!--[ \t]*avoid-ai-writing:ignore-(start|end)[ \t]*-->[ \t]*$/i;
const MARKER_FENCE_RE = /^ {0,3}(`{3,}|~{3,})([\s\S]*)$/;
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

// List-item fences (detector #481), ported from scanSimpleListFences and
// decideListFences: a fence opened on a simple list item's line is code, so
// the ignore-marker scan skips it. The detector reads them only when the
// whole input passes the refusal checks below; otherwise there are none. The
// detector also tracks LF coordinates and region counts for later passes,
// which this mirror does not need.
const SIMPLE_LIST_FENCE_RE = /^( {0,3})([-*+]|\d{1,9}[.)])( {1,4})(`{3,}|~{3,})([\s\S]*)$/;
const SIMPLE_ITEM_RE = /^( {0,3})([-*+]|\d{1,9}[.)])(?: |$)/;
const DEEP_ITEM_RE = /^( {4,})([-*+]|\d{1,9}[.)])(?: |$)/;
const TOP_FENCE_RE = /^ {0,3}(`{3,}|~{3,})([\s\S]*)$/;
const FENCE_LIKE_LINE_RE = /^ *(?:(?:[-*+]|\d{1,9}[.)]) +)*(?:`{3,}|~{3,})/;
const COLUMN_ZERO_FENCE_RE = /^(?:`{3,}|~{3,})/;
const LIST_FENCE_REFUSE_TEXT_RE = /[\t\u0085]/;
const LIST_FENCE_REFUSE_LINE_RE = /<|^ {0,3}[-=*_](?:[ \t]*[-=*_])*[ \t]*$/;
const AMBIGUOUS_UNICODE_SEP_LINE_RE = /^ *[\u2028\u2029][ \u2028\u2029]*$|^ {0,3}(?:[-*+]|\d{1,9}[.)])[\u2028\u2029]|^ {4,}[\u2028\u2029]/;
const INDENTED_CODE_LINE_RE = /^ {4,}\S/;
const ATX_HEADING_LINE_RE = /^ {0,3}#{1,6}(?: |$)/;
const CAN_INTERRUPT_PARAGRAPH_RE = /^(?:[-*+]|0*1[.)])$/;
const STANDALONE_HTML_COMMENT_RE = /^ {0,3}<!--[^<>]*--> *$/;
const listFamily = (marker) => (/\d/.test(marker) ? marker[marker.length - 1] : marker);

function splitCommonMarkLines(text) {
  const lines = [];
  const n = text.length;
  let start = 0;
  for (let i = 0; i < n; i += 1) {
    const ch = text[i];
    if (ch === "\n" || ch === "\r") {
      const crlf = ch === "\r" && i + 1 < n && text[i + 1] === "\n";
      lines.push({ start, end: i, next: crlf ? i + 2 : i + 1, crlf });
      if (crlf) i += 1;
      start = i + 1;
    }
  }
  lines.push({ start, end: n, next: n, crlf: false });
  return lines;
}

function scanSimpleListFences(text) {
  if (LIST_FENCE_REFUSE_TEXT_RE.test(text)) return null;
  const entries = splitCommonMarkLines(text);
  const starts = [];
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    starts.push(e.start);
  }
  const line = (i) => text.slice(entries[i].start, entries[i].end);
  let lastIgnoreMarkerLine = -1;
  if (IGNORE_MARKER_PRECHECK_RE.test(text)) {
    for (let j = entries.length - 1; j >= 0; j -= 1) {
      if (IGNORE_MARKER_LINE_RE.test(line(j))) {
        lastIgnoreMarkerLine = j;
        break;
      }
    }
  }
  const out = [];
  let top = null;
  let prevBlank = true;
  // The simple list the previous line belongs to, while it is a run of
  // item lines that began at the start of the text or after a blank line.
  let run = null;
  // The previous line is an indented code line that starts or continues a
  // run beginning at the start of the text or after a blank line: the
  // "    echo hi" in "    echo hi\n2. ~~~". CommonMark ends indented code at
  // the first line indented under four columns, and the list that starts
  // there needs no "1." to interrupt, because the block it interrupts is
  // code. A four-space line that continues a paragraph is not code (it is
  // lazy continuation text, where only "1." may start a list), so the run
  // must begin at a blank line or the start of the text to count.
  let prevIndentedCode = false;
  // The indent of the line that began the current indented run, so the
  // opener below can tell real code from a four-space line that is only a
  // list item's own paragraph: inside "- item" the content column is two, so
  // "    text" is two columns past it and never reaches code indentation. A
  // deeper continuation line stays part of the same paragraph, so it must not
  // move this reading.
  let prevIndentedColumn = 0;
  // The content column of the list item most recently opened, 0 when no item
  // is open. An opener at or past this column sits inside that item, where an
  // ordered list needs "1." to interrupt a paragraph.
  let openItemContent = 0;
  // The previous line is an ATX heading, which always ends on its own line
  // in CommonMark, so a bullet or ordered item on the next line starts a
  // list without needing a blank line or "1.".
  let prevAtxHeading = false;
  // The previous line is an unindented or paragraph-continuing prose line
  // (not blank, list item, tracked indented code, ATX heading, comment, or
  // fence, with no open list item). This is also true for a 4-space line
  // directly after an ATX heading or closed top-level fence (which CommonMark
  // reads as indented code, where a bullet or "1."/"1)" opener is likewise
  // valid), so future changes must not assume this flag means strictly
  // paragraph-only. Any block with a "^ {0,3}[" line sets paraHasBracketStart
  // and stays refused as a conservative scope limit.
  let prevParagraph = false;
  let paraHasBracketStart = false;
  for (let i = 0; i < entries.length; i += 1) {
    const l = line(i);
    // A line at column 0 leaves every open item behind: whatever follows is
    // no longer inside that container's content column.
    if (l.length > 0 && l[0] !== " ") openItemContent = 0;
    if (top) {
      const c = TOP_FENCE_RE.exec(l);
      if (c && c[1][0] === top.char && c[1].length >= top.len) {
        if (/^[ \t]*$/.test(c[2])) top = null;
        else if (i < lastIgnoreMarkerLine && c[2].trim() === "") return null;
      }
      prevBlank = false;
      run = null;
      prevIndentedCode = false;
      prevAtxHeading = false;
      prevParagraph = false;
      paraHasBracketStart = false;
      continue;
    }
    const op = SIMPLE_LIST_FENCE_RE.exec(l);
    if (op && !(op[4][0] === "`" && op[5].includes("`"))) {
      const [, indent, marker, spaces, fenceRun] = op;
      const family = listFamily(marker);
      // The opener sits inside an open item and the line before it was that
      // item's own paragraph rather than code: the marker can only continue
      // the paragraph, because an ordered list needs "1." to interrupt one.
      // A marker that dedents out of the item starts a new list and is
      // unaffected.
      const itemProsePredecessor = prevIndentedCode && openItemContent > 0
        && indent.length >= openItemContent && prevIndentedColumn < openItemContent + 4;
      const interruptsParagraph = prevParagraph && !paraHasBracketStart
        && CAN_INTERRUPT_PARAGRAPH_RE.test(marker);
      if (!itemProsePredecessor
        && (prevBlank || prevIndentedCode || prevAtxHeading || interruptsParagraph
          || (run && run.indent === indent.length && run.family === family))) {
        const content = indent.length + marker.length + spaces.length;
        let close = -1;
        for (let j = i + 1; j < entries.length; j += 1) {
          const b = line(j);
          if (/^ *$/.test(b)) continue;
          const width = /^ */.exec(b)[0].length;
          if (width < content) return null;
          const c = /^ *(`{3,}|~{3,})[ \t]*$/.exec(b);
          if (c && width <= content + 3 && c[1][0] === fenceRun[0] && c[1].length >= fenceRun.length) { close = j; break; }
        }
        if (close === -1) return null;
        if (close + 1 < entries.length && !/^ *$/.test(line(close + 1)) && !SIMPLE_ITEM_RE.test(line(close + 1))) return null;
        const closeLen = line(close).length;
        out.push({ start: starts[i], end: starts[close] + closeLen, closerStart: starts[close] });
        run = { indent: indent.length, family };
        openItemContent = content;
        prevBlank = false;
        prevIndentedCode = false;
        prevAtxHeading = false;
        prevParagraph = false;
        paraHasBracketStart = false;
        i = close;
        continue;
      }
    }
    const ignore = IGNORE_MARKER_LINE_RE.exec(l);
    if (ignore) {
      if (ignore[1].toLowerCase() !== "start" || !prevBlank) return null;
      let close = -1;
      for (let j = i + 1; j < entries.length; j += 1) {
        const b = line(j);
        const endMarker = IGNORE_MARKER_LINE_RE.exec(b);
        if (endMarker) {
          if (endMarker[1].toLowerCase() !== "end") return null;
          close = j;
          break;
        }
        if (LIST_FENCE_REFUSE_LINE_RE.test(b) || AMBIGUOUS_UNICODE_SEP_LINE_RE.test(b) || FENCE_LIKE_LINE_RE.test(b)) return null;
      }
      if (close === -1) return null;
      if (close + 1 < entries.length && !/^ *$/.test(line(close + 1))) return null;
      run = null;
      prevBlank = false;
      prevIndentedCode = false;
      prevAtxHeading = false;
      prevParagraph = false;
      paraHasBracketStart = false;
      i = close;
      continue;
    }
    if (STANDALONE_HTML_COMMENT_RE.test(l)) {
      if (!prevBlank || (i + 1 < entries.length && !/^ *$/.test(line(i + 1)))) return null;
      run = null;
      prevBlank = false;
      prevIndentedCode = false;
      prevAtxHeading = false;
      prevParagraph = false;
      paraHasBracketStart = false;
      continue;
    }
    if (LIST_FENCE_REFUSE_LINE_RE.test(l) || AMBIGUOUS_UNICODE_SEP_LINE_RE.test(l)) return null;
    if (FENCE_LIKE_LINE_RE.test(l) && !COLUMN_ZERO_FENCE_RE.test(l)) return null;
    const f = TOP_FENCE_RE.exec(l);
    if (f) {
      if (f[1][0] === "`" && f[2].includes("`")) return null;
      top = { char: f[1][0], len: f[1].length };
      prevBlank = false;
      run = null;
      prevIndentedCode = false;
      prevAtxHeading = false;
      prevParagraph = false;
      paraHasBracketStart = false;
      continue;
    }
    const blank = /^ *$/.test(l);
    const item = blank ? null : SIMPLE_ITEM_RE.exec(l);
    let itemStartsBlock = false;
    if (item) {
      const family = listFamily(item[2]);
      const itemInterruptsPara = prevParagraph && !paraHasBracketStart
        && CAN_INTERRUPT_PARAGRAPH_RE.test(item[2]) && /[^ ]/.test(l.slice(item[0].length));
      if (prevParagraph && !itemInterruptsPara) {
        // CommonMark 5.2: a non-1 ordered marker or empty item cannot
        // interrupt a paragraph, so the line continues the paragraph rather
        // than opening a list item. When paraHasBracketStart is set, keep
        // the bracket-led paragraph state intact across item-shaped lines so
        // a subsequent line cannot clear the scope guard without a blank line.
        run = null;
      } else {
        itemStartsBlock = true;
        run = prevBlank || prevAtxHeading || itemInterruptsPara
          || (run && run.indent === item[1].length && run.family === family)
          ? { indent: item[1].length, family } : null;
        openItemContent = item[0].length;
      }
    } else {
      const nested = blank ? null : DEEP_ITEM_RE.exec(l);
      if (nested && openItemContent > 0
        && nested[1].length >= openItemContent && nested[1].length < openItemContent + 4) {
        itemStartsBlock = true;
      } else {
        run = null;
      }
    }
    // An indented code line: four or more columns of spaces, then text, in a
    // run that starts at the start of the text or after a blank line. A run
    // directly after a closed top-level fence stays refused as a scope limit
    // rather than a CommonMark reading.
    const continuingCodeRun = prevIndentedCode;
    prevIndentedCode = !blank && INDENTED_CODE_LINE_RE.test(l) && (prevBlank || prevIndentedCode);
    if (prevIndentedCode && !continuingCodeRun) {
      prevIndentedColumn = /^ */.exec(l)[0].length;
    }
    const atxHeading = !blank && ATX_HEADING_LINE_RE.test(l);
    if (atxHeading && /^ */.exec(l)[0].length < openItemContent) {
      openItemContent = 0;
    }
    prevAtxHeading = atxHeading;
    const isParaLine = !blank && !itemStartsBlock && !prevIndentedCode && !atxHeading && openItemContent === 0;
    if (isParaLine) {
      if (!prevParagraph) paraHasBracketStart = /^ {0,3}\[/.test(l);
      else if (/^ {0,3}\[/.test(l)) paraHasBracketStart = true;
    } else {
      paraHasBracketStart = false;
    }
    prevParagraph = isParaLine;
    prevBlank = blank;
  }
  return out;
}

function listItemFences(input) {
  const lists = scanSimpleListFences(input);
  const refused =
    lists === null ||
    /(?:^|[\r\n])[^\S\r\n]*>/.test(input) ||
    AIDetector.normalizeText(input).text !== input;
  return refused ? [] : lists;
}

const INLINE_TEXT_BREAK_RE = /^\s*(?:$|[<>|]|#{1,6}(?:\s|$)|[-*+](?:\s|$)|\d{1,9}[.)](?:\s|$)|[-=*_](?:[ \t]*[-=*_])*[ \t]*$|`{3,}[^`]*$|~{3,})/;
const QUOTE_PREFIX_RE = /^(?:[ \t]*>)*/;
const ONE_LINE_TEXT_RE = /^\s*(?:(?:[-*+>]|\d{1,9}[.)])\s*)*(?:#{1,6}(?:\s|$)|\|)/;

function findIgnoreMarkers(text) {
  const n = text.length;
  const markers = [];
  const lineEndAt = (from) => {
    let i = from;
    while (i < n && text[i] !== "\n" && text[i] !== "\r") i += 1;
    return i;
  };
  const nextLineAt = (end) => (text[end] === "\r" && text[end + 1] === "\n" ? end + 2 : end + 1);
  const isLineStart = (i) => i === 0 || text[i - 1] === "\n" || (text[i - 1] === "\r" && text[i] !== "\n");

  // Where the inline text of the line ending at `lineStop` ends: a code span may wrap onto the next
  // lines of its paragraph (CommonMark 6.1) but never into another block
  // (#619). A line that starts a block, or might, ends the text here, so an
  // unclear shape pairs only within its own line. An ignore marker on its
  // own line is such a line: an HTML block interrupts a paragraph, so the
  // marker acts even between two backticks.
  const quoteDepth = (prefix) => prefix.split(">").length - 1;
  const inlineEnd = (lineStop, wraps, depth) => {
    let end = lineStop;
    while (wraps && end < n) {
      const next = nextLineAt(end);
      const stop = lineEndAt(next);
      const line = text.slice(next, stop);
      const quote = QUOTE_PREFIX_RE.exec(line)[0];
      if (quoteDepth(quote) !== depth || INLINE_TEXT_BREAK_RE.test(line.slice(quote.length))) break;
      end = stop;
    }
    return end;
  };
  // Backtick runs in [from, to), keyed by start, each with the end of the
  // next run of the same length in that text (-1 when unmatched). Built at
  // most once per stretch of inline text and never rebuilt after a comment
  // or HTML element closes inside it: rebuilding made a long line that
  // alternates code spans and <code> elements quadratic. Runs inside a
  // construct the scan jumps over are simply never visited.
  const backtickRuns = (from, to) => {
    const list = [];
    for (let i = from; i < to;) {
      if (text[i] !== "`") { i += 1; continue; }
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
  let runsEnd = -1;
  // Whether a code span on the current line may wrap onto the next one.
  let wraps = false;
  let depth = 0;
  let inHtmlBlock = false;
  let prevBlank = true;
  let inIndented = false;
  let listContext = false;
  const lists = listItemFences(text);
  let listIndex = 0;

  while (pos < n) {
    if (pos > lineEnd) {
      // Entering a new line, or resuming mid-line after a construct that
      // spanned lines. Only a true line start gets the line-level checks.
      lineEnd = lineEndAt(pos);
      if (isLineStart(pos)) {
        while (listIndex < lists.length && lists[listIndex].end < pos) listIndex += 1;
        const list = lists[listIndex];
        if (list && pos === list.start) {
          // A list-item fence (#481): its lines are code, and the opener
          // is a list item's line, as main reads it.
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
              closing
              && closing[1][0] === fence[1][0]
              && closing[1].length >= fence[1].length
              && !/[\u2028\u2029]/.test(closing[2])
              && closing[2].trim() === ""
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
        // Backticks in an HTML block, a heading or a table row do not pair
        // with those on the next line.
        // A comment, <pre>, <script> or <style> ends at its own close, which
        // the scan jumps to; other HTML runs to a blank line.
        const quote = QUOTE_PREFIX_RE.exec(line)[0];
        const content = line.slice(quote.length);
        const html = /^[ \t]*</.test(content);
        depth = quoteDepth(quote);
        if (content.trim() === "") inHtmlBlock = false;
        else if (html && !/^[ \t]*<(?:!--|(?:pre|script|style)\b)/i.test(content)) inHtmlBlock = true;
        wraps = !html && !inHtmlBlock && !ONE_LINE_TEXT_RE.test(content);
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
      if (pos >= runsEnd) {
        runsEnd = inlineEnd(lineEnd, wraps, depth);
        runs = backtickRuns(pos, runsEnd);
      }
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
  if (!IGNORE_MARKER_PRECHECK_RE.test(text)) return text;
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
