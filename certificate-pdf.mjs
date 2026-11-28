import PDFDocument from "pdfkit";
import path from "path";
import { fileURLToPath } from "url";
import {
  CERT_TYPES,
  mergeExtraForType,
  normalizeDocType,
  defaultVisualChecklist,
  defaultTechRows,
  filterEvChecksForOutput,
  filterEvPeriodicTestsForOutput,
  waterTempVerdict,
  filterWaterHeaterChecksForOutput,
  WATER_TEMP_LIMIT_C,
} from "./lib/cert-types.mjs";
import { formatHebrewDateFull } from "./lib/hebrew-date.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HEBREW_FONT = path.join(__dirname, "public", "fonts", "NotoSansHebrew-Regular.ttf");
const LATIN_FONT = path.join(__dirname, "public", "fonts", "NotoSans-Regular.ttf");

/** Brand blue — aligned with formal inspection reports */
const BLUE = "#1a56b4";
const BLUE_DARK = "#0d3d82";
const GREY_PANEL = "#eceff1";
const GREY_TABLE_HEAD = "#dde3ea";
const BROWN_ACCENT = "#92400e";
const RED_FAIL = "#b91c1c";

const MM_TO_PT = 72 / 25.4;

/** Content box on Rubinstein A4 letterhead (mm from page edges). */
const BLANK_LETTERHEAD = {
  /** Corner row: תאריך הנפקה (left) + בס"ד (right) */
  metaTopMm: 11,
  /** Document title starts just below the company header rule (~blue line) */
  docTitleTopMm: 53,
  contentBottomMm: 28,
  sideMm: 14,
  signatureMm: 58,
};

function mmToPt(mm) {
  return Number(mm || 0) * MM_TO_PT;
}

function buildPdfLayout(doc, useBlank) {
  const pageW = doc.page.width;
  const pageH = doc.page.height;
  const m = doc.page.margins;
  if (!useBlank) {
    return {
      useBlank: false,
      singlePage: false,
      compact: false,
      left: m.left,
      contentW: pageW - m.left - m.right,
      contentTop: m.top,
      bottomSafe: pageH - m.bottom - 48,
      signatureReserve: 0,
    };
  }
  const side = mmToPt(BLANK_LETTERHEAD.sideMm);
  const top = mmToPt(BLANK_LETTERHEAD.docTitleTopMm);
  const bottom = mmToPt(BLANK_LETTERHEAD.contentBottomMm);
  return {
    useBlank: true,
    singlePage: true,
    compact: true,
    left: side,
    contentW: pageW - side * 2,
    contentTop: top,
    bottomSafe: pageH - bottom,
    signatureReserve: mmToPt(BLANK_LETTERHEAD.signatureMm),
  };
}

function normalizePdfText(s) {
  if (s == null || s === "") return "";
  return String(s)
    .replace(/\r\n/g, "\n")
    .replace(/\u2014/g, "-")
    .replace(/\u00B7/g, "|")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"');
}

function isHebrewChar(ch) {
  return /[\u0590-\u05FF]/.test(ch);
}

function splitScriptRuns(text) {
  const runs = [];
  let buf = "";
  let kind = null;
  for (const ch of text) {
    const k = isHebrewChar(ch) ? "hebrew" : "latin";
    if (kind !== null && k !== kind && buf) {
      runs.push({ kind, text: buf });
      buf = "";
    }
    kind = k;
    buf += ch;
  }
  if (buf) runs.push({ kind, text: buf });
  return runs;
}

/** PDFKit is LTR — keep logical Hebrew in the PDF stream; Hebrew runs use OpenType rtla. */
function buildLogicalRuns(text) {
  return splitScriptRuns(normalizePdfText(text)).map((run) => ({
    kind: run.kind,
    font: run.kind === "hebrew" ? "Hebrew" : "Latin",
    text: run.text,
  }));
}

function runTextOpts(run) {
  return run.kind === "hebrew" ? { features: ["rtla"] } : {};
}

function measureRunWidth(doc, run, fontSize) {
  doc.font(run.font).fontSize(fontSize);
  return doc.widthOfString(run.text, runTextOpts(run));
}

/** סוגריים מתהפכים כשהם נכתבים בכיוון ימין-לשמאל */
const RTL_MIRROR = { "(": ")", ")": "(", "[": "]", "]": "[", "{": "}", "}": "{", "<": ">", ">": "<" };

function bidiCharClass(ch) {
  if (/[֐-׿יִ-ﭏ]/.test(ch)) return "R";
  if (/[A-Za-z0-9À-ɏͰ-Ͽµ]/.test(ch)) return "L";
  return "N";
}

/**
 * דו-כיווניות פשוטה לשורה בפסקה עברית: אותיות עבריות מימין לשמאל, רצף לטיני/ספרות נשאר רצף אחד
 * משמאל לימין, וסימן ניטרלי (רווח, מקף, סוגריים, פסיק) נצמד ללטיני רק כשהוא בין שני תווים לטיניים.
 * אחרת הוא מקבל את כיוון הפסקה (ימין לשמאל) והסוגריים שלו מתהפכים.
 * מחזיר את הקטעים לפי סדר ההנחה מימין לשמאל.
 */
function buildLineTokens(text) {
  const chars = [...normalizePdfText(text)];
  const n = chars.length;
  if (!n) return [];
  const cls = chars.map(bidiCharClass);
  // שורה בלי עברית (ערך מדידה כמו >200 MΩ) נכתבת כולה משמאל לימין, בלי היפוך סימנים
  if (!cls.includes("R")) {
    return [{ kind: "latin", font: "Latin", text: chars.join("") }];
  }
  // סימני יחידה צמודים לספרה הם חלק מהמספר (45°C, 30%, ₪100)
  for (let i = 0; i < n; i++) {
    if (cls[i] === "N" && /[%°₪$€]/.test(chars[i])) {
      if (/[0-9]/.test(chars[i - 1] || "") || /[0-9]/.test(chars[i + 1] || "")) cls[i] = "L";
    }
  }
  for (let i = 0; i < n; ) {
    if (cls[i] !== "N") {
      i++;
      continue;
    }
    let j = i;
    while (j < n && cls[j] === "N") j++;
    const prev = i > 0 ? cls[i - 1] : "R";
    const next = j < n ? cls[j] : "R";
    const resolved = prev === "L" && next === "L" ? "L" : "RN";
    for (let k = i; k < j; k++) cls[k] = resolved;
    i = j;
  }

  const tokens = [];
  for (let i = 0; i < n; ) {
    const c = cls[i];
    let j = i + 1;
    if (c === "L" || c === "R") {
      while (j < n && cls[j] === c) j++;
      const seg = chars.slice(i, j).join("");
      if (c === "L") {
        tokens.push({ kind: "latin", font: "Latin", text: seg });
      } else {
        tokens.push({ kind: "hebrew", font: "Hebrew", text: seg });
      }
    } else {
      const ch = chars[i];
      tokens.push({
        kind: /\s/.test(ch) ? "space" : "neutral",
        font: "Latin",
        text: RTL_MIRROR[ch] || ch,
      });
    }
    i = j;
  }
  return tokens;
}

function measureTokenWidth(doc, token, fontSize) {
  doc.font(token.font).fontSize(fontSize);
  return doc.widthOfString(token.text, token.kind === "hebrew" ? runTextOpts(token) : {});
}

function drawLogicalRtlLine(doc, text, x, y, width, opts = {}) {
  if (!text) return y;
  const fontSize = resolveFontSize(doc, opts);
  const fillColor = resolveFillColor(doc, opts);
  doc.fontSize(fontSize).fillColor(fillColor);

  const tokens = buildLineTokens(text);
  if (tokens.length === 0) return y + lineHeight(doc, fontSize, opts);

  const sized = tokens.map((token) => ({
    ...token,
    w: measureTokenWidth(doc, token, fontSize),
  }));
  const total = sized.reduce((sum, token) => sum + token.w, 0);
  let px;
  if (opts.align === "center") {
    px = x + (width + total) / 2;
  } else if (opts.align === "left") {
    px = x + total;
  } else {
    px = x + width;
  }

  for (const token of sized) {
    doc.font(token.font).fontSize(fontSize).fillColor(fillColor);
    px -= token.w;
    doc.text(token.text, px, y, {
      lineBreak: false,
      width: Math.max(token.w, 1),
      ...(token.kind === "hebrew" ? runTextOpts(token) : {}),
    });
  }
  return y + lineHeight(doc, fontSize, opts);
}

function measureLogicalLine(doc, text, opts = {}) {
  const fontSize = resolveFontSize(doc, opts);
  return buildLineTokens(text).reduce((sum, token) => sum + measureTokenWidth(doc, token, fontSize), 0);
}

/** Break a single paragraph into lines that fit within `width`. */
function wrapLogicalLines(doc, text, width, opts = {}) {
  const normalized = normalizePdfText(text);
  if (!normalized) return [""];
  if (!width || width <= 0) return [normalized];
  if (measureLogicalLine(doc, normalized, opts) <= width) return [normalized];

  const tokens = normalized.split(/(\s+)/).filter((t) => t.length > 0);
  const lines = [];
  let current = "";
  for (const token of tokens) {
    if (/^\s+$/.test(token)) {
      if (current) current += token;
      continue;
    }
    const trial = current ? `${current}${token}` : token;
    if (current.trim() && measureLogicalLine(doc, trial, opts) > width) {
      lines.push(current.trim());
      current = token.trim() ? token : "";
    } else {
      current = trial;
    }
  }
  if (current.trim()) lines.push(current.trim());
  return lines.length ? lines : [normalized];
}

function expandWrappedLines(doc, text, width, opts = {}) {
  const { wrap = true, ...rest } = opts;
  const paragraphs = normalizePdfText(text).split("\n");
  const lines = [];
  for (const para of paragraphs) {
    if (!para.trim()) {
      lines.push("");
      continue;
    }
    if (wrap && width > 0) {
      lines.push(...wrapLogicalLines(doc, para, width, rest));
    } else {
      lines.push(para);
    }
  }
  return lines.length ? lines : [""];
}

function lineHeight(doc, fontSize, opts = {}) {
  if (opts.lineGap != null) return fontSize + opts.lineGap;
  return fontSize * 1.25;
}

function resolveFillColor(doc, opts) {
  if (opts.fillColor) return opts.fillColor;
  if (typeof doc._fillColor === "string") return doc._fillColor;
  if (Array.isArray(doc._fillColor) && typeof doc._fillColor[0] === "string") return doc._fillColor[0];
  return "#000000";
}

