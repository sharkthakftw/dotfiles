/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 RyanAHayden
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Vim normal & visual text editing inside focused text inputs and Discord's Slate composer.
// Keeps a unified logical line/unit model across <input>/<textarea> and contenteditable (Slate) so all
// motions, operators (d/c/y), put (p/P), undo/redo, and visual char selection share one implementation.

export type TextMode = "insert" | "normal" | "visual";

type InputEl = HTMLInputElement | HTMLTextAreaElement;
type DomPos = number | { node: Node; offset: number; };

interface Unit {
    ch: string;
    raw: string;
    start: DomPos;
    end: DomPos;
}

interface Line {
    units: Unit[];
    start: DomPos;
    end: DomPos;
    flatStart: number;
}

interface Buffer {
    lines: Line[];
    total: number;
    caret: number;
    anchor: number;
    multiline: boolean;
}

const isInput = (el: HTMLElement): el is InputEl => el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
const segmenter = typeof Intl !== "undefined" && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

function graphemes(str: string): { seg: string; index: number; len: number; }[] {
    if (!segmenter) {
        const out: { seg: string; index: number; len: number; }[] = [];
        let i = 0;
        for (const ch of str) {
            out.push({ seg: ch, index: i, len: ch.length });
            i += ch.length;
        }
        return out;
    }
    const out: { seg: string; index: number; len: number; }[] = [];
    const iter = segmenter.segment(str)[Symbol.iterator]();
    let prev = iter.next();
    while (!prev.done) {
        const next = iter.next();
        const end = next.done ? str.length : next.value.index;
        out.push({ seg: prev.value.segment, index: prev.value.index, len: end - prev.value.index });
        prev = next;
    }
    return out;
}

