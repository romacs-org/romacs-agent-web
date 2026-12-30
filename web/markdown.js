import {el} from "./dom.js";
import {copyButton} from "./clipboard.js";
import {mediaCard} from "./images.js";
import {localMediaFromUrl} from "./media.js";
// Streaming-safe Markdown renderer returning plain semantic DOM nodes.

const MAX_BLOCK_DEPTH = 32;
const MAX_INLINE_DEPTH = 16;
const ESCAPABLE = /^\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/;
const BARE_URL = /^https?:\/\/[^\s<>"'`]+/i;
const BARE_FILE_URL = /^file:\/\/\/[^\s<>"'`]+/i;
const BARE_PATH = /^\/[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._~@%+-]+)+(?::\d+(?::\d+)?)?(?:#L\d+(?:-L?\d+)?)?/;

export function renderMarkdown(text, {streaming = false} = {}) {
  const frag = document.createDocumentFragment();
  if (text == null || text === "") return frag;
  parseBlocks(streaming, String(text).replace(/\r\n?/g, "\n").split("\n"), frag, 0);
  return frag;
}

// A block boundary is stable once its first two lines are complete. The
// second line matters because it can turn a paragraph into a table. Let
// the same parser decide boundaries for lists, fences and nested blocks.
export function updateMarkdown(body, text, {offset = 0, kept = 0} = {}) {
  const tail = text.slice(offset);
  const lines = tail.split(/\r\n?|\n/);
  const fragment = document.createDocumentFragment();
  let restart = 0, stable = 0;
  parseBlocks(true, lines, fragment, 0, i => {
    if (i + 2 < lines.length) {
      restart = i;
      stable = fragment.childNodes.length;
    }
  });
  while (body.childNodes.length > kept) body.lastChild.remove();
  body.append(fragment);

  const breaks = /\r\n?|\n/g;
  for (let i = 0; i < restart; i++) breaks.exec(tail);
  return {offset: offset + breaks.lastIndex, kept: kept + stable};
}

function countRun(str, i, ch) {
  let n = 0;
  while (i + n < str.length && str[i + n] === ch) n++;
  return n;
}

function measureIndent(line) {
  let n = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === " ") n++;
    else if (line[i] === "\t") n += 4 - (n % 4);
    else break;
  }
  return n;
}

function stripIndent(line, maxCols) {
  let cols = 0, i = 0;
  while (i < line.length && cols < maxCols) {
    if (line[i] === " ") { cols++; i++; }
    else if (line[i] === "\t") {
      const step = 4 - (cols % 4);
      if (cols + step > maxCols) return " ".repeat(cols + step - maxCols) + line.slice(i + 1);
      cols += step; i++;
    } else break;
  }
  return line.slice(i);
}

function matchFenceOpen(line) {
  const m = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const ch = m[2][0], rest = m[3].trim();
  if (ch === "`" && rest.includes("`")) return null;
  const lang = (rest.split(/\s+/)[0] || "").toLowerCase().replace(/[^a-z0-9_-]/g, "");
  return { indent: m[1].length, ch, len: m[2].length, lang };
}

function isFenceClose(line, fence) {
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return !!(m && m[1][0] === fence.ch && m[1].length >= fence.len);
}