function resolveFontSize(doc, opts) {
  const size = opts.fontSize ?? doc._fontSize ?? 12;
  return Number.isFinite(size) ? size : 12;
}

function drawBlankPageBackground(doc, inspector) {
  const buf = dataUrlToBuffer(inspector?.blankTemplateData);
  if (!inspector?.useBlankTemplate || !buf) return false;
  const pageW = doc.page.width;
  const pageH = doc.page.height;
  const scale = Math.min(1.2, Math.max(0.8, Number(inspector.blankScale || 1)));
  const ox = mmToPt(inspector.blankOffsetXmm || 0);
  const oy = mmToPt(inspector.blankOffsetYmm || 0);
  const boxW = pageW * scale;
  const boxH = pageH * scale;
  doc.save();
  doc.image(buf, -ox, -oy, { width: boxW, height: boxH });
  doc.restore();
  return true;
}

function dataUrlToBuffer(dataUrl) {
  if (!dataUrl || typeof dataUrl !== "string") return null;
  const m = /^data:([^;]+);base64,(.+)$/.exec(dataUrl.trim());
  if (!m) return null;
  try {
    return Buffer.from(m[2], "base64");
  } catch {
    return null;
  }
}

function formatIsraelPhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.length === 10 && digits.startsWith("05")) return `${digits.slice(0, 3)}-${digits.slice(3)}`;
  if (digits.length === 9 && digits.startsWith("0")) return `${digits.slice(0, 2)}-${digits.slice(2)}`;
  const trimmed = String(phone || "").trim();
  return trimmed || "—";
}

function inspectorStampName(inspector) {
  const full = String(inspector?.name || "").trim();
  if (!full) return "—";
  const parts = full.split(/\s*[-–—]\s*/).map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1) {
    const personal = parts.find((p) => !/חשמל|בע[\"']?מ|electric/i.test(p));
    if (personal) return personal;
  }
  return parts[0] || full;
}

/** Center a Hebrew label with a Latin value for RTL stamp lines (phone, license no.). */
function drawRtlHebrewLatinLine(doc, hebrewText, latinText, x, y, width, opts = {}) {
  const fontSize = opts.fontSize ?? 6.4;
  const fillColor = opts.fillColor ?? BLUE_DARK;
  const gap = 4;
  const latin = String(latinText || "").trim() || "—";
  doc.fontSize(fontSize).fillColor(fillColor);
  doc.font("Hebrew");
  const hebW = doc.widthOfString(hebrewText, { features: ["rtla"] });
  doc.font("Latin");
  const latW = doc.widthOfString(latin);
  const total = hebW + gap + latW;
  const blockRight = x + (width + total) / 2;
  doc.font("Hebrew").fillColor(fillColor);
  doc.text(hebrewText, blockRight - hebW, y, {
    lineBreak: false,
    width: Math.max(hebW, 1),
    features: ["rtla"],
  });
  doc.font("Latin").fillColor(fillColor);
  doc.text(latin, blockRight - hebW - gap - latW, y, {
    lineBreak: false,
    width: Math.max(latW, 1),
  });
  doc.font("Hebrew");
  return y + lineHeight(doc, fontSize, opts);
}

/** בס"ד only — top-right, does not touch letterhead body text. */
function drawPageBsd(doc, layout, useBlank) {
  const pageW = doc.page.width;
  const side = useBlank ? mmToPt(BLANK_LETTERHEAD.sideMm) : layout.left;
  const y = mmToPt(useBlank ? BLANK_LETTERHEAD.metaTopMm : 16);
  const bandW = pageW - side * 2;
  const metaFs = 8.5;
  const metaColor = "#475569";
  doc.fontSize(metaFs).fillColor(metaColor);
  pdfText(doc, 'בס"ד', side, y, bandW, { align: "right", fontSize: metaFs });
}

/** תאריך הנפקה + תאריך עברי — below letterhead rule, physical left. */
function drawIssueDateBelowHeader(doc, left, contentW, y, { gregorian, hebrew } = {}) {
  if (!gregorian && !hebrew) return y;
  const metaColor = "#475569";
  let cy = y;
  if (gregorian) {
    doc.fontSize(10.5).fillColor(metaColor);
    cy = pdfText(doc, `תאריך הנפקה: ${gregorian}`, left, cy, contentW * 0.95, {
      align: "left",
      fontSize: 10.5,
    });
    cy += 3;
  }
  if (hebrew) {
    doc.fontSize(9.5).fillColor(metaColor);
    cy = pdfText(doc, hebrew, left, cy, contentW * 0.95, {
      align: "left",
      fontSize: 9.5,
    });
  }
  return cy + 6;
}

/** מס' אישור — centered below document title, prominent. */
function drawApprovalBelowTitle(doc, left, contentW, y, approvalNo) {
  if (!approvalNo) return y;
  const metaFs = 12;
  const metaColor = "#334155";
  doc.fontSize(metaFs).fillColor(metaColor);
  const rowY = y + 8;
  pdfText(doc, `מס' אישור: ${approvalNo}`, left, rowY, contentW, {
    align: "center",
    fontSize: metaFs,
  });
  return rowY + lineHeight(doc, metaFs) + 10;
}

function drawBlankDocumentTitle(doc, left, contentW, y, mainTitle, legalSubtitle, docMeta = {}) {
  const titleFs = String(mainTitle).length > 28 ? 13 : 15;
  let cy = drawIssueDateBelowHeader(doc, left, contentW, y, docMeta.issueDates);
  doc.fontSize(titleFs).fillColor(BLUE_DARK);
  cy = pdfText(doc, mainTitle, left, cy, contentW, { align: "center", fontSize: titleFs, lineGap: 0.5 });
  cy = drawApprovalBelowTitle(doc, left, contentW, cy, docMeta.approvalNo);
  if (legalSubtitle) {
    doc.fontSize(7).fillColor("#64748b");
    cy = pdfText(doc, legalSubtitle, left, cy + 3, contentW, {
      align: "center",
      fontSize: 7,
      lineGap: 0.5,
    });
  }
  doc.save();
  doc.moveTo(left + contentW * 0.12, cy + 6)
    .lineTo(left + contentW * 0.88, cy + 6)
    .lineWidth(1.4)
    .strokeColor(BLUE)
    .stroke();
  doc.restore();
  return cy + 14;
}

function drawInspectorStampVector(doc, inspector, x, y, width, height, sigBuf = null) {
  const stampBg = "#f2f4f7";
  doc.save();
  doc.rect(x, y, width, height).fill(stampBg);
  doc.lineWidth(1.6).strokeColor(BLUE_DARK);
  doc.rect(x + 1.5, y + 1.5, width - 3, height - 3).stroke();
  doc.lineWidth(0.55).strokeColor(BLUE);
  doc.rect(x + 4.5, y + 4.5, width - 9, height - 9).stroke();
  doc.restore();

  const padX = 7;
  const innerW = width - padX * 2;
  const name = inspectorStampName(inspector);
  const lic = String(inspector?.licenseNo || "").trim();
  doc.fillColor(BLUE_DARK);
  let ty = y + 5;
  ty = pdfText(doc, name, x + padX, ty, innerW, { align: "center", fontSize: 9.8 }) + 1.5;
  if (lic) {
    ty = drawRtlHebrewLatinLine(doc, "חשמלאי ראשי מ.ר.", lic, x + padX, ty, innerW, { fontSize: 6.4 }) + 0.5;
  } else {
    ty = pdfText(doc, "חשמלאי ראשי", x + padX, ty, innerW, { align: "center", fontSize: 6.4 }) + 0.5;
  }
  drawRtlHebrewLatinLine(doc, "טלפון:", formatIsraelPhone(inspector?.phone), x + padX, ty, innerW, {
    fontSize: 6.4,
  });

  if (sigBuf) {
    const sigPadX = 4;
    const sigW = width - sigPadX * 2;
    const sigTop = y + height * 0.3;
    const sigH = height * 0.68;
    try {
      doc.image(sigBuf, x + sigPadX, sigTop, { fit: [sigW, sigH], align: "center", valign: "center" });
    } catch {
      /* skip */
    }
  }
}

function safeExtra(certificate) {
  const e = certificate?.extra;
  return e && typeof e === "object" ? e : {};
}

function fmtWhen(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString("he-IL", {
      dateStyle: "long",
      timeStyle: "short",
    });
  } catch {
    return String(iso);
  }
}

function fmtDateOnly(val, fallbackIso) {
  if (val && typeof val === "string" && /^\d{4}-\d{2}-\d{2}$/.test(val.trim())) {
    try {
      return new Date(`${val.trim()}T12:00:00`).toLocaleDateString("he-IL");
    } catch {
      return val.trim();
    }
  }
  if (val && String(val).trim()) return String(val).trim();
  if (!fallbackIso) return "";
  try {
    return new Date(fallbackIso).toLocaleDateString("he-IL");
  } catch {
    return "";
  }
}

function statusLabel(st) {
  const m = { draft: "טיוטה", final: "סופי" };
  return m[st] || st || "—";
}

function ensureY(doc, y, minBottom, need, layout) {
  if (y + need <= minBottom) return y;
  if (layout?.singlePage) return y;
  doc.addPage();
  doc.font("Hebrew");
  return layout?.contentTop ?? doc._pdfContentTop ?? doc.page.margins.top;
}

/** Draw RTL text and return the Y position after the block. */
function rtlBlock(doc, text, x, y, width, opts = {}) {
  return pdfText(doc, text, x, y, width, { align: "right", ...opts });
}

function measureRtl(doc, text, width, opts = {}) {
  const fontSize = resolveFontSize(doc, opts);
  const lines = expandWrappedLines(doc, text, width, opts);
  let h = 0;
  for (let i = 0; i < lines.length; i++) {
    h += lineHeight(doc, fontSize, opts);
    if (i < lines.length - 1) h += opts.lineGap ?? 0;
  }
  return Math.max(h, lineHeight(doc, fontSize, opts));
}

function pdfText(doc, text, x, y, width, opts = {}) {
  const { lineGap = 0, wrap = true, ...rest } = opts;
  const lines = expandWrappedLines(doc, text, width, { ...rest, wrap });
  let cy = y;
  for (let i = 0; i < lines.length; i++) {
    cy = drawLogicalRtlLine(doc, lines[i], x, cy, width, rest);
    if (i < lines.length - 1) cy += lineGap;
  }
  doc.y = cy;
  doc.font("Hebrew");
  return cy;
}

