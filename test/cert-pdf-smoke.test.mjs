import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCertificatePdfBuffer } from "../certificate-pdf.mjs";
import { defaultExtraForType, waterTempVerdict, filterWaterHeaterChecksForOutput } from "../lib/cert-types.mjs";

const inspector = {
  name: "אברהם רובינשטיין - רובינשטיין חשמל",
  licenseNo: "949789",
  phone: "0587600807",
  email: "a0587600807@gmail.com",
  inspectorDeclarationText: "",
};

const baseCert = {
  id: 1,
  facilityName: "מתקן בדיקה",
  address: "בניין דוד 18",
  connectionSize: "3*80",
  groundingValue: "TT",
  insulation: "",
  notes: "הערות בדיקה",
  photos: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

test("installation certificate PDF builds", async () => {
  const buf = await buildCertificatePdfBuffer({
    certificate: {
      ...baseCert,
      docType: "installation",
      extra: {
        ...defaultExtraForType("installation"),
        clientName: "פיצה אורי ביתר",
        installationType: "חנות / מסחרי",
        inspectionDate: "2026-04-16",
        techInspection: [
          { description: "לולאת תקלה (LT)", result: "0.44" },
          { description: "בידוד (L-PE)", result: "2.2" },
        ],
      },
    },
    inspector,
  });
  assert.ok(buf.length > 2000);
  assert.equal(buf.slice(0, 4).toString(), "%PDF");
});

test("portable certificate PDF builds with appliance table", async () => {
  const buf = await buildCertificatePdfBuffer({
    certificate: {
      ...baseCert,
      docType: "portable",
      facilityName: "משרדי הייטק",
      extra: {
        ...defaultExtraForType("portable"),
        employerName: "חברת ABC",
        inspectionDate: "2026-05-01",
        appliances: [
          {
            assetId: "P-01",
            description: "מחשב נייד",
            location: "חדר 3",
            visualOk: "תקין",
            earthContinuity: "0.1",
            insulation: ">1M",
            leakage: "0.2mA",
            result: "תקין",
            nextTestDate: "2027-05-01",
          },
        ],
      },
    },
    inspector,
  });
  assert.ok(buf.length > 2000);
  assert.equal(buf.slice(0, 4).toString(), "%PDF");
});

test("ev_charging certificate PDF builds", async () => {
  const buf = await buildCertificatePdfBuffer({
    certificate: {
      ...baseCert,
      docType: "ev_charging",
      facilityName: "חניון בית פרטי",
      groundingValue: "TN-S",
      extra: {
        ...defaultExtraForType("ev_charging"),
        ownerName: "ישראל ישראלי",
        stationManufacturer: "Wallbox",
        stationModel: "Pulsar Plus",
        stationSerial: "WB-12345",
        stationPowerKw: "22",
        chargeType: "AC",
        connectorType: "Type 2",
        inspectionDate: "2026-06-01",
      },
    },
    inspector,
  });
  assert.ok(buf.length > 2000);
  assert.equal(buf.slice(0, 4).toString(), "%PDF");
});

test("ev_charging certificate PDF with Hebrew fields builds", async () => {
  const buf = await buildCertificatePdfBuffer({
    certificate: {
      ...baseCert,
      docType: "ev_charging",
      extra: {
        ...defaultExtraForType("ev_charging"),
        ownerName: "ישראל ישראלי",
        inspectionDate: "2026-06-22",
      },
    },
    inspector,
  });
  assert.ok(buf.length > 2000);
  assert.equal(buf.slice(0, 4).toString(), "%PDF");
});

test("blank EV certificate renders on a single page", async () => {
  const blankPng =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const buf = await buildCertificatePdfBuffer({
    certificate: {
      ...baseCert,
      docType: "ev_charging",
      notes: "תקין",
      extra: {
        ...defaultExtraForType("ev_charging"),
        ownerName: "ישראל ישראלי",
        installerName: "אברהם",
        installerLicense: "123123",
        stationManufacturer: "100",
        stationModel: "500",
        stationSerial: "123123",
        stationPowerKw: "20",
        chargeType: "AC/DC",
        connectorType: "CCS",
        inspectionDate: "2026-06-22",
        importerDeclarationRef: "123456",
        importerDeclarationDate: "2026-06-14",
      },
    },
    inspector: {
      ...inspector,
      useBlankTemplate: true,
      blankTemplateData: blankPng,
      blankOffsetXmm: 0,
      blankOffsetYmm: 0,
      blankScale: 1,
    },
  });
  const raw = buf.toString("latin1");
  assert.ok(!raw.includes("\u05DE\u05EA\u05D5\u05DA 2"), "blank EV PDF should not span 2 pages");
  assert.ok(buf.length > 3000, "blank EV PDF should include title and stamp content");
});

test("blank EV certificate with photos adds appendix pages", async () => {
  const blankPng =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const photoPng =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGQAAAAoCAYAAAAbr3KzAAAAFUlEQVR42mP8z5+hnoEIwDiqKJqQNgIA6K8B8uY7k5sAAAAASUVORK5CYII=";
  const buf = await buildCertificatePdfBuffer({
    certificate: {
      ...baseCert,
      docType: "ev_charging",
      photos: [{ name: "שטח 1.jpg", data: photoPng }],
      extra: {
        ...defaultExtraForType("ev_charging"),
        inspectionDate: "2026-06-22",
      },
    },
    inspector: {
      ...inspector,
      useBlankTemplate: true,
      blankTemplateData: blankPng,
    },
  });
  const raw = buf.toString("latin1");
  const pageCount = (raw.match(/\/Type\s*\/Page\b/g) || []).length;
  assert.ok(pageCount >= 2, `photo appendix should add pages (got ${pageCount})`);
  assert.ok(buf.length > 3500);
});

test("certificate PDF with blank letterhead builds", async () => {
  const blankPng =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const stampPng =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGQAAAAoCAYAAAAbr3KzAAAAFUlEQVR42mP8z5+hnoEIwDiqKJqQNgIA6K8B8uY7k5sAAAAASUVORK5CYII=";
  const buf = await buildCertificatePdfBuffer({
    certificate: {
      ...baseCert,
      docType: "ev_charging",
      extra: { ...defaultExtraForType("ev_charging"), inspectionDate: "2026-06-01" },
    },
    inspector: {
      ...inspector,
      useBlankTemplate: true,
      blankTemplateData: blankPng,
      blankOffsetXmm: 0,
      blankOffsetYmm: 0,
      blankScale: 1,
      stampData: stampPng,
    },
  });
  assert.ok(buf.length > 2000);
  assert.equal(buf.slice(0, 4).toString(), "%PDF");
});

test("water_heater certificate PDF builds", async () => {
  const buf = await buildCertificatePdfBuffer({
    certificate: {
      ...baseCert,
      docType: "water_heater",
      facilityName: "דירת מגורים",
      extra: {
        ...defaultExtraForType("water_heater"),
        clientName: "משפחת כהן",
        heaterManufacturer: "כרומגן",
        heaterCapacityLiters: "150",
        thermostatSetpoint: "45",
        inspectionDate: "2026-10-26",
        measurements: [
          { point: "ברז מטבח", temperature: "44" },
          { point: "מקלחת", temperature: "43.5" },
        ],
      },
    },
    inspector,
  });
  assert.ok(buf.length > 2000);
  assert.equal(buf.slice(0, 4).toString(), "%PDF");
});

test("water_heater verdict fails above 45°C", () => {
  const ok = waterTempVerdict({ measurements: [{ point: "מטבח", temperature: "45" }] });
  assert.equal(ok.status, "ok");
  const fail = waterTempVerdict({
    measurements: [
      { point: "מטבח", temperature: "44" },
      { point: "מקלחת", temperature: "47,5°C" },
    ],
  });
  assert.equal(fail.status, "fail");
  assert.equal(fail.maxTemp, 47.5);
  assert.equal(fail.rows[1].result, "לא תקין");
  assert.equal(waterTempVerdict(defaultExtraForType("water_heater")).status, "pending");
});

test("water_heater untested checks are omitted from the report", () => {
  assert.deepEqual(filterWaterHeaterChecksForOutput(defaultExtraForType("water_heater").checks), []);
  const kept = filterWaterHeaterChecksForOutput([
    { item: "הארקת גוף הדוד", result: "תקין" },
    { item: "מערבל תרמוסטטי", result: "—" },
  ]);
  assert.deepEqual(kept.map((c) => c.item), ["הארקת גוף הדוד"]);
});

// ── מכתב חופשי, טבלאות ארוכות וסדר טקסט מעורב ──────────────────────────────────
const blankPngForLetter =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("letter on the blank builds with subject and body", async () => {
  const buf = await buildCertificatePdfBuffer({
    certificate: {
      ...baseCert,
      docType: "letter",
      facilityName: "סיום עבודות",
      extra: {
        ...defaultExtraForType("letter"),
        recipient: "חברת הניהול\nלידי מר כהן",
        subject: "סיום עבודות חשמל",
        body: "פסקה ראשונה.\n\nפסקה שנייה עם 3×80A ו-30mA.",
      },
    },
    inspector: { ...inspector, useBlankTemplate: true, blankTemplateData: blankPngForLetter },
  });
  assert.equal(buf.slice(0, 4).toString(), "%PDF");
  const pageCount = (buf.toString("latin1").match(/\/Type\s*\/Page\b/g) || []).length;
  assert.equal(pageCount, 1);
});

test("letter with a very long body continues on another page", async () => {
  const body = Array.from({ length: 60 }, (_, i) => `שורה מספר ${i + 1} בגוף המכתב.`).join("\n");
  const buf = await buildCertificatePdfBuffer({
    certificate: { ...baseCert, docType: "letter", extra: { ...defaultExtraForType("letter"), subject: "בדיקה", body } },
    inspector: { ...inspector, useBlankTemplate: true, blankTemplateData: blankPngForLetter },
  });
  const pageCount = (buf.toString("latin1").match(/\/Type\s*\/Page\b/g) || []).length;
  assert.ok(pageCount >= 2, `expected 2+ pages, got ${pageCount}`);
});

test("long appliance table on the blank is not cut — it continues on page 2", async () => {
  const appliances = Array.from({ length: 30 }, (_, i) => ({ assetId: `P-${i + 1}`, description: "מחשב", location: "חדר", result: "תקין", nextTestDate: "2027-01-01" }));
  const buf = await buildCertificatePdfBuffer({
    certificate: { ...baseCert, docType: "portable", extra: { ...defaultExtraForType("portable"), appliances } },
    inspector: { ...inspector, useBlankTemplate: true, blankTemplateData: blankPngForLetter },
  });
  const pageCount = (buf.toString("latin1").match(/\/Type\s*\/Page\b/g) || []).length;
  assert.ok(pageCount >= 2, `expected 2+ pages, got ${pageCount}`);
});

test("mixed Hebrew/Latin lines are ordered right-to-left with mirrored brackets", async () => {
  const { _buildLineTokensForTest: tok } = await import("../certificate-pdf.mjs");
  const order = (s) => tok(s).map((t) => t.text).join("");
  // מימין לשמאל: "לולאת", רווח, "תקלה", רווח, סוגר (מוצג הפוך), LT, סוגר
  assert.equal(order("לולאת תקלה (LT)"), "לולאת תקלה )LT(");
  // "ו-IEC": האות ו מימין, אחריה המקף ואז IEC
  assert.equal(order("ו-IEC"), "ו-IEC");
  assert.deepEqual(tok("ו-IEC").map((t) => t.kind), ["hebrew", "neutral", "latin"]);
  // שורה בלי עברית נשארת רצף אחד משמאל לימין
  assert.deepEqual(tok(">200 MΩ").map((t) => t.text), [">200 MΩ"]);
  // מספר עם יחידה נשאר שלם
  assert.ok(tok("זרם 30mA").some((t) => t.text === "30mA"));
});