const isHr = (line) => /^ {0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/.test(line);

function matchHeading(line) {
  const m = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
  return m ? { level: m[1].length, text: (m[2] || "").replace(/(?:^|[ \t]+)#+[ \t]*$/, "").trim() } : null;
}

function matchListItem(line) {
  const indent = measureIndent(line), rest = stripIndent(line, indent);
  const m = /^(?:([-*+])|(\d{1,9})[.)])(?:[ \t]+(.*)|$)/.exec(rest);
  if (!m) return null;
  const ordered = m[2] !== undefined;
  const w = m[3] === undefined ? (ordered ? m[2].length + 1 : 1) : rest.length - m[3].length;
  return { indent, ordered, start: ordered ? parseInt(m[2], 10) : 1, contentIndent: indent + w, text: m[3] ?? "" };
}

function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) {
    let bs = 0;
    for (let k = s.length - 2; k >= 0 && s[k] === "\\"; k--) bs++;
    if (bs % 2 === 0) s = s.slice(0, -1);
  }
  const cells = [];
  let cur = "", inCode = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\" && i + 1 < s.length && !inCode) {
      cur += s[i + 1] === "|" ? "|" : "\\" + s[i + 1]; i++;
    } else if (ch === "`") {
      const ticks = countRun(s, i, "`");
      cur += s.slice(i, i + ticks);
      inCode = !inCode ? ticks : inCode === ticks ? 0 : inCode;
      i += ticks - 1;
    } else if (ch === "|" && !inCode) {
      cells.push(cur.trim()); cur = "";
    } else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isTableStart(lines, i) {
  if (i + 1 >= lines.length || (!lines[i].includes("|") && !lines[i + 1].includes("|"))) return null;
  const sep = lines[i + 1];
  if (!sep.includes("-")) return null;
  const aligns = [];
  for (const c of splitTableRow(sep)) {
    if (!/^:?-+:?$/.test(c)) return null;
    const l = c.startsWith(":"), r = c.endsWith(":");
    aligns.push(l && r ? "center" : r ? "right" : l ? "left" : null);
  }
  const headers = splitTableRow(lines[i]);
  return aligns.length && headers.length === aligns.length ? { headers, aligns } : null;
}

function isBlockStart(lines, i) {
  const line = lines[i], li = matchListItem(line);
  return /^\s*$/.test(line) || !!matchFenceOpen(line) || isHr(line) || !!matchHeading(line) ||
    /^ {0,3}>/.test(line) || !!isTableStart(lines, i) || !!(li && li.indent <= 3);
}

function parseBlocks(streaming, lines, parent, depth, onBlock) {
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    if (/^\s*$/.test(line)) { i++; continue; }

    onBlock?.(i);
    const fence = matchFenceOpen(line);
    if (fence) {
      const codeLines = [];
      for (i++; i < lines.length && !isFenceClose(lines[i], fence); i++) {
        codeLines.push(stripIndent(lines[i], fence.indent));
      }
      if (i < lines.length) i++;
      const pre = el("pre");
      pre.appendChild(el("code", fence.lang ? `lang-${fence.lang}` : "", codeLines.join("\n")));
      const block = el("div", "code-block");
      const header = el("div", "code-header", fence.lang || "Code");
      header.append(copyButton("code", () => pre.textContent));
      block.append(header, pre);
      parent.appendChild(block);
      continue;
    }

    if (isHr(line)) { parent.appendChild(el("hr")); i++; continue; }

    const heading = matchHeading(line);
    if (heading) {
      const h = el(`h${heading.level}`);
      parseInline(streaming, heading.text, h, 0, false);
      parent.appendChild(h); i++; continue;
    }

    if (/^ {0,3}>/.test(line) && depth < MAX_BLOCK_DEPTH) {
      const inner = [];
      while (i < lines.length && /^ {0,3}>/.test(lines[i])) inner.push(lines[i++].replace(/^ {0,3}>[ \t]?/, ""));
      const bq = el("blockquote");
      parseBlocks(streaming, inner, bq, depth + 1);
      parent.appendChild(bq); continue;
    }

    const table = isTableStart(lines, i);
    if (table) { i = renderTable(streaming, lines, i, table, parent); continue; }

    const listItem = matchListItem(line);
    if (listItem && depth < MAX_BLOCK_DEPTH) { i = renderList(streaming, lines, i, listItem, parent, depth); continue; }

    const paraLines = [];
    while (i < lines.length && (paraLines.length === 0 || !isBlockStart(lines, i))) paraLines.push(lines[i++]);
    const p = el("p");
    for (let k = 0; k < paraLines.length; k++) {
      const text = k < paraLines.length - 1 ? paraLines[k].replace(/(?:\\|[ \t]{2,})$/, "") : paraLines[k];
      parseInline(streaming, text, p, 0, false);
      if (k < paraLines.length - 1) p.appendChild(el("br"));
    }
    parent.appendChild(p);
  }
}