function drawGreyMetaPanel(doc, left, contentW, y, lines, fontSize = 9) {
  const pad = 10;
  const innerW = contentW - pad * 2;
  doc.fontSize(fontSize).fillColor("#334155");
  let innerH = 0;
  for (const line of lines) {
    innerH += measureRtl(doc, line, innerW) + 5;
  }
  if (lines.length > 0) innerH -= 5;
  const boxH = Math.max(36, innerH + pad * 2);
  doc.save();
  doc.roundedRect(left, y, contentW, boxH, 3).fill(GREY_PANEL);
  doc.restore();
  doc.fontSize(fontSize).fillColor("#334155");
  let by = y + pad;
  for (const line of lines) {
    by = rtlBlock(doc, line, left + pad, by, innerW) + 5;
  }
  return y + boxH + 12;
}

function drawCertificateHeader(doc, { left, contentW, y, inspector, mainTitle, legalSubtitle, logoBuf, skipLetterhead, blankMode, docMeta }) {
  if (blankMode) {
    return drawBlankDocumentTitle(doc, left, contentW, y, mainTitle, legalSubtitle, docMeta || {});
  }

  const logoW = 52;
  const logoH = 52;
  const hasLogo = Boolean(logoBuf) && !skipLetterhead;
  const textW = hasLogo ? contentW - logoW - 12 : contentW;

  if (hasLogo) {
    try {
      doc.image(logoBuf, left + contentW - logoW, y, { width: logoW, height: logoH, fit: [logoW, logoH] });
    } catch {
      /* skip */
    }
  }

  let cursorY = y;
  if (!skipLetterhead) {
    doc.fontSize(10).fillColor(BLUE_DARK);
    rtlBlock(doc, inspector?.name || "—", left, y + 2, textW);
    doc.fontSize(8.8).fillColor("#334155");
    rtlBlock(doc, `רישיון מס': ${inspector?.licenseNo || "—"}`, left, doc.y + 2, textW);
    rtlBlock(doc, `טלפון: ${inspector?.phone || "—"}`, left, doc.y + 2, textW);
    const em = String(inspector?.email || "").trim();
    if (em) rtlBlock(doc, `דוא"ל: ${em}`, left, doc.y + 2, textW);
    cursorY = Math.max(doc.y, y + (hasLogo ? logoH : 0)) + 12;
  }

  // מכתב חופשי: רק ראש המכתב וקו, בלי כותרת אישור
  if (!mainTitle) {
    doc.save();
    doc.moveTo(left, cursorY).lineTo(left + contentW, cursorY).lineWidth(2.5).strokeColor(BLUE).stroke();
    doc.restore();
    return cursorY + 18;
  }

  const titleFs = String(mainTitle).length > 26 ? 14 : 16;
  doc.fontSize(titleFs).fillColor(BLUE);
  rtlBlock(doc, mainTitle, left, cursorY, contentW, { lineGap: 1 });
  cursorY = doc.y + 6;
  cursorY = drawIssueDateBelowHeader(doc, left, contentW, cursorY, docMeta?.issueDates);
  cursorY = drawApprovalBelowTitle(doc, left, contentW, cursorY, docMeta?.approvalNo);

  doc.fontSize(8.2).fillColor("#475569");
  rtlBlock(doc, legalSubtitle, left, cursorY, contentW, { lineGap: 1.5 });
  cursorY = doc.y + 10;

  doc.save();
  doc.moveTo(left, cursorY).lineTo(left + contentW, cursorY).lineWidth(3.5).strokeColor(BLUE).stroke();
  doc.restore();
  return cursorY + 14;
}

function defaultVisualChecklistLocal() {
  return defaultVisualChecklist();
}

function defaultTechRowsLocal() {
  return defaultTechRows();
}

function parseTechRows(extra, certificate) {
  let raw = extra.techInspection ?? extra.techRows;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = null;
    }
  }
  if (Array.isArray(raw) && raw.length > 0) {
    return raw.map((row) => ({
      description: String(row.description ?? row.label ?? row.d ?? "").trim(),
      result: String(row.result ?? row.value ?? row.r ?? "—").trim() || "—",
    }));
  }
  return defaultTechRows();
}

function parseVisualList(extra) {
  let raw = extra.visualChecklist ?? extra.visualItems;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = null;
    }
  }
  if (Array.isArray(raw) && raw.length > 0) {
    return raw.map((s) => String(s).trim()).filter(Boolean);
  }
  return defaultVisualChecklist();
}

/**
 * @param {{ certificate: object, inspector: object }} opts
 * @returns {Promise<Buffer>}
 */
export function buildCertificatePdfBuffer({ certificate, inspector }) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const docType = normalizeDocType(certificate.docType);
    const typeMeta = CERT_TYPES[docType];
    const doc = new PDFDocument({
      size: "A4",
      margin: 40,
      lang: "he-IL",
      bufferPages: true,
      info: {
        Title: typeMeta?.pdfTitle || "אישור תקינות חשמל",
        Author: inspector?.name || "",
        Subject: "אישור תקינות חשמל",
        Keywords: "חשמל, תקינות, בודק מוסמך",
      },
    });
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    try {
      doc.registerFont("Hebrew", HEBREW_FONT);
      doc.registerFont("Latin", LATIN_FONT);
    } catch (e) {
      reject(new Error(`PDF fonts missing: ${e.message}`));
      return;
    }
    doc.font("Hebrew");

    const pageH = doc.page.height;
    const m = doc.page.margins;
    const useBlank = drawBlankPageBackground(doc, inspector);
    const layout = buildPdfLayout(doc, useBlank);
    layout.attachedPhotoCount = countValidPhotos(certificate.photos);
    if (useBlank) {
      doc.on("pageAdded", () => {
        if (!doc._skipBlankBackground) drawBlankPageBackground(doc, inspector);
      });
      doc._pdfContentTop = layout.contentTop;
    }
    const left = layout.left;
    const contentW = layout.contentW;
    const bottomSafe = layout.bottomSafe;
    let y = layout.contentTop;

    const extra = mergeExtraForType(docType, safeExtra(certificate));
    const docNo = String(extra.docNo || "").trim();
    const approvalNo = docNo || (certificate.id != null ? String(certificate.id) : "");
    const issueFallback = certificate.updatedAt || certificate.createdAt;
    const issueDate = fmtDateOnly(extra.issueDate, issueFallback);
    const issueDateHebrew = formatHebrewDateFull(extra.issueDate, issueFallback);
    const workflow = String(extra.workflowStatus || "").trim();

    drawPageBsd(doc, layout, useBlank);

    const clientName = String(extra.clientName || "").trim() || "—";
    const installationType = String(extra.installationType || "").trim() || "—";
    const inspectionPurpose = String(extra.inspectionPurpose || "").trim() || "—";
    const inspectionDate = fmtDateOnly(extra.inspectionDate, certificate.updatedAt || certificate.createdAt);
    const finalBanner =
      String(extra.finalStatusBanner || "").trim() || "תקין — המתקן מאושר לשימוש";
    const legalSubtitle =
      String(extra.legalSubtitle || "").trim() ||
      "הבדיקה בוצעה בהתאם לחוק החשמל, תקנותיו, תקני מכון התקנים הישראלי ו-IEC הרלוונטיים";

    const logoBuf = dataUrlToBuffer(inspector?.logoData);
    const mainTitle = typeMeta?.pdfTitle || "אישור תקינות חשמל";

    if (docType === "letter") {
      // על הבלנק ראש המכתב כבר מודפס; בלי בלנק מציירים לוגו ופרטי קשר בלבד
      if (!useBlank) {
        y = drawCertificateHeader(doc, { left, contentW, y, inspector, mainTitle: "", legalSubtitle: "", logoBuf });
      } else {
        y += 4;
      }
      renderLetterBody(doc, certificate, inspector, extra, layout, {
        y,
        issueDate,
        issueDateHebrew,
        docNo,
      });
    } else y = drawCertificateHeader(doc, {
      left,
      contentW,
      y,
      inspector,
      mainTitle,
      legalSubtitle,
      logoBuf,
      skipLetterhead: useBlank,
      blankMode: useBlank,
      docMeta: { approvalNo, issueDates: { gregorian: issueDate, hebrew: issueDateHebrew } },
    });

    if (docType === "letter") {
      // גוף המכתב כבר צויר למעלה
    } else if (docType === "portable") {
      y = renderPortableBody(doc, certificate, inspector, extra, left, contentW, y, bottomSafe, layout, {
        docNo,
        workflow,
        inspectionDate,
      });
    } else if (docType === "ev_charging") {
      y = renderEvChargingBody(doc, certificate, inspector, extra, left, contentW, y, bottomSafe, layout, {
        docNo,
        workflow,
        inspectionDate,
      });
    } else if (docType === "water_heater") {
      y = renderWaterHeaterBody(doc, certificate, inspector, extra, left, contentW, y, bottomSafe, layout, {
        docNo,
        workflow,
        inspectionDate,
      });
    } else {
      y = renderInstallationBody(
        doc,
        certificate,
        inspector,
        extra,
        left,
        contentW,
        y,
        bottomSafe,
        layout,
        {
          clientName,
          installationType,
          inspectionPurpose,
          inspectionDate,
          finalBanner,
          docNo,
          workflow,
        }
      );
    }

    const photos = Array.isArray(certificate.photos) ? certificate.photos : [];
    if (photos.length > 0) {
      appendPhotoAppendix(doc, photos, inspector, certificate, { docNo });
    }

    const range = doc.bufferedPageRange();
    const genTime = new Date().toLocaleString("he-IL", { dateStyle: "short", timeStyle: "short" });
    const footerBase = `הופק מהמערכת · מזהה ${certificate.id}${docNo ? ` · מס׳ ${docNo}` : ""} · ${genTime}`;
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(range.start + i);
      if (layout.useBlank && range.count === 1) continue;
      doc.font("Hebrew");
      doc.fontSize(7.2).fillColor("#94a3b8");
      pdfText(doc, `${footerBase} · עמוד ${i + 1} מתוך ${range.count}`, left, pageH - m.bottom - 10, contentW, { align: "center", });
    }

    doc.end();
  });
}