const BLOCK_TAGS = new Set(["DIV", "P", "LI", "PRE", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6"]);

function isBlockEl(el: Element): boolean {
    if (el.getAttribute("contenteditable") === "false" || el.hasAttribute("data-slate-void")) return false;
    if (el.hasAttribute("data-slate-node")) return el.getAttribute("data-slate-node") === "element";
    return BLOCK_TAGS.has(el.tagName);
}

function collectBlocks(root: HTMLElement): HTMLElement[] {
    const out: HTMLElement[] = [];
    const walk = (el: HTMLElement) => {
        const kids = [...el.children].filter(isBlockEl) as HTMLElement[];
        if (!kids.length) out.push(el);
        else kids.forEach(walk);
    };
    walk(root);
    return out.length ? out : [root];
}

function findTextFallback(el: Node): Node | null {
    if (el.nodeType === Node.TEXT_NODE) return el;
    for (const c of el.childNodes) {
        const hit = findTextFallback(c);
        if (hit) return hit;
    }
    return null;
}

function readBlock(block: HTMLElement): { units: Unit[]; emptyPos: { node: Node; offset: number; }; } {
    const units: Unit[] = [];
    let emptyPos: { node: Node; offset: number; } | null = null;

    const visit = (node: Node) => {
        if (node.nodeType === Node.TEXT_NODE) {
            const text = (node as Text).data;
            for (const g of graphemes(text)) {
                if (g.seg === "\uFEFF") continue;
                units.push({
                    ch: g.seg,
                    raw: g.seg,
                    start: { node, offset: g.index },
                    end: { node, offset: g.index + g.len },
                });
            }
            return;
        }
        if (!(node instanceof Element)) return;
        if (node.hasAttribute("data-slate-zero-width")) {
            if (!emptyPos) {
                const t = findTextFallback(node);
                emptyPos = t ? { node: t, offset: 0 } : { node, offset: 0 };
            }
            return;
        }
        if (node.getAttribute("contenteditable") === "false" || node.hasAttribute("data-slate-void")) {
            const parent = node.parentNode;
            if (!parent) return;
            const idx = [...parent.childNodes].indexOf(node);
            const raw = node.textContent?.replace(/\uFEFF/g, "") || node.querySelector("img")?.getAttribute("alt") || "";
            units.push({
                ch: "\uFFFC",
                raw,
                start: { node: parent, offset: idx },
                end: { node: parent, offset: idx + 1 },
            });
            return;
        }
        for (const child of node.childNodes) visit(child);
    };

    visit(block);
    return { units, emptyPos: emptyPos ?? { node: block, offset: 0 } };
}

function compareDom(a: { node: Node; offset: number; }, b: { node: Node; offset: number; }): number {
    if (a.node === b.node) return a.offset - b.offset;
    const r = document.createRange();
    r.setStart(a.node, a.offset);
    r.collapse(true);
    return -r.comparePoint(b.node, b.offset);
}

function domOffsetToFlat(lines: Line[], root: HTMLElement, node: Node | null, offset: number): number {
    if (!node || !root.contains(node)) return 0;
    const target = { node, offset };
    for (let li = 0; li < lines.length; li++) {
        const line = lines[li];
        const next = lines[li + 1];
        if (next && compareDom(target, next.start as { node: Node; offset: number; }) >= 0) continue;
        for (let ci = 0; ci < line.units.length; ci++) {
            if (compareDom(target, line.units[ci].end as { node: Node; offset: number; }) < 0) return line.flatStart + ci;
        }
        return line.flatStart + line.units.length;
    }
    return 0;
}

function readBuffer(el: HTMLElement): Buffer {
    if (isInput(el)) {
        const rawLines = el.value.split("\n");
        const lines: Line[] = [];
        let charIdx = 0;
        let flat = 0;
        for (const raw of rawLines) {
            const units: Unit[] = [];
            for (const g of graphemes(raw)) {
                units.push({
                    ch: g.seg,
                    raw: g.seg,
                    start: charIdx + g.index,
                    end: charIdx + g.index + g.len,
                });
            }
            const lineStart = charIdx;
            const lineEnd = charIdx + raw.length;
            lines.push({ units, start: lineStart, end: lineEnd, flatStart: flat });
            charIdx = lineEnd + 1;
            flat += units.length + 1;
        }
        const rawCaret = el.selectionDirection === "backward" ? (el.selectionStart ?? 0) : (el.selectionEnd ?? 0);
        const rawAnchor = el.selectionDirection === "backward" ? (el.selectionEnd ?? 0) : (el.selectionStart ?? 0);
        const toFlat = (pos: number) => {
            for (const line of lines) {
                if (pos > (line.end as number)) continue;
                for (let ci = 0; ci < line.units.length; ci++) {
                    if (pos < (line.units[ci].end as number)) return line.flatStart + ci;
                }
                return line.flatStart + line.units.length;
            }
            const last = lines.at(-1)!;
            return last.flatStart + last.units.length;
        };
        return {
            lines,
            total: Math.max(0, flat - 1),
            caret: toFlat(rawCaret),
            anchor: toFlat(rawAnchor),
            multiline: el instanceof HTMLTextAreaElement,
        };
    }

    const blocks = collectBlocks(el);
    const lines: Line[] = [];
    let flat = 0;
    for (const block of blocks) {
        const { units, emptyPos } = readBlock(block);
        const start = units.length ? units[0].start : emptyPos;
        const end = units.length ? units.at(-1)!.end : emptyPos;
        lines.push({ units, start, end, flatStart: flat });
        flat += units.length + 1;
    }
    const sel = window.getSelection();
    const caret = sel?.rangeCount ? domOffsetToFlat(lines, el, sel.focusNode, sel.focusOffset) : 0;
    const anchor = sel?.rangeCount ? domOffsetToFlat(lines, el, sel.anchorNode, sel.anchorOffset) : caret;
    return { lines, total: Math.max(0, flat - 1), caret, anchor, multiline: true };
}

function posOf(buf: Buffer, flat: number): { lineIdx: number; col: number; } {
    const f = Math.max(0, Math.min(flat, buf.total));
    for (let i = 0; i < buf.lines.length; i++) {
        const l = buf.lines[i];
        if (f <= l.flatStart + l.units.length) return { lineIdx: i, col: f - l.flatStart };
    }
    const last = buf.lines.length - 1;
    return { lineIdx: last, col: buf.lines[last].units.length };
}

function domAt(buf: Buffer, flat: number, edge: "start" | "end" = "start"): DomPos {
    const { lineIdx, col } = posOf(buf, flat);
    const line = buf.lines[lineIdx];
    if (edge === "end" && col < line.units.length) return line.units[col].end;
    if (col < line.units.length) return line.units[col].start;
    return line.end;
}

function setDomSel(el: HTMLElement, a: DomPos, b: DomPos) {
    if (isInput(el)) {
        const start = a as number, end = b as number;
        if (start <= end) el.setSelectionRange(start, end, "forward");
        else el.setSelectionRange(end, start, "backward");
        return;
    }
    const sel = window.getSelection();
    if (!sel) return;
    const p1 = a as { node: Node; offset: number; };
    const p2 = b as { node: Node; offset: number; };
    sel.setBaseAndExtent(p1.node, p1.offset, p2.node, p2.offset);
}

function setCaret(el: HTMLElement, buf: Buffer, flat: number) {
    const p = domAt(buf, flat);
    setDomSel(el, p, p);
}

function rawSlice(buf: Buffer, a: number, b: number): string {
    const lo = Math.min(a, b), hi = Math.max(a, b);
    const p1 = posOf(buf, lo), p2 = posOf(buf, hi);
    const parts: string[] = [];
    for (let li = p1.lineIdx; li <= p2.lineIdx; li++) {
        const l = buf.lines[li];
        const from = li === p1.lineIdx ? p1.col : 0;
        const to = li === p2.lineIdx ? p2.col : l.units.length;
        parts.push(l.units.slice(from, to).map(u => u.raw).join(""));
    }
    return parts.join("\n");
}

function dispatchBeforeInput(el: HTMLElement, inputType: string, data: string | null, range?: [ { node: Node; offset: number; }, { node: Node; offset: number; } ]): boolean {
    let targetRanges: StaticRange[] = [];
    if (range) {
        const [a, b] = compareDom(range[0], range[1]) <= 0 ? [range[0], range[1]] : [range[1], range[0]];
        targetRanges = [new StaticRange({ startContainer: a.node, startOffset: a.offset, endContainer: b.node, endOffset: b.offset })];
    } else {
        const sel = window.getSelection();
        if (sel?.rangeCount) {
            const r = sel.getRangeAt(0);
            targetRanges = [new StaticRange({ startContainer: r.startContainer, startOffset: r.startOffset, endContainer: r.endContainer, endOffset: r.endOffset })];
        }
    }
    const bi = new InputEvent("beforeinput", {
        inputType,
        data,
        bubbles: true,
        cancelable: true,
        targetRanges,
    });
    (bi as any).vimcord = true;
    el.dispatchEvent(bi);
    return bi.defaultPrevented;
}

function insertNewline(el: HTMLElement) {
    if (isInput(el)) {
        if (el instanceof HTMLTextAreaElement) {
            if (!document.execCommand("insertText", false, "\n")) {
                el.setRangeText("\n", el.selectionStart ?? 0, el.selectionEnd ?? 0, "end");
                el.dispatchEvent(new Event("input", { bubbles: true }));
            }
        }
        return;
    }
    if (!dispatchBeforeInput(el, "insertLineBreak", null)) document.execCommand("insertParagraph");
}

function deleteDomRange(el: HTMLElement, a: DomPos, b: DomPos, forward = false) {
    setDomSel(el, a, b);
    if (isInput(el)) {
        const prev = el.value;
        if (!document.execCommand(forward ? "forwardDelete" : "delete") && el.value === prev) {
            const s = Math.min(a as number, b as number), e = Math.max(a as number, b as number);
            el.setRangeText("", s, e, "start");
            el.dispatchEvent(new Event("input", { bubbles: true }));
        }
        return;
    }
    document.dispatchEvent(new Event("selectionchange"));
    const p1 = a as { node: Node; offset: number; };
    const p2 = b as { node: Node; offset: number; };
    const inputType = forward ? "deleteContentForward" : "deleteContentBackward";
    if (!dispatchBeforeInput(el, inputType, null, [p1, p2])) document.execCommand(forward ? "forwardDelete" : "delete");
}

function insertTextAt(el: HTMLElement, text: string) {
    if (isInput(el)) {
        const val = el instanceof HTMLInputElement ? text.replace(/\n/g, " ") : text;
        const prev = el.value;
        if (!document.execCommand("insertText", false, val) && el.value === prev) {
            el.setRangeText(val, el.selectionStart ?? 0, el.selectionEnd ?? 0, "end");
            el.dispatchEvent(new Event("input", { bubbles: true }));
        }
        return;
    }
    const parts = text.split("\n");
    for (let i = 0; i < parts.length; i++) {
        if (i > 0) insertNewline(el);
        if (parts[i] && !dispatchBeforeInput(el, "insertText", parts[i])) document.execCommand("insertText", false, parts[i]);
    }
}

// --- Vim motions ---

function wordKind(ch: string): 0 | 1 | 2 {
    if (/\s/.test(ch)) return 0;
    if (/[\p{L}\p{N}_\uFFFC]/u.test(ch)) return 1;
    return 2;
}

function firstNonBlank(line: Line): number {
    const i = line.units.findIndex(u => wordKind(u.ch) !== 0);
    return i >= 0 ? i : 0;
}

function clampNormalCol(line: Line, col: number): number {
    return line.units.length ? Math.max(0, Math.min(col, line.units.length - 1)) : 0;
}

function stepWordForward(buf: Buffer, flat: number, forOp = false): number {
    let { lineIdx, col } = posOf(buf, flat);
    const { lines } = buf;
    const len = lines[lineIdx].units.length;
    if (col < len && wordKind(lines[lineIdx].units[col].ch) !== 0) {
        const k = wordKind(lines[lineIdx].units[col].ch);
        while (col < len && wordKind(lines[lineIdx].units[col].ch) === k) col++;
    }
    while (lineIdx < lines.length) {
        const l = lines[lineIdx];
        while (col < l.units.length && wordKind(l.units[col].ch) === 0) col++;
        if (col < l.units.length) return l.flatStart + col;
        if (forOp) return l.flatStart + l.units.length;
        if (lineIdx === lines.length - 1) return l.flatStart + Math.max(0, l.units.length - 1);
        lineIdx++;
        col = 0;
        if (!lines[lineIdx].units.length) return lines[lineIdx].flatStart;
    }
    return flat;
}

function stepWordBack(buf: Buffer, flat: number): number {
    let { lineIdx, col } = posOf(buf, flat);
    const { lines } = buf;
    const stepBack = () => {
        if (col > 0) return col--, true;
        if (lineIdx > 0) {
            lineIdx--;
            col = lines[lineIdx].units.length;
            return true;
        }
        return false;
    };
    if (!stepBack()) return 0;
    if (col === lines[lineIdx].units.length) {
        if (!lines[lineIdx].units.length) return lines[lineIdx].flatStart;
        col--;
    }
    while (wordKind(lines[lineIdx].units[col].ch) === 0) {
        if (!stepBack()) return 0;
        if (col === lines[lineIdx].units.length) {
            if (!lines[lineIdx].units.length) return lines[lineIdx].flatStart;
            col--;
        }
    }
    const k = wordKind(lines[lineIdx].units[col].ch);
    while (col > 0 && wordKind(lines[lineIdx].units[col - 1].ch) === k) col--;
    return lines[lineIdx].flatStart + col;
}

function stepWordEnd(buf: Buffer, flat: number): number {
    let { lineIdx, col } = posOf(buf, flat);
    const { lines } = buf;
    const advance = () => {
        if (col + 1 < lines[lineIdx].units.length) return col++, true;
        if (lineIdx + 1 < lines.length) {
            lineIdx++;
            col = 0;
            return true;
        }
        return false;
    };
    if (!advance()) return flat;
    while (!lines[lineIdx].units.length || wordKind(lines[lineIdx].units[col].ch) === 0) {
        if (!advance()) {
            const last = lines.at(-1)!;
            return last.flatStart + Math.max(0, last.units.length - 1);
        }
    }
    const k = wordKind(lines[lineIdx].units[col].ch);
    while (col + 1 < lines[lineIdx].units.length && wordKind(lines[lineIdx].units[col + 1].ch) === k) col++;
    return lines[lineIdx].flatStart + col;
}

// --- State ---

let activeEl: HTMLElement | null = null;
let submode: "normal" | "visual" = "normal";
let op: "" | "d" | "c" | "y" | "r" = "";
let gPending = false;
let countStr = "";
let visualAnchor = 0;
let visualHead = 0;
let desiredCol: number | null = null;
let opSeq = 0;
let reg = { text: "", linewise: false };

export const active = (el: Element | null) => activeEl != null && el === activeEl;

export function rebind(el: HTMLElement) {
    if (activeEl) activeEl = el;
}

export function currentMode(el: Element | null): TextMode {
    if (!active(el)) return "insert";
    return submode;
}

export function pendingText(): string {
    return countStr + op + (gPending ? "g" : "");
}

function clearPending() {
    op = "";
    gPending = false;
    countStr = "";
}

export function enterNormal(el: HTMLElement) {
    opSeq++;
    activeEl = el;
    submode = "normal";
    clearPending();
    desiredCol = null;
    const buf = readBuffer(el);
    const { lineIdx, col } = posOf(buf, buf.caret);
    const line = buf.lines[lineIdx];
    const targetCol = line.units.length ? Math.max(0, Math.min(col - 1, line.units.length - 1)) : 0;
    setCaret(el, buf, line.flatStart + targetCol);
}

export function exit() {
    opSeq++;
    activeEl = null;
    submode = "normal";
    clearPending();
    desiredCol = null;
}

function scheduleReclamp(el: HTMLElement, lineIdx: number, col: number) {
    const seq = opSeq;
    const fn = () => {
        if (seq === opSeq && active(el) && submode === "normal") clampNormalAt(el, lineIdx, col);
    };
    queueMicrotask(fn);
    requestAnimationFrame(fn);
}

function enterInsert(el: HTMLElement, flat?: number) {
    exit();
    if (flat != null) setCaret(el, readBuffer(el), flat);
}

function takeCount(): { count: number; explicit: boolean; } {
    const explicit = countStr.length > 0;
    const count = explicit ? Math.min(parseInt(countStr, 10) || 1, 10000) : 1;
    countStr = "";
    return { count, explicit };
}

function saveReg(text: string, linewise: boolean, toClipboard = false) {
    reg = { text, linewise };
    if (toClipboard) navigator.clipboard?.writeText(text).catch(() => { });
}

function clampNormalAt(el: HTMLElement, lineIdx: number, col: number) {
    const buf = readBuffer(el);
    const li = Math.max(0, Math.min(lineIdx, buf.lines.length - 1));
    const l = buf.lines[li];
    setCaret(el, buf, l.flatStart + clampNormalCol(l, col));
}

function moveMotion(buf: Buffer, flat: number, key: string, count: number, explicit: boolean, forOp = false): number {
    const { lineIdx, col } = posOf(buf, flat);
    const line = buf.lines[lineIdx];
    switch (key) {
        case "h": return line.flatStart + Math.max(0, col - count);
        case "l": {
            const max = forOp ? line.units.length : Math.max(0, line.units.length - 1);
            return line.flatStart + Math.min(max, col + count);
        }
        case "0": return line.flatStart;
        case "^": return line.flatStart + firstNonBlank(line);
        case "$": return line.flatStart + (forOp ? line.units.length : Math.max(0, line.units.length - 1));
        case "w": {
            let p = flat;
            for (let i = 0; i < count; i++) p = stepWordForward(buf, p, forOp);
            return p;
        }
        case "b": {
            let p = flat;
            for (let i = 0; i < count; i++) p = stepWordBack(buf, p);
            return p;
        }
        case "e": {
            let p = flat;
            for (let i = 0; i < count; i++) p = stepWordEnd(buf, p);
            return p;
        }
        case "j":
        case "k": {
            const nextLi = Math.max(0, Math.min(buf.lines.length - 1, lineIdx + (key === "j" ? count : -count)));
            desiredCol ??= col;
            const target = buf.lines[nextLi];
            const c = forOp ? Math.min(desiredCol, target.units.length) : clampNormalCol(target, desiredCol);
            return target.flatStart + c;
        }
        case "gg": {
            const li = explicit ? Math.max(0, Math.min(count - 1, buf.lines.length - 1)) : 0;
            return buf.lines[li].flatStart + firstNonBlank(buf.lines[li]);
        }
        case "G": {
            const li = explicit ? Math.max(0, Math.min(count - 1, buf.lines.length - 1)) : buf.lines.length - 1;
            return buf.lines[li].flatStart + firstNonBlank(buf.lines[li]);
        }
        default: return flat;
    }
}

function paintVisual(el: HTMLElement, buf: Buffer, head: number) {
    const lo = Math.min(visualAnchor, head);
    const hi = Math.max(visualAnchor, head);
    const pHi = posOf(buf, hi);
    const hiLine = buf.lines[pHi.lineIdx];
    const hiEnd = pHi.col < hiLine.units.length ? hiLine.units[pHi.col].end : hiLine.end;
    const pLo = domAt(buf, lo, "start");
    if (head >= visualAnchor) setDomSel(el, pLo, hiEnd);
    else {
        const pAnc = posOf(buf, visualAnchor);
        const anchorLine = buf.lines[pAnc.lineIdx];
        const anchorEnd = pAnc.col < anchorLine.units.length ? anchorLine.units[pAnc.col].end : anchorLine.end;
        setDomSel(el, anchorEnd, pLo);
    }
}

function linewiseOp(el: HTMLElement, kind: "d" | "c" | "y", fromLine: number, toLine: number) {
    const buf = readBuffer(el);
    const lo = Math.max(0, Math.min(fromLine, toLine));
    const hi = Math.min(buf.lines.length - 1, Math.max(fromLine, toLine));
    const text = buf.lines.slice(lo, hi + 1).map(l => l.units.map(u => u.raw).join("")).join("\n");
    saveReg(text, true, kind === "y");
    if (kind === "y") return;

    if (kind === "c" || (lo === 0 && hi === buf.lines.length - 1)) {
        deleteDomRange(el, buf.lines[lo].start, buf.lines[hi].end);
        const after = readBuffer(el);
        const land = after.lines[Math.min(lo, after.lines.length - 1)];
        if (kind === "c") enterInsert(el, land.flatStart);
        else setCaret(el, after, land.flatStart + firstNonBlank(land));
        return;
    }

    if (hi < buf.lines.length - 1) deleteDomRange(el, buf.lines[lo].start, buf.lines[hi + 1].start);
    else deleteDomRange(el, buf.lines[lo - 1].end, buf.lines[hi].end);

    const after = readBuffer(el);
    const land = after.lines[Math.min(lo, after.lines.length - 1)];
    const landCol = firstNonBlank(land);
    setCaret(el, after, land.flatStart + landCol);
    scheduleReclamp(el, Math.min(lo, after.lines.length - 1), landCol);
}

function charwiseOp(el: HTMLElement, buf: Buffer, kind: "d" | "c" | "y", lo: number, hiExclusive: number, forward = false) {
    if (hiExclusive <= lo) {
        if (kind === "c") enterInsert(el, lo);
        return;
    }
    const text = rawSlice(buf, lo, hiExclusive);
    saveReg(text, false, kind === "y");
    const pLo = posOf(buf, lo);
    if (kind === "y") {
        setCaret(el, buf, lo);
        return;
    }
    deleteDomRange(el, domAt(buf, lo, "start"), domAt(buf, hiExclusive, "start"), forward);
    if (kind === "c") enterInsert(el, lo);
    else {
        clampNormalAt(el, pLo.lineIdx, pLo.col);
        scheduleReclamp(el, pLo.lineIdx, pLo.col);
    }
}

function triggerUndoRedo(el: HTMLElement, redo: boolean) {
    if (isInput(el)) {
        document.execCommand(redo ? "redo" : "undo");
        return;
    }
    const mac = /Mac|iPhone|iPad/i.test(navigator.platform);
    const keyEv = new KeyboardEvent("keydown", {
        key: "z",
        code: "KeyZ",
        keyCode: 90,
        which: 90,
        ctrlKey: !mac,
        metaKey: mac,
        shiftKey: redo,
        bubbles: true,
        cancelable: true,
    });
    (keyEv as any).vimcord = true;
    el.dispatchEvent(keyEv);
    if (!keyEv.defaultPrevented && !dispatchBeforeInput(el, redo ? "historyRedo" : "historyUndo", null)) {
        document.execCommand(redo ? "redo" : "undo");
    }
    requestAnimationFrame(() => {
        if (!active(el) || submode !== "normal") return;
        const buf = readBuffer(el);
        const p = posOf(buf, buf.caret);
        clampNormalAt(el, p.lineIdx, p.col);
    });
}

function putRegister(el: HTMLElement, after: boolean, count: number) {
    if (!reg.text) return;
    const buf = readBuffer(el);
    const { lineIdx, col } = posOf(buf, buf.caret);
    const line = buf.lines[lineIdx];

    if (reg.linewise && buf.multiline) {
        const chunk = Array.from({ length: count }, () => reg.text).join("\n");
        if (after) {
            setCaret(el, buf, line.flatStart + line.units.length);
            insertNewline(el);
            insertTextAt(el, chunk);
            const updated = readBuffer(el);
            const target = updated.lines[Math.min(lineIdx + 1, updated.lines.length - 1)];
            setCaret(el, updated, target.flatStart + firstNonBlank(target));
        } else {
            setCaret(el, buf, line.flatStart);
            insertNewline(el);
            const mid = readBuffer(el);
            setCaret(el, mid, mid.lines[lineIdx].flatStart);
            insertTextAt(el, chunk);
            const updated = readBuffer(el);
            const target = updated.lines[Math.min(lineIdx, updated.lines.length - 1)];
            setCaret(el, updated, target.flatStart + firstNonBlank(target));
        }
        return;
    }

    const chunk = Array.from({ length: count }, () => reg.text).join("");
    const insertCol = after && line.units.length ? Math.min(line.units.length, col + 1) : col;
    setCaret(el, buf, line.flatStart + insertCol);
    insertTextAt(el, chunk);
    const updated = readBuffer(el);
    const chunkLines = chunk.split("\n");
    const landLine = Math.min(lineIdx + chunkLines.length - 1, updated.lines.length - 1);
    const landCol = chunkLines.length > 1
        ? Math.max(0, graphemes(chunkLines.at(-1)!).length - 1)
        : insertCol + Math.max(0, graphemes(chunk).length - 1);
    clampNormalAt(el, landLine, landCol);
    scheduleReclamp(el, landLine, landCol);
}

function runReplace(el: HTMLElement, ch: string, count: number) {
    const buf = readBuffer(el);
    const { lineIdx, col } = posOf(buf, buf.caret);
    const line = buf.lines[lineIdx];
    const c = clampNormalCol(line, col);
    if (c + count > line.units.length) return;
    deleteDomRange(el, line.units[c].start, line.units[c + count - 1].end, true);
    insertTextAt(el, ch.repeat(count));
    clampNormalAt(el, lineIdx, c + count - 1);
    scheduleReclamp(el, lineIdx, c + count - 1);
}

function runOperatorMotion(el: HTMLElement, kind: "d" | "c" | "y", motion: string, count: number, explicit: boolean) {
    const buf = readBuffer(el);
    const { lineIdx, col } = posOf(buf, buf.caret);
    if (motion === "j" || motion === "k") {
        const other = Math.max(0, Math.min(buf.lines.length - 1, lineIdx + (motion === "j" ? count : -count)));
        return linewiseOp(el, kind, lineIdx, other);
    }
    if (motion === "gg" || motion === "G") {
        const dest = explicit
            ? Math.max(0, Math.min(count - 1, buf.lines.length - 1))
            : motion === "gg" ? 0 : buf.lines.length - 1;
        return linewiseOp(el, kind, lineIdx, dest);
    }
    // cw acts like ce when starting on non-whitespace (classic Vim)
    const curUnit = buf.lines[lineIdx].units[col];
    const effective = kind === "c" && motion === "w" && curUnit && wordKind(curUnit.ch) !== 0 ? "e" : motion;
    const target = moveMotion(buf, buf.caret, effective, count, explicit, true);
    const inclusive = effective === "e" || effective === "l";
    const lo = Math.min(buf.caret, target);
    let hi = Math.max(buf.caret, target);
    if (inclusive) {
        const p = posOf(buf, hi);
        if (p.col < buf.lines[p.lineIdx].units.length) hi++;
    }
    charwiseOp(el, buf, kind, lo, hi);
}

const CHAR_MOTIONS = new Set(["h", "l", "w", "b", "e", "0", "^", "$", "j", "k"]);

function handleVisual(el: HTMLElement, key: string): "handled" | "pass" {
    if (key === "<Esc>" || key === "<C-[>" || key === "v") {
        submode = "normal";
        clearPending();
        const buf = readBuffer(el);
        const p = posOf(buf, visualHead);
        clampNormalAt(el, p.lineIdx, p.col);
        return "handled";
    }
    if (gPending) {
        gPending = false;
        const { count, explicit } = takeCount();
        if (key === "g") {
            const buf = readBuffer(el);
            visualHead = moveMotion(buf, visualHead, "gg", count, explicit);
            paintVisual(el, buf, visualHead);
        }
        return "handled";
    }
    if (key === "g") { gPending = true; return "handled"; }
    if (key === "o") {
        takeCount();
        const buf = readBuffer(el);
        [visualAnchor, visualHead] = [visualHead, visualAnchor];
        paintVisual(el, buf, visualHead);
        return "handled";
    }
    if (CHAR_MOTIONS.has(key) || key === "G") {
        const { count, explicit } = takeCount();
        const buf = readBuffer(el);
        if (key !== "j" && key !== "k") desiredCol = null;
        visualHead = moveMotion(buf, visualHead, key, count, explicit);
        paintVisual(el, buf, visualHead);
        return "handled";
    }
    if (key === "d" || key === "x" || key === "c" || key === "s" || key === "y") {
        takeCount();
        const buf = readBuffer(el);
        const lo = Math.min(visualAnchor, visualHead);
        const hiPos = posOf(buf, Math.max(visualAnchor, visualHead));
        const hiLine = buf.lines[hiPos.lineIdx];
        const hiExcl = hiLine.flatStart + (hiPos.col < hiLine.units.length ? hiPos.col + 1 : hiLine.units.length);
        const kind = key === "y" ? "y" : key === "c" || key === "s" ? "c" : "d";
        submode = "normal";
        clearPending();
        charwiseOp(el, buf, kind, lo, hiExcl);
        return "handled";
    }
    return key.length === 1 ? "handled" : "pass";
}

export function onKey(el: HTMLElement, key: string | null, e: KeyboardEvent): "handled" | "exit" | "pass" {
    if (key == null) return "pass";
    opSeq++;

    // r<char>: wait for literal replacement character before interpreting counts/bindings
    if (op === "r") {
        const { count } = takeCount();
        op = "";
        if (key === "<Esc>" || key === "<C-[>") return "handled";
        if (key === "<CR>" && !(el instanceof HTMLInputElement)) {
            const buf = readBuffer(el);
            const { lineIdx, col } = posOf(buf, buf.caret);
            const line = buf.lines[lineIdx];
            if (col < line.units.length) {
                deleteDomRange(el, line.units[col].start, line.units[col].end);
                insertNewline(el);
                clampNormalAt(el, lineIdx + 1, 0);
            }
            return "handled";
        }
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) runReplace(el, e.key, count);
        return "handled";
    }

    if (/^[1-9]$/.test(key) || (key === "0" && countStr.length > 0)) {
        countStr += key;
        return "handled";
    }

    if (submode === "visual") return handleVisual(el, key);

    // Escape in Text-NORMAL: clear pending op/count first, otherwise exit back to caller (blur / cancel edit)
    if (key === "<Esc>" || key === "<C-[>") {
        if (op || gPending || countStr) {
            clearPending();
            return "handled";
        }
        return "exit";
    }

    // Pending operator: d / c / y (optionally with gg)
    if (op === "d" || op === "c" || op === "y") {
        const kind = op;
        if (gPending) {
            gPending = false;
            op = "";
            const { count, explicit } = takeCount();
            if (key === "g") runOperatorMotion(el, kind, "gg", count, explicit);
            return "handled";
        }
        if (key === kind) {
            op = "";
            const { count } = takeCount();
            const buf = readBuffer(el);
            const { lineIdx } = posOf(buf, buf.caret);
            linewiseOp(el, kind, lineIdx, lineIdx + count - 1);
            return "handled";
        }
        if (key === "g") { gPending = true; return "handled"; }
        if (CHAR_MOTIONS.has(key) || key === "G") {
            op = "";
            const { count, explicit } = takeCount();
            runOperatorMotion(el, kind, key, count, explicit);
            return "handled";
        }
        clearPending();
        return "handled";
    }

    if (gPending) {
        gPending = false;
        const { count, explicit } = takeCount();
        if (key === "g") {
            const buf = readBuffer(el);
            desiredCol = null;
            setCaret(el, buf, moveMotion(buf, buf.caret, "gg", count, explicit));
        }
        return "handled";
    }

    if (key === "g") { gPending = true; return "handled"; }
    if (key === "d" || key === "c" || key === "y" || key === "r") { op = key; return "handled"; }

    const { count, explicit } = takeCount();

    if (CHAR_MOTIONS.has(key) || key === "G") {
        const buf = readBuffer(el);
        if (key !== "j" && key !== "k") desiredCol = null;
        setCaret(el, buf, moveMotion(buf, buf.caret, key, count, explicit));
        return "handled";
    }

    if (key === "<CR>") {
        if (el instanceof HTMLInputElement) return "pass";
        const buf = readBuffer(el);
        const { lineIdx } = posOf(buf, buf.caret);
        const nextLi = Math.min(buf.lines.length - 1, lineIdx + count);
        desiredCol = null;
        setCaret(el, buf, buf.lines[nextLi].flatStart + firstNonBlank(buf.lines[nextLi]));
        return "handled";
    }

    switch (key) {
        case "i": enterInsert(el); return "handled";
        case "a": {
            const buf = readBuffer(el);
            const { lineIdx, col } = posOf(buf, buf.caret);
            const l = buf.lines[lineIdx];
            const c = clampNormalCol(l, col);
            enterInsert(el, l.flatStart + Math.min(l.units.length, c + (l.units.length ? 1 : 0)));
            return "handled";
        }
        case "I": {
            const buf = readBuffer(el);
            const { lineIdx } = posOf(buf, buf.caret);
            enterInsert(el, buf.lines[lineIdx].flatStart + firstNonBlank(buf.lines[lineIdx]));
            return "handled";
        }
        case "A": {
            const buf = readBuffer(el);
            const { lineIdx } = posOf(buf, buf.caret);
            enterInsert(el, buf.lines[lineIdx].flatStart + buf.lines[lineIdx].units.length);
            return "handled";
        }
        case "o": {
            const buf = readBuffer(el);
            const { lineIdx } = posOf(buf, buf.caret);
            const l = buf.lines[lineIdx];
            if (!buf.multiline) {
                enterInsert(el, l.flatStart + l.units.length);
                return "handled";
            }
            setCaret(el, buf, l.flatStart + l.units.length);
            insertNewline(el);
            exit();
            return "handled";
        }
        case "O": {
            const buf = readBuffer(el);
            const { lineIdx } = posOf(buf, buf.caret);
            const l = buf.lines[lineIdx];
            if (!buf.multiline) {
                enterInsert(el, l.flatStart + firstNonBlank(l));
                return "handled";
            }
            setCaret(el, buf, l.flatStart);
            insertNewline(el);
            const after = readBuffer(el);
            enterInsert(el, after.lines[lineIdx].flatStart);
            return "handled";
        }
        case "x": {
            const buf = readBuffer(el);
            const { lineIdx, col } = posOf(buf, buf.caret);
            const l = buf.lines[lineIdx];
            const c = clampNormalCol(l, col);
            const endCol = Math.min(l.units.length, c + count);
            charwiseOp(el, buf, "d", l.flatStart + c, l.flatStart + endCol, true);
            return "handled";
        }
        case "X": {
            const buf = readBuffer(el);
            const { lineIdx, col } = posOf(buf, buf.caret);
            const l = buf.lines[lineIdx];
            const startCol = Math.max(0, col - count);
            charwiseOp(el, buf, "d", l.flatStart + startCol, l.flatStart + col);
            return "handled";
        }
        case "s": {
            const buf = readBuffer(el);
            const { lineIdx, col } = posOf(buf, buf.caret);
            const l = buf.lines[lineIdx];
            const c = clampNormalCol(l, col);
            const endCol = Math.min(l.units.length, c + count);
            charwiseOp(el, buf, "c", l.flatStart + c, l.flatStart + endCol, true);
            return "handled";
        }
        case "S": {
            const buf = readBuffer(el);
            const { lineIdx } = posOf(buf, buf.caret);
            linewiseOp(el, "c", lineIdx, lineIdx + count - 1);
            return "handled";
        }
        case "D": {
            const buf = readBuffer(el);
            const { lineIdx, col } = posOf(buf, buf.caret);
            const l = buf.lines[lineIdx];
            const c = clampNormalCol(l, col);
            charwiseOp(el, buf, "d", l.flatStart + c, l.flatStart + l.units.length, true);
            return "handled";
        }
        case "C": {
            const buf = readBuffer(el);
            const { lineIdx, col } = posOf(buf, buf.caret);
            const l = buf.lines[lineIdx];
            const c = clampNormalCol(l, col);
            charwiseOp(el, buf, "c", l.flatStart + c, l.flatStart + l.units.length, true);
            return "handled";
        }
        case "p": putRegister(el, true, count); return "handled";
        case "P": putRegister(el, false, count); return "handled";
        case "u": triggerUndoRedo(el, false); return "handled";
        case "<C-r>": triggerUndoRedo(el, true); return "handled";
        case "v": {
            const buf = readBuffer(el);
            submode = "visual";
            visualAnchor = buf.caret;
            visualHead = buf.caret;
            paintVisual(el, buf, visualHead);
            return "handled";
        }
        default:
            return key.length === 1 ? "handled" : "pass";
    }
}