function buildTableRow(streaming, cells, aligns, cellTag) {
  const tr = el("tr");
  for (let c = 0; c < aligns.length; c++) {
    const cell = el(cellTag);
    if (aligns[c]) cell.setAttribute("align", aligns[c]);
    parseInline(streaming, cells[c] || "", cell, 0, false);
    tr.appendChild(cell);
  }
  return tr;
}

function renderTable(streaming, lines, start, { headers, aligns }, parent) {
  const table = el("table"), thead = el("thead");
  thead.appendChild(buildTableRow(streaming, headers, aligns, "th"));
  table.appendChild(thead);
  let i = start + 2, tbody = null;
  while (i < lines.length) {
    const line = lines[i], li = matchListItem(line);
    if (/^\s*$/.test(line) || !line.includes("|") || matchFenceOpen(line) || matchHeading(line) ||
        isHr(line) || /^ {0,3}>/.test(line) || (li && li.indent <= 3)) break;
    if (!tbody) tbody = table.appendChild(el("tbody"));
    tbody.appendChild(buildTableRow(streaming, splitTableRow(line), aligns, "td"));
    i++;
  }
  parent.appendChild(table);
  return i;
}

function renderList(streaming, lines, start, first, parent, depth) {
  const list = el(first.ordered ? "ol" : "ul");
  if (first.ordered && first.start !== 1) list.setAttribute("start", String(first.start));
  const baseIndent = first.indent;
  let i = start;
  while (i < lines.length && !isHr(lines[i])) {
    const item = matchListItem(lines[i]);
    if (!item || item.ordered !== first.ordered || item.indent !== baseIndent) break;
    const body = [item.text], contentIndent = Math.max(item.contentIndent, baseIndent + 2);
    let inFence = matchFenceOpen(item.text);
    for (i++; i < lines.length; ) {
      const line = lines[i];
      if (inFence) {
        const stripped = stripIndent(line, contentIndent);
        body.push(stripped);
        if (isFenceClose(stripped, inFence)) inFence = null;
        i++; continue;
      }
      if (/^\s*$/.test(line)) {
        let j = i + 1;
        while (j < lines.length && /^\s*$/.test(lines[j])) j++;
        if (j >= lines.length) { i = j; break; }
        if (measureIndent(lines[j]) > baseIndent) { body.push(""); i++; continue; }
        const next = !isHr(lines[j]) ? matchListItem(lines[j]) : null;
        if (next && next.ordered === first.ordered && next.indent === baseIndent) i = j;
        break;
      }
      const indent = measureIndent(line);
      if (indent > baseIndent) {
        const stripped = stripIndent(line, Math.min(indent, contentIndent));
        body.push(stripped);
        inFence = matchFenceOpen(stripped);
        i++; continue;
      }
      if (isHr(line) || matchListItem(line) || isBlockStart(lines, i)) break;
      body.push(line); i++;
    }
    list.appendChild(buildListItem(streaming, body, depth));
  }
  parent.appendChild(list);
  return i;
}

function buildListItem(streaming, body, depth) {
  const li = el("li");
  const task = /^\[([ xX])\](?:[ \t]+(.*)|$)/.exec(body[0]);
  if (task) {
    li.className = "task";
    const cb = el("input");
    cb.setAttribute("type", "checkbox");
    cb.setAttribute("disabled", "");
    if (task[1] !== " ") cb.setAttribute("checked", "");
    li.appendChild(cb);
    body[0] = task[2] ?? "";
    if (body[0] !== "") li.appendChild(document.createTextNode(" "));
  }
  const inner = document.createDocumentFragment();
  parseBlocks(streaming, body, inner, depth + 1);
  if (inner.firstChild && inner.firstChild.tagName === "P") {
    const p = inner.firstChild;
    inner.removeChild(p);
    while (p.firstChild) { const c = p.firstChild; p.removeChild(c); li.appendChild(c); }
  }
  li.appendChild(inner);
  return li;
}

function safeHref(raw) {
  const s = raw.trim();
  if (!s || /[\x00-\x1f\x7f]/.test(s)) return null;
  try {
    const { protocol } = new URL(s);
    return protocol === "http:" || protocol === "https:" || protocol === "mailto:" ? s : null;
  } catch { return null; }
}