function renderPortableBody(doc, certificate, inspector, extra, left, contentW, y, bottomSafe, layout, meta) {
  if (layout.compact) {
    return renderPortableBodyCompact(doc, certificate, inspector, extra, left, contentW, y, bottomSafe, layout, meta);
  }
  y = ensureY(doc, y, bottomSafe, 80, layout);
  y = drawGreyMetaPanel(doc, left, contentW, y, [
    `תאריך בדיקה: ${meta.inspectionDate || "—"}    ·    מסמך: ${meta.docNo || "—"}${meta.workflow ? `    ·    סטטוס: ${statusLabel(meta.workflow)}` : ""}`,
    `מזמין / אתר: ${extra.employerName || certificate.facilityName || "—"}`,
    `כתובת / מיקום: ${certificate.address || "—"}`,
    `שיטת סימון: ${extra.markingMethod || "מדבקה עם תאריך בדיקה"}`,
  ]);

  const appliances = Array.isArray(extra.appliances) ? extra.appliances : [];
  const cols = [
    { label: "מס' נכס", key: "assetId", w: 0.1 },
    { label: "תיאור", key: "description", w: 0.16 },
    { label: "מיקום", key: "location", w: 0.12 },
    { label: "חזותי", key: "visualOk", w: 0.08 },
    { label: "הארקה", key: "earthContinuity", w: 0.1 },
    { label: "בידוד", key: "insulation", w: 0.1 },
    { label: "זליגה", key: "leakage", w: 0.1 },
    { label: "תוצאה", key: "result", w: 0.1 },
    { label: "בדיקה הבאה", key: "nextTestDate", w: 0.14 },
  ];
  const rows =
    appliances.length > 0
      ? appliances.map((a) =>
          cols.map((c) => String(a[c.key] ?? "—").trim() || "—")
        )
      : [["—", "לא הוזנו מכשירים", "—", "—", "—", "—", "—", "—", "—"]];
  y = drawMultiColumnTable(doc, left, contentW, y, bottomSafe, layout, "טבלת מכשירים (PAT)", cols, rows);

  const summary =
    (extra.summary || "").trim() ||
    (certificate.notes || "").trim() ||
    "כל המכשירים שנבדקו עומדים בדרישות הבטיחות.";
  y = ensureY(doc, y, bottomSafe, 70 + estimateSignatureFooterHeight(doc, inspector, contentW), layout);
  doc.fontSize(10).fillColor(BROWN_ACCENT);
  doc.moveTo(left, y).lineTo(left + 140, y).lineWidth(1).stroke(BROWN_ACCENT);
  y += 6;
  doc.fontSize(11).fillColor("#0f172a"); pdfText(doc, "מסקנה כללית", left, y, contentW, { align: "right" });
  y += 12;
  doc.fontSize(9).fillColor("#1e293b");
  pdfText(doc, summary, left + 8, y, contentW - 16, { align: "right", lineGap: 2 });
  y = doc.y + 14;

  y = drawSignatureFooter(doc, certificate, inspector, left, contentW, y, bottomSafe, layout);
  return y;
}

function renderPortableBodyCompact(doc, certificate, inspector, extra, left, contentW, y, bottomSafe, layout, meta) {
  const bodyBottom = bottomSafe - layout.signatureReserve;
  y = drawCompactMetaPanel(doc, left, contentW, y, [
    [
      ["תאריך בדיקה", meta.inspectionDate],
      ["מס' מסמך", meta.docNo],
    ],
    [
      ["מזמין", extra.employerName || certificate.facilityName],
      ["אתר", extra.siteName],
      ["כתובת", certificate.address],
    ],
  ]);
  const appliances = Array.isArray(extra.appliances) ? extra.appliances : [];
  const cols = [
    { label: "מס'", key: "assetId", w: 0.1 },
    { label: "תיאור", key: "description", w: 0.22 },
    { label: "מיקום", key: "location", w: 0.14 },
    { label: "תוצאה", key: "result", w: 0.12 },
    { label: "הבאה", key: "nextTestDate", w: 0.14 },
  ];
  const rows =
    appliances.length > 0
      ? appliances.map((a) => cols.map((c) => String(a[c.key] ?? "—").trim() || "—"))
      : [["—", "לא הוזנו מכשירים", "—", "—", "—"]];
  y = drawMultiColumnTable(doc, left, contentW, y, bodyBottom, layout, "מכשירים שנבדקו", cols, rows, true, { compact: true });
  const summary = (extra.summary || certificate.notes || "").trim();
  y = drawCompactNotesBanner(doc, left, contentW, y, bodyBottom, layout, {
    notes: summary,
    banner: String(extra.finalStatusBanner || "").trim() || "תקין — הציוד מאושר לשימוש",
  });
  y = drawSignatureFooter(doc, certificate, inspector, left, contentW, bodyBottom, bottomSafe, layout, {
    compact: true,
    fixedY: true,
  });
  return y;
}

function drawEvPeriodicTable(doc, left, contentW, y, bottomSafe, layout, periodicTests, { compact = false } = {}) {
  const periodic = filterEvPeriodicTestsForOutput(periodicTests);
  const pRows = periodic.map((p) => [
    String(p.test || "—"),
    String(p.frequency || "—"),
    String(p.lastDate || "—"),
    String(p.result || "—"),
  ]);
  if (!pRows.length) return y;
  return drawMultiColumnTable(
    doc,
    left,
    contentW,
    y,
    bottomSafe,
    layout,
    compact ? "תדירויות בדיקה" : "טבלת תדירויות בדיקה",
    [
      { label: "בדיקה", key: 0, w: compact ? 0.42 : 0.4 },
      { label: "תדירות", key: 1, w: compact ? 0.18 : 0.2 },
      { label: compact ? "אחרון" : "תאריך אחרון", key: 2, w: compact ? 0.18 : 0.2 },
      { label: "תוצאה", key: 3, w: compact ? 0.22 : 0.2 },
    ],
    pRows,
    true,
    compact ? { compact: true } : undefined
  );
}

function renderEvChargingBodyCompact(doc, certificate, inspector, extra, left, contentW, y, bottomSafe, layout, meta) {
  const bodyBottom = bottomSafe - layout.signatureReserve;
  const importerVal = compactFilled(extra.importerDeclarationRef)
    ? `${extra.importerDeclarationRef}${extra.importerDeclarationDate ? ` (${extra.importerDeclarationDate})` : ""}`
    : "";
  const stationName = [extra.stationManufacturer, extra.stationModel].map(compactFilled).filter(Boolean).join(" ");
  const power = compactFilled(extra.stationPowerKw) ? `${extra.stationPowerKw} kW` : "";
  y = drawCompactMetaPanel(doc, left, contentW, y, [
    [
      ["תאריך בדיקה", meta.inspectionDate],
      ["מס' מסמך", meta.docNo],
      ["סוג אתר", extra.siteKind || "פרטי"],
    ],
    [
      ["בעלים", extra.ownerName || certificate.facilityName],
      ["כתובת", certificate.address],
    ],
    [
      ["עמדה", stationName],
      ["מס' סידורי", extra.stationSerial],
      ["הספק", power],
      ["טעינה", [extra.chargeType, extra.connectorType].map(compactFilled).filter(Boolean).join(" / ")],
    ],
    [
      ["יבואן/יצרן", importerVal],
      ["תקן", extra.iec61851Ref || "IEC 61851-1"],
      ["הארקה / הגנה", certificate.groundingValue],
    ],
  ]);

  const checks = filterEvChecksForOutput(extra.checks);
  const checkRows = checks.map((c) => [String(c.item || "—"), String(c.result || "—")]);
  y = drawMultiColumnTable(
    doc,
    left,
    contentW,
    y,
    bodyBottom,
    layout,
    "בדיקות IEC 60364-7-722",
    [
      { label: "פריט", key: 0, w: 0.65 },
      { label: "תוצאה", key: 1, w: 0.35 },
    ],
    checkRows.length ? checkRows : [["—", "—"]],
    true,
    { compact: true }
  );

  y = drawEvPeriodicTable(doc, left, contentW, y, bodyBottom, layout, extra.periodicTests, { compact: true });

  const statusLine =
    String(extra.gridApprovalBanner || "").trim() ||
    String(extra.finalStatusBanner || "").trim() ||
    "תקין — מאושר לשימוש";
  y = drawCompactNotesBanner(doc, left, contentW, y, bodyBottom, layout, {
    notes: certificate.notes,
    banner: statusLine,
  });

  y = drawSignatureFooter(doc, certificate, inspector, left, contentW, bodyBottom, bottomSafe, layout, {
    compact: true,
    fixedY: true,
  });
  return y;
}

function renderEvChargingBody(doc, certificate, inspector, extra, left, contentW, y, bottomSafe, layout, meta) {
  if (layout.compact) {
    return renderEvChargingBodyCompact(doc, certificate, inspector, extra, left, contentW, y, bottomSafe, layout, meta);
  }
  y = ensureY(doc, y, bottomSafe, 90, layout);
  y = drawGreyMetaPanel(doc, left, contentW, y, [
    `תאריך בדיקה: ${meta.inspectionDate || "—"}    ·    מסמך: ${meta.docNo || "—"}${meta.workflow ? `    ·    סטטוס: ${statusLabel(meta.workflow)}` : ""}`,
    `בעלים: ${extra.ownerName || certificate.facilityName || "—"}`,
    `כתובת: ${certificate.address || "—"}    ·    סוג אתר: ${extra.siteKind || "פרטי"}`,
    `עמדה: ${extra.stationManufacturer || "—"} ${extra.stationModel || ""} · SN ${extra.stationSerial || "—"}`,
    `${extra.stationPowerKw || "—"} kW · ${extra.chargeType || "AC"} · ${extra.connectorType || "—"}`,
  ]);

  const importerVal = `${extra.importerDeclarationRef || "—"}${extra.importerDeclarationDate ? ` (${extra.importerDeclarationDate})` : ""}`;
  y = drawKeyValueTable(doc, left, contentW, y, bottomSafe, layout, "פרטי עמדה", [
    ["יבואן/יצרן", importerVal],
    ["תקן", extra.iec61851Ref || "IEC 61851-1 / IEC 60364-7-722"],
    ["הארקה / הגנה", certificate.groundingValue || "—"],
  ]);

  const checks = filterEvChecksForOutput(extra.checks);
  const checkRows = checks.map((c) => [String(c.item || "—"), String(c.result || "—")]);
  y = drawMultiColumnTable(
    doc,
    left,
    contentW,
    y,
    bottomSafe,
    layout,
    "בדיקות IEC 60364-7-722",
    [
      { label: "פריט", key: 0, w: 0.65 },
      { label: "תוצאה", key: 1, w: 0.35 },
    ],
    checkRows.length ? checkRows : [["—", "—"]],
    true
  );

  y = drawEvPeriodicTable(doc, left, contentW, y, bottomSafe, layout, extra.periodicTests);

  const notes = (certificate.notes || "").trim();
  if (notes) {
    y = ensureY(doc, y, bottomSafe, 50, layout);
    doc.fontSize(10).fillColor(BLUE_DARK); pdfText(doc, "הערות", left, y, contentW, { align: "right" });
    y += 12;
    doc.fontSize(9).fillColor("#334155");
    pdfText(doc, notes, left, y, contentW, { align: "right", lineGap: 2 });
    y = doc.y + 12;
  }

  const gridBanner =
    String(extra.gridApprovalBanner || "").trim() || "מאושר לחיבור לרשת לפני הפעלה ראשונה";
  const closingH = 40 + estimateSignatureFooterHeight(doc, inspector, contentW);
  y = ensureY(doc, y, bottomSafe, closingH, layout);
  doc.save();
  doc.rect(left, y, contentW, 32).fill(BLUE);
  doc.restore();
  doc.fontSize(11.5).fillColor("#ffffff");
  pdfText(doc, gridBanner, left, y + 9, contentW, { align: "center" });
  y += 40;

  y = drawSignatureFooter(doc, certificate, inspector, left, contentW, y, bottomSafe, layout, {
    skipEnsureY: true,
  });
  return y;
}

function waterHeaterDetailLines(certificate, extra) {
  const capacity = String(extra.heaterCapacityLiters || "").trim();
  const power = String(extra.heaterPowerKw || "").trim();
  const setpoint = String(extra.thermostatSetpoint || "").trim();
  return {
    client: `מזמין: ${extra.clientName || certificate.facilityName || "—"}    ·    כתובת: ${certificate.address || "—"}`,
    heater: `דוד: ${extra.heaterType || "—"} · ${extra.heaterManufacturer || "—"} ${extra.heaterModel || ""}${capacity ? ` · ${capacity} ליטר` : ""}${power ? ` · ${power} kW` : ""}`,
    regulation: `אמצעי ויסות: ${extra.regulationMethod || "—"}${setpoint ? `    ·    כיוון תרמוסטט: ${setpoint}°C` : ""}    ·    טמפרטורה מרבית מותרת: ${WATER_TEMP_LIMIT_C}°C`,
  };
}

function waterTempTableRows(verdict) {
  const rows = verdict.rows.map((r) => [
    r.point || "—",
    String(r.temperature || "").trim() ? `${String(r.temperature).replace(/\s*°?\s*C?\s*$/i, "")}°C` : "—",
    r.result,
  ]);
  return rows.length ? rows : [["—", "—", "—"]];
}

const WATER_TEMP_COLS = [
  { label: "נקודת מדידה", key: 0, w: 0.5 },
  { label: "טמפרטורה שנמדדה", key: 1, w: 0.25 },
  { label: `תוצאה (עד ${WATER_TEMP_LIMIT_C}°C)`, key: 2, w: 0.25 },
];

function renderWaterHeaterBodyCompact(doc, certificate, inspector, extra, left, contentW, y, bottomSafe, layout, meta) {
  const bodyBottom = bottomSafe - layout.signatureReserve;
  const verdict = waterTempVerdict(extra);
  const capacity = compactFilled(extra.heaterCapacityLiters) ? `${extra.heaterCapacityLiters} ליטר` : "";
  const hPower = compactFilled(extra.heaterPowerKw) ? `${extra.heaterPowerKw} kW` : "";
  const setpoint = compactFilled(extra.thermostatSetpoint) ? `${extra.thermostatSetpoint}°C` : "";
  y = drawCompactMetaPanel(doc, left, contentW, y, [
    [
      ["תאריך בדיקה", meta.inspectionDate],
      ["מס' מסמך", meta.docNo],
    ],
    [
      ["מזמין", extra.clientName || certificate.facilityName],
      ["כתובת", certificate.address],
    ],
    [
      ["דוד", [extra.heaterType, extra.heaterManufacturer, extra.heaterModel].map(compactFilled).filter(Boolean).join(" ")],
      ["קיבולת", capacity],
      ["הספק", hPower],
    ],
    [
      ["אמצעי ויסות", extra.regulationMethod],
      ["כיוון תרמוסטט", setpoint],
      ["טמפרטורה מרבית מותרת", `${WATER_TEMP_LIMIT_C}°C`],
    ],
  ]);

  y = drawMultiColumnTable(doc, left, contentW, y, bodyBottom, layout, "מדידות טמפרטורת מים חמים", WATER_TEMP_COLS, waterTempTableRows(verdict), true, {
    compact: true,
  });

  const checkRows = filterWaterHeaterChecksForOutput(extra.checks).map((c) => [String(c.item || "—"), String(c.result || "—")]);
  if (checkRows.length) {
    y = drawMultiColumnTable(
      doc,
      left,
      contentW,
      y,
      bodyBottom,
      layout,
      "בדיקות דוד ומעגל חשמלי",
      [
        { label: "פריט", key: 0, w: 0.65 },
        { label: "תוצאה", key: 1, w: 0.35 },
      ],
      checkRows,
      true,
      { compact: true }
    );
  }

  y = drawCompactNotesBanner(doc, left, contentW, y, bodyBottom, layout, {
    notes: certificate.notes,
    banner: verdict.banner,
    fail: verdict.status === "fail",
  });

  y = drawSignatureFooter(doc, certificate, inspector, left, contentW, bodyBottom, bottomSafe, layout, {
    compact: true,
    fixedY: true,
  });
  return y;
}

function renderWaterHeaterBody(doc, certificate, inspector, extra, left, contentW, y, bottomSafe, layout, meta) {
  if (layout.compact) {
    return renderWaterHeaterBodyCompact(doc, certificate, inspector, extra, left, contentW, y, bottomSafe, layout, meta);
  }
  const lines = waterHeaterDetailLines(certificate, extra);
  const verdict = waterTempVerdict(extra);
  y = ensureY(doc, y, bottomSafe, 90, layout);
  y = drawGreyMetaPanel(doc, left, contentW, y, [
    `תאריך בדיקה: ${meta.inspectionDate || "—"}    ·    מסמך: ${meta.docNo || "—"}${meta.workflow ? `    ·    סטטוס: ${statusLabel(meta.workflow)}` : ""}`,
    lines.client,
    lines.heater,
    lines.regulation,
  ]);

  y = drawMultiColumnTable(
    doc,
    left,
    contentW,
    y,
    bottomSafe,
    layout,
    "מדידות טמפרטורת מים חמים בנקודות הצריכה",
    WATER_TEMP_COLS,
    waterTempTableRows(verdict),
    true
  );

  const checkRows = filterWaterHeaterChecksForOutput(extra.checks).map((c) => [String(c.item || "—"), String(c.result || "—")]);
  if (checkRows.length) {
    y = drawMultiColumnTable(
      doc,
      left,
      contentW,
      y,
      bottomSafe,
      layout,
      "בדיקות דוד ומעגל חשמלי",
      [
        { label: "פריט", key: 0, w: 0.65 },
        { label: "תוצאה", key: 1, w: 0.35 },
      ],
      checkRows,
      true
    );
  }

  const notes = (certificate.notes || "").trim();
  if (notes) {
    y = ensureY(doc, y, bottomSafe, 50, layout);
    doc.fontSize(10).fillColor(BLUE_DARK); pdfText(doc, "הערות", left, y, contentW, { align: "right" });
    y += 12;
    doc.fontSize(9).fillColor("#334155");
    pdfText(doc, notes, left, y, contentW, { align: "right", lineGap: 2 });
    y = doc.y + 12;
  }

  const closingH = 40 + estimateSignatureFooterHeight(doc, inspector, contentW);
  y = ensureY(doc, y, bottomSafe, closingH, layout);
  doc.save();
  doc.rect(left, y, contentW, 32).fill(verdict.status === "fail" ? RED_FAIL : BLUE);
  doc.restore();
  doc.fontSize(11.5).fillColor("#ffffff");
  pdfText(doc, verdict.banner, left, y + 9, contentW, { align: "center" });
  y += 40;

  y = drawSignatureFooter(doc, certificate, inspector, left, contentW, y, bottomSafe, layout, {
    skipEnsureY: true,
  });
  return y;
}

function drawMultiColumnTable(
  doc,
  left,
  contentW,
  y,
  bottomSafe,
  layout,
  title,
  cols,
  rows,
  rowsAreArrays = false,
  tableOpts = {}
) {
  const compact = tableOpts.compact ?? layout?.compact ?? false;
  const cellFs = compact ? 8.2 : 8.2;
  const headFs = compact ? 8.2 : 8.4;
  const titleFs = compact ? 10 : 10.5;
  const titleGap = compact ? 3 : 6;
  const tailGap = compact ? 8 : 10;
  const padX = 4;
  const padY = compact ? 3.5 : 5;

  y = ensureY(doc, y, bottomSafe, 40, layout);
  doc.fontSize(titleFs).fillColor(BLUE_DARK);
  const titleEndY = pdfText(doc, title, left, y, contentW, { align: "right", fontSize: titleFs });
  y = titleEndY + titleGap;
  const widths = cols.map((c) => contentW * c.w);

  // שורה אחת: הגובה נקבע לפי התא הגבוה, והטקסט ממורכז אנכית כדי שלא ייחתך
  const measureRow = (texts, fs) => {
    doc.fontSize(fs);
    const hs = texts.map((t, ci) => measureRtl(doc, t, widths[ci] - padX * 2, { fontSize: fs, align: "right" }));
    return { hs, rowH: Math.max(...hs) + padY * 2 };
  };
  const paintRow = (texts, fs, fill, color, m) => {
    doc.save();
    doc.rect(left, y, contentW, m.rowH).fill(fill);
    doc.lineWidth(0.6).strokeColor("#cbd5e1").rect(left, y, contentW, m.rowH).stroke();
    let lx = left + contentW;
    for (let ci = 0; ci < widths.length - 1; ci++) {
      lx -= widths[ci];
      doc.moveTo(lx, y).lineTo(lx, y + m.rowH).lineWidth(0.4).strokeColor("#dbe2ea").stroke();
    }
    doc.restore();
    let rx = left + contentW;
    for (let ci = 0; ci < texts.length; ci++) {
      rx -= widths[ci];
      doc.fontSize(fs).fillColor(color);
      pdfText(doc, texts[ci], rx + padX, y + (m.rowH - m.hs[ci]) / 2, widths[ci] - padX * 2, { align: "right" });
    }
    y += m.rowH;
  };
  const headTexts = cols.map((c) => String(c.label));
  const drawHeader = () => {
    const m = measureRow(headTexts, headFs);
    paintRow(headTexts, headFs, GREY_TABLE_HEAD, "#1e293b", m);
  };

  y = ensureY(doc, y, bottomSafe, 30, layout);
  drawHeader();
  for (let ri = 0; ri < rows.length; ri++) {
    const row = rows[ri];
    const cellTexts = cols.map((c, ci) => String((rowsAreArrays ? row[ci] : row[c.key]) ?? "—"));
    const m = measureRow(cellTexts, cellFs);
    if (y + m.rowH > bottomSafe - 2) {
      // לא משמיטים שורות: ממשיכים בעמוד חדש (גם על דף הבלנק) עם כותרת הטבלה
      doc.addPage();
      doc.font("Hebrew");
      y = layout?.contentTop ?? doc.page.margins.top;
      drawHeader();
    }
    paintRow(cellTexts, cellFs, ri % 2 === 0 ? "#f8fafc" : "#ffffff", "#0f172a", m);
  }
  return y + tailGap;
}