const isAbsPath = (raw) => /^(?:file:\/\/\/|\/(?!\/))[^\s]+/i.test(raw.trim());

function makeLink(href, label) {
  const a = el("a");
  a.setAttribute("href", href);
  if (!/^mailto:/i.test(href)) { a.setAttribute("target", "_blank"); a.setAttribute("rel", "noopener noreferrer"); }
  if (label !== undefined) a.textContent = label;
  return a;
}

function trimTrailingPunct(s) {
  let end = s.length;
  while (end > 0) {
    const ch = s[end - 1];
    if (/[.,;:!?'"`]/.test(ch)) end--;
    else if (ch === ")" || ch === "]") {
      const open = ch === ")" ? "(" : "[";
      let bal = 0;
      for (let i = 0; i < end; i++) bal += s[i] === open ? 1 : s[i] === ch ? -1 : 0;
      if (bal < 0) end--; else break;
    } else break;
  }
  return s.slice(0, end);
}

function findCodeClose(str, from, ticks) {
  for (let i = from; i < str.length; ) {
    if (str[i] === "`") {
      const n = countRun(str, i, "`");
      if (n === ticks) return i;
      i += n;
    } else i++;
  }
  return -1;
}

function skipCodeSpan(str, i) {
  const ticks = countRun(str, i, "`"), close = findCodeClose(str, i + ticks, ticks);
  return close === -1 ? i + ticks : close + ticks;
}

function matchLink(str, start) {
  let i = start + 1, brackets = 1;
  while (i < str.length && brackets > 0) {
    if (str[i] === "\\" && i + 1 < str.length) i += 2;
    else if (str[i] === "`") i = skipCodeSpan(str, i);
    else { brackets += str[i] === "[" ? 1 : str[i] === "]" ? -1 : 0; i++; }
  }
  if (brackets !== 0 || str[i] !== "(") return null;
  const label = str.slice(start + 1, i - 1);
  i++;
  while (i < str.length && /[ \t]/.test(str[i])) i++;
  let url = "";
  if (str[i] === "<") {
    const gt = str.indexOf(">", i + 1);
    if (gt === -1) return null;
    url = str.slice(i + 1, gt);
    i = gt + 1;
    while (i < str.length && str[i] !== ")") i++;
    if (str[i] !== ")") return null;
  } else {
    const urlStart = i;
    let parens = 1;
    while (i < str.length && parens > 0) {
      if (str[i] === "\\" && i + 1 < str.length) i += 2;
      else { parens += str[i] === "(" ? 1 : str[i] === ")" ? -1 : 0; i++; }
    }
    if (parens !== 0) return null;
    url = str.slice(urlStart, i - 1).trim().replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "");
    i--;
  }
  return { label, url, end: i + 1 };
}

function findCloseDelim(str, from, delim, wordBoundary) {
  const ch = delim[0], need = delim.length;
  for (let i = from; i < str.length; ) {
    if (str[i] === "\\" && i + 1 < str.length) { i += 2; continue; }
    if (str[i] === "`") { i = skipCodeSpan(str, i); continue; }
    if (str[i] === ch) {
      const run = countRun(str, i, ch), prev = str[i - 1], next = str[i + run];
      const ok = prev !== undefined && !/\s/.test(prev) && (!wordBoundary || !next || !/[A-Za-z0-9_]/.test(next));
      if (ok) {
        if (need === 1 && (run === 1 || (run === 3 && prev !== ch))) return i + run - 1;
        if (need === 2 && run >= 2) return i + run - 2;
        if (need === 3 && run >= 3) return i + run - 3;
      }
      i += run; continue;
    }
    i++;
  }
  return -1;
}

function parseInline(streaming, str, parent, depth, inLink) {
  if (!str) return;
  if (depth >= MAX_INLINE_DEPTH) { parent.appendChild(document.createTextNode(str)); return; }
  let buf = "";
  const flush = () => { if (buf) { parent.appendChild(document.createTextNode(buf)); buf = ""; } };

  for (let i = 0; i < str.length; ) {
    const ch = str[i];

    if (ch === "\\") {
      const esc = ESCAPABLE.exec(str.slice(i));
      if (esc) { buf += esc[1]; i += 2; continue; }
    }

    if (ch === "`") {
      const ticks = countRun(str, i, "`"), close = findCodeClose(str, i + ticks, ticks);
      if (close !== -1) {
        flush();
        let code = str.slice(i + ticks, close);
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && /\S/.test(code)) code = code.slice(1, -1);
        parent.appendChild(el("code", "", code));
        i = close + ticks; continue;
      }
      buf += str.slice(i, i + ticks); i += ticks; continue;
    }

    const imageLink = ch === "!" && str[i + 1] === "[";
    if (!inLink && (ch === "[" || imageLink)) {
      const link = matchLink(str, imageLink ? i + 1 : i);
      if (link) {
        flush();
        const local = !streaming && localMediaFromUrl(link.url);
        if (local) {
          parent.appendChild(mediaCard(local.url, local.kind, link.label.trim() || local.name, {inline: true}));
          i = link.end; continue;
        }
        const href = safeHref(link.url);
        const target = href ? makeLink(href) : isAbsPath(link.url) ? el("span", "path") : null;
        parseInline(streaming, link.label || (imageLink ? link.url : ""), target || parent, depth + 1, true);
        if (target) parent.appendChild(target);
        i = link.end; continue;
      }
    }

    if (!inLink && (ch === "h" || ch === "H") && (i === 0 || !/[A-Za-z0-9_]/.test(str[i - 1]))) {
      const m = BARE_URL.exec(str.slice(i));
      const clean = m ? trimTrailingPunct(m[0]) : "";
      const href = clean ? safeHref(clean) : null;
      if (href) { flush(); parent.appendChild(makeLink(href, clean)); i += clean.length; continue; }
    }

    if (!inLink && (ch === "f" || ch === "F") && (i === 0 || !/[A-Za-z0-9_]/.test(str[i - 1]))) {
      const m = BARE_FILE_URL.exec(str.slice(i));
      const clean = m ? trimTrailingPunct(m[0]) : "";
      const local = !streaming && clean ? localMediaFromUrl(clean) : null;
      if (local) {
        flush();
        parent.appendChild(mediaCard(local.url, local.kind, local.name, {inline: true}));
        i += clean.length; continue;
      }
    }

    if (!inLink && ch === "/" && (i === 0 || !/[A-Za-z0-9_./:<-]/.test(str[i - 1]))) {
      const m = BARE_PATH.exec(str.slice(i));
      const clean = m ? trimTrailingPunct(m[0]) : "";
      if (clean.indexOf("/", 1) !== -1) {
        flush();
        const local = !streaming && str.trim() === clean && localMediaFromUrl(clean);
        if (local) parent.appendChild(mediaCard(local.url, local.kind, local.name, {inline: true}));
        else parent.appendChild(el("span", "path", clean));
        i += clean.length; continue;
      }
    }

    if (ch === "*" || ch === "_" || ch === "~") {
      const isUnder = ch === "_", prev = str[i - 1];
      if (!isUnder || !prev || !/[A-Za-z0-9_]/.test(prev)) {
        const specs = ch === "~" ? [["~~", "del"]] : [[ch.repeat(3), "strong-em"], [ch.repeat(2), "strong"], [ch, "em"]];
        let matched = false;
        for (const [delim, kind] of specs) {
          if (str.startsWith(delim, i) && i + delim.length < str.length && !/\s/.test(str[i + delim.length])) {
            const close = findCloseDelim(str, i + delim.length, delim, isUnder);
            if (close > i + delim.length) {
              flush();
              const outer = el(kind === "strong-em" ? "strong" : kind);
              const target = kind === "strong-em" ? outer.appendChild(el("em")) : outer;
              parseInline(streaming, str.slice(i + delim.length, close), target, depth + 1, inLink);
              parent.appendChild(outer);
              i = close + delim.length; matched = true; break;
            }
          }
        }
        if (matched) continue;
      }
    }

    buf += ch; i++;
  }
  flush();
}