function drawCompactKeyValue(doc, left, contentW, y, rows) {
  const labelW = 108;
  const valW = contentW - labelW - 8;
  const valX = left;
  const labelX = left + contentW - labelW;
  for (let i = 0; i < rows.length; i++) {
    const [label, val] = rows[i];
    const rowH = 11;
    doc.fontSize(6.8).fillColor("#64748b");
    pdfText(doc, label, labelX, y + 1, labelW, { align: "right" });
    doc.fontSize(7).fillColor("#0f172a");
    pdfText(doc, String(val ?? "—"), valX, y + 1, valW, { align: "right" });
    y += rowH;
  }
  return y + 2;
}

/** ערך שמולא באמת (לא ריק ולא מקף) */
function compactFilled(v) {
  const s = String(v ?? "").trim();
  return s && s !== "—" && s !== "-" ? s : "";
}

/** שורת פרטים: רק שדות שמולאו, כדי שלא יופיעו מקפים ריקים */
function compactMetaLine(parts) {
  return parts
    .filter(([, v]) => compactFilled(v))
    .map(([k, v]) => (k ? `${k}: ${compactFilled(v)}` : compactFilled(v)))
    .join("   |   ");
}

/** לוח פרטים אפור בראש האישור (מצב בלנק) */
function drawCompactMetaPanel(doc, left, contentW, y, lineDefs) {
  const lines = lineDefs.map(compactMetaLine).filter(Boolean);
  if (!lines.length) return y;
  return drawGreyMetaPanel(doc, left, contentW, y, lines, 9) - 4;
}

/**
 * הערות ובאנר סטטוס בסוף גוף האישור. אם אין מקום מעל אזור החתימה, עוברים לעמוד חדש
 * במקום להשמיט אותם.
 */
function drawCompactNotesBanner(doc, left, contentW, y, bodyBottom, layout, { notes = "", banner = "", fail = false } = {}) {
  const noteText = String(notes || "").trim();
  const bannerText = String(banner || "").trim();
  const bannerH = 24;
  doc.fontSize(9);
  const notesH = noteText ? lineHeight(doc, 10) + 2 + measureRtl(doc, noteText, contentW, { fontSize: 9, lineGap: 1.5 }) + 8 : 0;
  const need = notesH + (bannerText ? bannerH + 4 : 0);
  if (need && y + need > bodyBottom) {
    doc.addPage();
    doc.font("Hebrew");
    y = layout?.contentTop ?? doc.page.margins.top;
  }
  if (noteText) {
    doc.fontSize(10).fillColor(BLUE_DARK);
    y = pdfText(doc, "הערות", left, y, contentW, { align: "right" }) + 2;
    doc.fontSize(9).fillColor("#334155");
    y = rtlBlock(doc, noteText, left, y, contentW, { lineGap: 1.5 }) + 8;
  }
  if (bannerText) {
    doc.save();
    doc.roundedRect(left, y, contentW, bannerH, 3).fill(fail ? RED_FAIL : BLUE);
    doc.restore();
    doc.fontSize(11).fillColor("#ffffff");
    pdfText(doc, bannerText, left, y + (bannerH - lineHeight(doc, 11)) / 2, contentW, { align: "center" });
    y += bannerH + 4;
  }
  return y;
}

function renderInstallationBodyCompact(doc, certificate, inspector, extra, left, contentW, y, bottomSafe, layout, meta) {
  const bodyBottom = bottomSafe - layout.signatureReserve;
  const metaLine = compactMetaLine;
  const metaLines = [
    metaLine([
      ["לקוח", meta.clientName],
      ["תאריך בדיקה", meta.inspectionDate],
      ["סוג המתקן", meta.installationType],
    ]),
    metaLine([
      ["כתובת", certificate.address],
      ["מטרת הבדיקה", meta.inspectionPurpose],
    ]),
    metaLine([
      ["חיבור", extra.connectionExisting || certificate.connectionSize],
      ["הגנה", certificate.groundingValue],
      ["בידוד", certificate.insulation],
    ]),
  ].filter(Boolean);
  if (metaLines.length) {
    y = drawGreyMetaPanel(doc, left, contentW, y, metaLines, 9) - 4;
  }

  const techRows = parseTechRows(extra);
  y = drawTechFourColumnTable(doc, left, contentW, y, bodyBottom, layout, techRows, { compact: true });

  const visual = parseVisualList(extra);
  if (visual.length) {
    doc.fontSize(10).fillColor(BLUE_DARK);
    y = pdfText(doc, "סיכום בדיקה ויזואלית", left, y, contentW, { align: "right" }) + 3;
  }
  const half = Math.ceil(visual.length / 2);
  const rightCol = visual.slice(0, half);
  const leftCol = visual.slice(half);
  const colGap = 14;
  const innerW = (contentW - colGap) / 2;
  let yv = y;
  // פריט עם סימן וי מצויר (הגופן לא כולל את התו ✓)
  const checkItem = (text, x, w, ty) => {
    const markW = 12;
    const cx = x + w - markW + 2;
    const cy = ty + 2.5;
    doc.save();
    doc.moveTo(cx, cy + 3.5).lineTo(cx + 3, cy + 6.5).lineTo(cx + 8.5, cy).lineWidth(1.4).strokeColor("#15803d").stroke();
    doc.restore();
    doc.fontSize(8.8).fillColor("#1e293b");
    return pdfText(doc, text, x, ty, w - markW - 2, { align: "right" });
  };
  for (let i = 0; i < Math.max(leftCol.length, rightCol.length); i++) {
    const a = rightCol[i];
    const b = leftCol[i];
    const ya = a ? checkItem(a, left + innerW + colGap, innerW, yv) : yv;
    const yb = b ? checkItem(b, left, innerW, yv) : yv;
    yv = Math.max(ya, yb) + 2;
  }
  y = yv + 6;

  y = drawCompactNotesBanner(doc, left, contentW, y, bodyBottom, layout, {
    notes: certificate.notes,
    banner: meta.finalBanner,
  });

  y = drawSignatureFooter(doc, certificate, inspector, left, contentW, bodyBottom, bottomSafe, layout, {
    compact: true,
    fixedY: true,
  });
  return y;
}

function renderInstallationBody(doc, certificate, inspector, extra, left, contentW, y, bottomSafe, layout, meta) {
  if (layout.compact) {
    return renderInstallationBodyCompact(doc, certificate, inspector, extra, left, contentW, y, bottomSafe, layout, meta);
  }
  y = ensureY(doc, y, bottomSafe, 90, layout);
  y = drawGreyMetaPanel(doc, left, contentW, y, [
    `שם הלקוח: ${meta.clientName}    ·    תאריך בדיקה: ${meta.inspectionDate || "—"}`,
    `כתובת המתקן: ${certificate.address || "—"}    ·    סוג המתקן: ${meta.installationType}`,
    `מטרת בדיקה: ${meta.inspectionPurpose}    ·    מס׳ מסמך: ${meta.docNo || "—"}${meta.workflow ? ` · ${statusLabel(meta.workflow)}` : ""}`,
  ]);

  // נתוני חיבור ואספקה
  y = ensureY(doc, y, bottomSafe, 48, layout);
  doc.fontSize(10.5).fillColor(BLUE_DARK); pdfText(doc, "נתוני חיבור ואספקה", left, y, contentW, { align: "right" });
  y = doc.y + 8;
  doc.fontSize(9.2).fillColor("#1e293b");
  const connExisting = String(extra.connectionExisting || certificate.connectionSize || "—").trim();
  const connRequested = String(extra.connectionRequested || "—").trim();
  const panelMeter = String(extra.panelMeterNo || "—").trim();
  rtlBlock(
    doc,
    `חיבור קיים: ${connExisting}    ·    חיבור מבוקש: ${connRequested}    ·    לוח/מונה: ${panelMeter}`,
    left,
    y,
    contentW
  );
  rtlBlock(
    doc,
    `שיטת הגנה: ${certificate.groundingValue || "—"}    ·    בידוד: ${certificate.insulation || "—"}`,
    left,
    doc.y + 4,
    contentW
  );
  y = doc.y + 10;

  // טבלת תוצאות בדיקה טכנית
  const techRows = parseTechRows(extra);
  y = drawTechFourColumnTable(doc, left, contentW, y, bottomSafe, layout, techRows);

  // סיכום בדיקה ויזואלית
  const visual = parseVisualList(extra);
  y = ensureY(doc, y, bottomSafe, 28, layout);
  doc.fontSize(10.5).fillColor(BLUE_DARK); pdfText(doc, "סיכום בדיקה ויזואלית", left, y, contentW, { align: "right" });
  y += 14;
  const half = Math.ceil(visual.length / 2);
  const leftCol = visual.slice(0, half);
  const rightCol = visual.slice(half);
  const colGap = 18;
  const innerW = (contentW - colGap) / 2;
  let yv = y;
  const rowH = 13;
  const maxRows = Math.max(leftCol.length, rightCol.length);
  for (let i = 0; i < maxRows; i++) {
    yv = ensureY(doc, yv, bottomSafe, rowH + 4, layout);
    const a = leftCol[i];
    const b = rightCol[i];
    if (a) {
      doc.fontSize(8.6).fillColor("#1e293b");
      pdfText(doc, `+  ${a}`, left + innerW + colGap, yv, innerW, { align: "right" });
    }
    if (b) {
      doc.fontSize(8.6).fillColor("#1e293b");
      pdfText(doc, `+  ${b}`, left, yv, innerW, { align: "right" });
    }
    yv += rowH;
  }
  y = yv + 10;

  // מסקנות והערות
  const notes = (certificate.notes || "").trim() || "לא צוינו הערות.";
  y = ensureY(doc, y, bottomSafe, 80, layout);
  doc.save();
  doc.moveTo(left, y).lineTo(left + 150, y).lineWidth(1.1).strokeColor(BROWN_ACCENT).stroke();
  doc.restore();
  y += 5;
  doc.fontSize(11).fillColor("#0f172a"); pdfText(doc, "מסקנות והערות", left, y, contentW, { align: "right" });
  y += 12;
  const nh = Math.min(
    120,
    Math.max(36, measureRtl(doc, notes, contentW - 20, { align: "right", lineGap: 2 }) + 16)
  );
  y = ensureY(doc, y, bottomSafe, nh + 8, layout);
  doc.save();
  doc.roundedRect(left, y, contentW, nh, 2).fill("#f1f5f9").stroke("#e2e8f0");
  doc.restore();
  doc.fontSize(9).fillColor("#334155");
  pdfText(doc, notes, left + 10, y + 8, contentW - 20, { align: "right", lineGap: 2 });
  y += nh + 14;

  // באנר סטטוס
  const closingH = 40 + estimateSignatureFooterHeight(doc, inspector, contentW);
  y = ensureY(doc, y, bottomSafe, closingH, layout);
  doc.save();
  doc.rect(left, y, contentW, 32).fill(BLUE);
  doc.restore();
  doc.fontSize(12.5).fillColor("#ffffff");
  pdfText(doc, meta.finalBanner, left, y + 8, contentW, { align: "center" });
  y += 40;

  y = drawSignatureFooter(doc, certificate, inspector, left, contentW, y, bottomSafe, layout, {
    skipEnsureY: true,
  });
  return y;
}

function drawTechFourColumnTable(doc, left, contentW, y, bottomSafe, layout, techRows, tableOpts = {}) {
  const compact = tableOpts.compact ?? layout?.compact ?? false;
  const titleFs = compact ? 10 : 10.5;
  const cellFs = compact ? 8.6 : 8.8;
  const headFs = compact ? 8.6 : 8.8;
  const padX = 6;
  const padY = compact ? 4 : 5;
  const lh = (fs) => lineHeight(doc, fs);

  // כותרת הטבלה: הגובה נמדד מהגופן, כך שהטבלה לא מסתירה אותה
  y = ensureY(doc, y, bottomSafe, lh(titleFs) + 40, layout);
  doc.fontSize(titleFs).fillColor(BLUE_DARK);
  y = pdfText(doc, "תוצאות בדיקה טכנית", left, y, contentW, { align: "right" }) + 3;

  // מימין לשמאל: תיאור, תוצאה, תיאור, תוצאה. התיאור רחב והתוצאה צרה
  const wDesc = contentW * 0.33;
  const wRes = contentW * 0.17;
  const colWs = [wDesc, wRes, wDesc, wRes];
  const colX = [];
  {
    let rx = left + contentW;
    for (const w of colWs) {
      rx -= w;
      colX.push(rx);
    }
  }

  const drawRow = (cells, fs, fill, color) => {
    doc.fontSize(fs);
    const heights = cells.map((t, i) => (t ? measureRtl(doc, t, colWs[i] - padX * 2, { fontSize: fs }) : lh(fs)));
    const rowH = Math.max(...heights) + padY * 2;
    y = ensureY(doc, y, bottomSafe, rowH + 2, layout);
    doc.save();
    doc.rect(left, y, contentW, rowH).fill(fill);
    doc.restore();
    doc.save();
    doc.lineWidth(0.6).strokeColor("#cbd5e1");
    doc.rect(left, y, contentW, rowH).stroke();
    for (let i = 1; i < colX.length; i++) {
      const x = colX[i - 1];
      doc.moveTo(x, y).lineTo(x, y + rowH).lineWidth(i === 2 ? 1 : 0.5).stroke();
    }
    doc.restore();
    cells.forEach((t, i) => {
      if (!t) return;
      const ty = y + (rowH - heights[i]) / 2;
      doc.fontSize(fs).fillColor(color);
      pdfText(doc, t, colX[i] + padX, ty, colWs[i] - padX * 2, { align: i % 2 === 1 ? "center" : "right" });
    });
    y += rowH;
  };

  drawRow(["תיאור הבדיקה", "תוצאה", "תיאור הבדיקה", "תוצאה"], headFs, GREY_TABLE_HEAD, "#1e293b");

  const pairs = techRows.map((r) => ({
    d: String(r.description || "—").trim() || "—",
    r: String(r.result || "—").trim() || "—",
  }));
  for (let i = 0; i < pairs.length; i += 2) {
    const p1 = pairs[i];
    const p2 = pairs[i + 1];
    drawRow(
      [p1.d, p1.r, p2 ? p2.d : "", p2 ? p2.r : ""],
      cellFs,
      (i / 2) % 2 === 0 ? "#f8fafc" : "#ffffff",
      "#0f172a"
    );
  }
  return y + (compact ? 8 : 10);
}

function drawKeyValueTable(doc, left, contentW, y, bottomSafe, layout, title, rows) {
  y = ensureY(doc, y, bottomSafe, 28, layout);
  doc.fontSize(10.5).fillColor(BLUE_DARK);
  pdfText(doc, title, left, y, contentW, { align: "right" });
  y += 12;
  const labelW = 128;
  const valW = contentW - labelW - 16;
  const valX = left + 8;
  const labelX = left + contentW - labelW - 4;
  for (let i = 0; i < rows.length; i++) {
    const [label, val] = rows[i];
    const valStr = String(val ?? "—");
    const rowH = Math.max(22, measureRtl(doc, valStr, valW, { fontSize: 9, align: "right" }) + 10);
    y = ensureY(doc, y, bottomSafe, rowH + 2, layout);
    doc.save();
    doc.rect(left, y, contentW, rowH).fill(i % 2 === 0 ? "#f8fafc" : "#fff").stroke("#e2e8f0");
    doc.restore();
    doc.fontSize(8.5).fillColor("#64748b");
    pdfText(doc, label, labelX, y + 6, labelW, { align: "right" });
    doc.fontSize(9).fillColor("#0f172a");
    pdfText(doc, valStr, valX, y + 5, valW, { align: "right" });
    y += rowH;
  }
  return y + 8;
}

function defaultDeclarationText() {
  return "אני החתום מטה מצהיר כי בדקתי את המתקן האמור לעיל בהתאם להוראות חוק החשמל, תשי״ד–1954, ותקנותיו, וכי המתקן עומד בדרישות התקן הישראלי ובהנחיות רשות החשמל.";
}

function estimateSignatureFooterHeight(doc, inspector, contentW) {
  const decl = String(inspector?.inspectorDeclarationText || "").trim() || defaultDeclarationText();
  const colW = contentW / 2 - 8;
  const declH = measureRtl(doc, decl, colW - 8, { fontSize: 7.8, align: "right", lineGap: 1.5 });
  return 14 + Math.max(declH, 78) + 16;
}

function countValidPhotos(photos) {
  if (!Array.isArray(photos)) return 0;
  return photos.filter((p) => dataUrlToBuffer(p?.data)).length;
}

/** Notice on main certificate when field photos are attached. */
function drawAttachedPhotosNotice(doc, left, contentW, y, count) {
  if (!count) return y;
  const boxH = 24;
  doc.save();
  doc.roundedRect(left, y, contentW, boxH, 4).lineWidth(1).fillAndStroke("#eff6ff", BLUE);
  doc.fontSize(8.2).fillColor(BLUE_DARK);
  rtlBlock(
    doc,
    `צורפו ${count} תמונות מהשטח — ראו נספח תיעוד ויזואלי בעמודים הבאים.`,
    left + 10,
    y + 7,
    contentW - 20,
    { fontSize: 8.2 }
  );
  doc.restore();
  return y + boxH + 6;
}

/** Photo appendix on separate page(s) after the main certificate. */
function appendPhotoAppendix(doc, photos, inspector, certificate, meta) {
  const valid = (Array.isArray(photos) ? photos : [])
    .map((p, i) => ({ name: p?.name || "", idx: i + 1, buf: dataUrlToBuffer(p?.data) }))
    .filter((p) => p.buf);
  if (!valid.length) return;

  const m = doc.page.margins;
  const pageW = doc.page.width;
  const left = m.left;
  const contentW = pageW - m.left - m.right;
  const bottomSafe = doc.page.height - m.bottom - 24;
  const perPage = 2;

  doc._skipBlankBackground = true;
  for (let start = 0; start < valid.length; start += perPage) {
    doc.addPage();
    doc.font("Hebrew");
    let y = m.top;

    doc.save();
    doc.rect(left, y, contentW, 30).fill(BLUE_DARK);
    doc.fillColor("#ffffff");
    doc.fontSize(12);
    pdfText(doc, "נספח — תיעוד ויזואלי מהשטח", left, y + 9, contentW, { align: "center" });
    doc.restore();
    y += 38;

    doc.fontSize(8.5).fillColor("#475569");
    const sub = [
      certificate.facilityName || "",
      meta.docNo ? `מס' אישור ${meta.docNo}` : "",
      `${valid.length} תמונות`,
    ]
      .filter(Boolean)
      .join(" · ");
    y = rtlBlock(doc, sub, left, y, contentW) + 10;

    const batch = valid.slice(start, start + perPage);
    const imgH = batch.length > 1 ? 230 : 300;
    for (const p of batch) {
      const frameY = y;
      const frameH = imgH + 22;
      doc.save();
      doc.roundedRect(left, frameY, contentW, frameH, 5).lineWidth(0.8).fillAndStroke("#f8fafc", "#cbd5e1");
      doc.restore();
      try {
        doc.image(p.buf, left + 8, frameY + 6, {
          fit: [contentW - 16, imgH],
          align: "center",
          valign: "center",
        });
      } catch {
        /* skip broken image */
      }
      doc.fontSize(8).fillColor("#64748b");
      rtlBlock(
        doc,
        `תמונה ${p.idx}${p.name ? ` — ${p.name}` : ""}`,
        left + 10,
        frameY + imgH + 10,
        contentW - 20
      );
      y = frameY + frameH + 14;
      if (y > bottomSafe - imgH && batch.length > 1) break;
    }
  }
  doc._skipBlankBackground = false;
}

/** חותמת החשמלאי (תמונה שהועלתה או חותמת מצוירת) וחתימת היד מעליה */
function drawStampAndSignature(doc, inspector, x, y, stampW, stampH, { stampBuf, sigBuf, hasInspectorStampInfo }) {
  if (stampBuf) {
    try {
      doc.image(stampBuf, x, y, { fit: [stampW, stampH], align: "center", valign: "top" });
      if (sigBuf) {
        // חתימת יד מעל החותמת שהועלתה
        try {
          doc.image(sigBuf, x + 4, y + stampH * 0.15, {
            fit: [stampW - 8, stampH * 0.85],
            align: "center",
            valign: "center",
          });
        } catch {
          /* דילוג */
        }
      }
    } catch {
      if (hasInspectorStampInfo) drawInspectorStampVector(doc, inspector, x, y, stampW, stampH, sigBuf);
    }
  } else if (hasInspectorStampInfo) {
    drawInspectorStampVector(doc, inspector, x, y, stampW, stampH, sigBuf);
  } else if (sigBuf) {
    try {
      doc.image(sigBuf, x, y, { fit: [stampW, stampH * 0.7] });
    } catch {
      /* דילוג */
    }
  }
}

function drawSignatureFooter(doc, certificate, inspector, left, contentW, y, bottomSafe, layout, opts = {}) {
  const compact = !!opts.compact;
  const declText = String(inspector?.inspectorDeclarationText || "").trim() || defaultDeclarationText();
  const blockH = compact ? layout.signatureReserve : estimateSignatureFooterHeight(doc, inspector, contentW);
  const photoCount = layout?.attachedPhotoCount || 0;
  const noticeH = photoCount > 0 ? 30 : 0;

  if (layout?.attachedPhotoCount > 0) {
    if (opts.fixedY) {
      drawAttachedPhotosNotice(
        doc,
        left,
        contentW,
        bottomSafe - layout.signatureReserve - noticeH,
        layout.attachedPhotoCount
      );
    } else {
      y = drawAttachedPhotosNotice(doc, left, contentW, y, layout.attachedPhotoCount);
    }
  }

  if (opts.fixedY) {
    y = bottomSafe - layout.signatureReserve;
  } else if (!opts.skipEnsureY) {
    y = ensureY(doc, y, bottomSafe, blockH + noticeH, layout);
  }

  const midX = left + contentW / 2;
  const sigColW = contentW / 2 - 6;
  const declColW = sigColW;
  const titleFs = compact ? 9 : 10;
  const declFs = compact ? 7.8 : 7.8;
  const declOpts = { fontSize: declFs, align: "right", lineGap: compact ? 1.2 : 1.5 };
  const bodyY = y + (compact ? 15 : 14);

  doc.fontSize(titleFs).fillColor(BLUE_DARK);
  pdfText(doc, "הצהרת החשמלאי", midX + 2, y, declColW - 2, { align: "right", fontSize: titleFs });
  pdfText(doc, "חתימה וחותמת החשמלאי", left, y, sigColW - 2, { align: "right", fontSize: titleFs });

  const sigLineY = y + (compact ? 15 : 15);
  doc.save();
  doc.moveTo(left + 10, sigLineY)
    .lineTo(left + sigColW - 10, sigLineY)
    .lineWidth(0.6)
    .strokeColor("#94a3b8")
    .stroke();
  doc.restore();

  doc.fontSize(declFs).fillColor("#334155");
  const declEndY = pdfText(doc, declText, midX + 2, bodyY, declColW - 4, declOpts);

  const sigBuf = dataUrlToBuffer(certificate.signatureData);
  const stampBuf = dataUrlToBuffer(inspector?.stampData);
  const mmToPtLocal = 2.83465;
  const offX = Number(inspector?.stampOffsetXmm || 0) * mmToPtLocal;
  const offY = Number(inspector?.stampOffsetYmm || 0) * mmToPtLocal;

  const stampW = compact ? 158 : 188;
  const stampH = compact ? 54 : 64;
  const stampX = left + Math.max(0, (sigColW - stampW) / 2);
  const stampY = sigLineY + 7;
  const hasInspectorStampInfo = Boolean(
    inspectorStampName(inspector) !== "—" ||
      String(inspector?.licenseNo || "").trim() ||
      String(inspector?.phone || "").trim()
  );

  drawStampAndSignature(doc, inspector, stampX + offX, stampY + offY, stampW, stampH, {
    stampBuf,
    sigBuf,
    hasInspectorStampInfo,
  });
  if (!compact) {
    doc.fontSize(7).fillColor("#94a3b8");
    pdfText(doc, "חתימה דיגיטלית / סריקה", left + 8, stampY + stampH + 4, stampW, { align: "center" });
  }

  return compact ? bottomSafe - 2 : Math.max(declEndY, stampY + stampH + 14) + 12;
}

// ── מכתב חופשי על הבלנק: תאריך, לכבוד, הנדון, גוף חופשי, חתימה וחותמת ─────────────

/** טקסט ההצגה של סוג "מכתב" ברשימות ובשיתוף */
function letterTextBlock(v) {
  return String(v ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
}

function renderLetterBody(doc, certificate, inspector, extra, layout, meta) {
  const { left, contentW, bottomSafe } = layout;
  let y = meta.y;
  const metaColor = "#475569";

  // תאריך (שמאל) וסימוכין (ימין) באותה שורה
  const dateTop = y;
  doc.fontSize(10.5).fillColor(metaColor);
  let dy = pdfText(doc, `תאריך: ${meta.issueDate || "—"}`, left, dateTop, contentW * 0.5, { align: "left" });
  if (meta.issueDateHebrew) {
    doc.fontSize(9.5).fillColor(metaColor);
    dy = pdfText(doc, meta.issueDateHebrew, left, dy + 1, contentW * 0.5, { align: "left" });
  }
  let ry = dateTop;
  if (meta.docNo) {
    doc.fontSize(10).fillColor(metaColor);
    ry = pdfText(doc, `סימוכין: ${meta.docNo}`, left + contentW * 0.5, dateTop, contentW * 0.5, { align: "right" });
  }
  y = Math.max(dy, ry) + 16;

  // לכבוד
  const recipient = letterTextBlock(extra.recipient);
  if (recipient) {
    doc.fontSize(11).fillColor("#0f172a");
    y = pdfText(doc, "לכבוד", left, y, contentW, { align: "right" }) + 1;
    doc.fontSize(11).fillColor("#0f172a");
    y = pdfText(doc, recipient, left, y, contentW, { align: "right", lineGap: 2 }) + 16;
  }

  // הנדון: ממורכז, מודגש בצבע ובקו תחתון
  const subject = letterTextBlock(extra.subject);
  if (subject) {
    const fs = 12.5;
    const label = `הנדון: ${subject}`;
    doc.fontSize(fs).fillColor(BLUE_DARK);
    const lines = expandWrappedLines(doc, label, contentW * 0.86, { fontSize: fs });
    for (const line of lines) {
      const w = Math.min(contentW * 0.86, measureLogicalLine(doc, line, { fontSize: fs }));
      drawLogicalRtlLine(doc, line, left, y, contentW, { align: "center", fontSize: fs, fillColor: BLUE_DARK });
      const uy = y + fs * 1.18;
      doc.save();
      doc.moveTo(left + (contentW - w) / 2, uy).lineTo(left + (contentW + w) / 2, uy).lineWidth(0.8).strokeColor(BLUE_DARK).stroke();
      doc.restore();
      y += lineHeight(doc, fs) + 3;
    }
    y += 14;
  }

  // גוף המכתב: שורה אחר שורה, עם מעבר עמוד כשצריך
  const body = letterTextBlock(extra.body || certificate.notes);
  const bodyFs = 11;
  const bodyGap = 4.5;
  const pageBottom = bottomSafe - 6;
  const newPage = () => {
    doc.addPage();
    doc.font("Hebrew");
    return layout.contentTop;
  };
  if (body) {
    doc.fontSize(bodyFs);
    const lines = expandWrappedLines(doc, body, contentW, { fontSize: bodyFs });
    for (const line of lines) {
      const lh = lineHeight(doc, bodyFs) + bodyGap;
      if (y + lh > pageBottom) y = newPage();
      if (line) {
        drawLogicalRtlLine(doc, line, left, y, contentW, { align: "right", fontSize: bodyFs, fillColor: "#1e293b" });
        y += lh;
      } else {
        y += lh * 0.6; // רווח בין פסקאות
      }
    }
    y += 18;
  }

  // סיום וחתימה בצד שמאל של הדף
  const closing = letterTextBlock(extra.closing) || "בברכה,";
  const sigW = 190;
  const stampW = 170;
  const stampH = 62;
  const signer = letterTextBlock(extra.signerName) || inspectorStampName(inspector);
  const signerTitle = letterTextBlock(extra.signerTitle);
  const blockH = 22 + (extra.showStamp === false ? 26 : stampH + 8) + 34;
  if (y + blockH > pageBottom) y = newPage();
  const sx = left + 8;
  doc.fontSize(11).fillColor("#0f172a");
  y = pdfText(doc, closing, sx, y, sigW, { align: "center" }) + 6;
  if (extra.showStamp !== false) {
    const sigBuf = dataUrlToBuffer(certificate.signatureData);
    const stampBuf = dataUrlToBuffer(inspector?.stampData);
    const hasInspectorStampInfo = Boolean(
      inspectorStampName(inspector) !== "—" || String(inspector?.licenseNo || "").trim() || String(inspector?.phone || "").trim()
    );
    drawStampAndSignature(doc, inspector, sx + (sigW - stampW) / 2, y, stampW, stampH, { stampBuf, sigBuf, hasInspectorStampInfo });
    y += stampH + 8;
  } else {
    y += 26;
  }
  if (signer && signer !== "—") {
    doc.fontSize(10.5).fillColor(BLUE_DARK);
    y = pdfText(doc, signer, sx, y, sigW, { align: "center" });
  }
  if (signerTitle) {
    doc.fontSize(9.5).fillColor(metaColor);
    y = pdfText(doc, signerTitle, sx, y, sigW, { align: "center" });
  }
  return y;
}

/** לבדיקות: סדר ההנחה של קטעי שורה (מימין לשמאל) */
export { buildLineTokens as _buildLineTokensForTest };
