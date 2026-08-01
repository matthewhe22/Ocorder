// api/_lib/excel.test.js
// Covers the admin order-list Excel export: the Order Type column, the
// quantity-based Items count (which must match the admin order list), and the
// Manager Admin Charge column — including the catalog fallback for orders
// placed before the charge was snapshotted onto items.

import { describe, it, expect, beforeAll } from "vitest";
import ExcelJS from "exceljs";
import { generateOrderListExcel } from "./excel.js";

const PLANS = [{
  id: "SP1",
  name: "Victoria One",
  products: [
    { id: "K1", name: "Fob",                       category: "keys", price: 36.5,   managerAdminCharge: 20 },
    { id: "K2", name: "Letterbox Key",             category: "keys", price: 0,      managerAdminCharge: 20 },
    { id: "P1", name: "OC Certificate - Standard",                   price: 183.13 },
  ],
}];

const ORDERS = [
  // Placed before the snapshot existed: no charge on the item at all.
  { id: "TOCS-LEGACY", date: "2026-07-02T00:00:00Z", orderCategory: "keys", status: "Paid", payment: "invoice",
    total: 148.5, contactInfo: { name: "Victor Leung", email: "victor@example.com" },
    items: [{ planId: "SP1", planName: "Victoria One", productId: "K1", productName: "Fob", lotNumber: "2807", qty: 3 }] },
  // Legacy item with no ids — resolvable by plan + product name only.
  { id: "TOCS-BYNAME", date: "2026-07-02T00:00:00Z", orderCategory: "keys", status: "Paid", payment: "invoice",
    total: 0, contactInfo: { name: "Nia Okafor", email: "nia@example.com" },
    items: [{ planName: "Victoria One", productName: "Letterbox Key", lotNumber: "101", qty: 2, managerAdminCharge: 0 }] },
  // Placed after the fix: carries its own snapshot.
  { id: "TOCS-NEW", date: "2026-07-03T00:00:00Z", orderCategory: "keys", status: "Processing", payment: "bank",
    total: 36.5, contactInfo: { name: "Sam Tran", email: "sam@example.com" },
    items: [{ planId: "SP1", planName: "Victoria One", productId: "K1", productName: "Fob", lotNumber: "5", qty: 1, managerAdminCharge: 20 }] },
  // OC order — no admin charge applies.
  { id: "TOCS-OC", date: "2026-07-04T00:00:00Z", orderCategory: "oc", status: "Issued", payment: "bank",
    total: 183.13, contactInfo: { name: "Ada Lovelace", email: "ada@example.com" },
    items: [{ planId: "SP1", planName: "Victoria One", productId: "P1", productName: "OC Certificate - Standard", lotNumber: "9", qty: 1 }] },
];

const HEADER_ROW = 4;
const FIRST_DATA_ROW = 5;

let ws;
let col; // header text → column index

async function build(orders, plans) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await generateOrderListExcel(orders, {}, plans));
  const sheet = wb.getWorksheet("Orders");
  const index = {};
  sheet.getRow(HEADER_ROW).eachCell((cell, c) => { index[String(cell.value)] = c; });
  return { sheet, index };
}

const cell = (row, header) => ws.getCell(row, col[header]).value;
const rowOf = id => FIRST_DATA_ROW + ORDERS.findIndex(o => o.id === id);

beforeAll(async () => {
  ({ sheet: ws, index: col } = await build(ORDERS, PLANS));
});

describe("generateOrderListExcel", () => {
  it("includes an Order Type column with a readable category label", () => {
    expect(col["Order Type"]).toBeDefined();
    expect(cell(rowOf("TOCS-LEGACY"), "Order Type")).toBe("Keys / Fobs");
    expect(cell(rowOf("TOCS-OC"),     "Order Type")).toBe("OC Certificate");
  });

  it("counts Items by quantity, matching the admin order list", () => {
    // One 3× fob line reads 3 — the admin list shows 3, so the export must too.
    expect(cell(rowOf("TOCS-LEGACY"), "Items")).toBe(3);
    expect(cell(rowOf("TOCS-NEW"),    "Items")).toBe(1);
  });

  it("exports the charge snapshotted on the order item", () => {
    expect(cell(rowOf("TOCS-NEW"), "Manager Admin Charge (AUD)")).toBe(20);
  });

  it("falls back to the plan catalog for orders with no snapshot", () => {
    expect(cell(rowOf("TOCS-LEGACY"), "Manager Admin Charge (AUD)")).toBe(60); // 3 × $20
    expect(cell(rowOf("TOCS-BYNAME"), "Manager Admin Charge (AUD)")).toBe(40); // 2 × $20, matched by name
  });

  it("leaves the charge blank when the building has none configured", () => {
    expect(cell(rowOf("TOCS-OC"), "Manager Admin Charge (AUD)")).toBe("");
  });

  it("writes the Date column as a real date, not text", async () => {
    const c = ws.getCell(rowOf("TOCS-NEW"), col["Date"]);
    expect(c.value).toBeInstanceOf(Date);
    expect(typeof c.value).not.toBe("string");
    expect(c.numFmt).toBe("dd/mm/yyyy");
  });

  it("resolves the calendar day in Australian time, matching invoices and emails", async () => {
    // 14:30 UTC on 1 July is already 2 July in Australia. The rest of the
    // server-side stack (pdf.js, email.js) formats order dates as
    // Australia/Sydney, and the admin list renders them in the viewer's local
    // timezone — the export used to disagree with both by showing the UTC day.
    const orders = [{
      id: "TOCS-TZ", date: "2026-07-01T14:30:00.000Z", orderCategory: "oc",
      status: "Issued", payment: "bank", total: 10, contactInfo: { name: "T" },
      items: [{ planId: "SP1", productId: "P1", productName: "X", planName: "Victoria One", lotNumber: "1", qty: 1 }],
    }];
    const { sheet, index } = await build(orders, PLANS);
    const value = sheet.getCell(FIRST_DATA_ROW, index["Date"]).value;

    expect(value).toBeInstanceOf(Date);
    expect(value.toISOString().slice(0, 10)).toBe("2026-07-02");
  });

  it("stores a whole-day value with no time component", async () => {
    // A fractional serial would make date-range filters in Excel behave oddly
    // at the boundaries.
    const value = ws.getCell(rowOf("TOCS-NEW"), col["Date"]).value;
    expect(value.toISOString()).toMatch(/T00:00:00\.000Z$/);
  });

  it("sorts chronologically rather than as text", async () => {
    // As text, "02/07/2026" sorted before "10/06/2026". As dates it must not.
    const orders = [
      { id: "A", date: "2026-06-10T02:00:00Z", orderCategory: "oc", status: "Issued", payment: "bank", total: 1, contactInfo: {}, items: [] },
      { id: "B", date: "2026-07-02T02:00:00Z", orderCategory: "oc", status: "Issued", payment: "bank", total: 1, contactInfo: {} , items: [] },
    ];
    const { sheet, index } = await build(orders, []);
    const a = sheet.getCell(FIRST_DATA_ROW, index["Date"]).value;
    const b = sheet.getCell(FIRST_DATA_ROW + 1, index["Date"]).value;
    expect(a.getTime()).toBeLessThan(b.getTime());
  });

  it("leaves the cell blank for an unparseable stored date", async () => {
    const orders = [{
      id: "TOCS-BAD", date: "not a date", orderCategory: "oc", status: "Issued",
      payment: "bank", total: 1, contactInfo: {}, items: [],
    }];
    const { sheet, index } = await build(orders, []);
    expect(sheet.getCell(FIRST_DATA_ROW, index["Date"]).value).toBe("");
  });

  it("writes exact cent values, not accumulated float error", async () => {
    // $17.90 × 3 is 53.699999999999996 in binary floating point. The column's
    // number format hides it, but the raw cell value is what a SUM() in Excel
    // adds up, so it has to be exact.
    const plans = [{ id: "SP9", name: "Galada", products: [
      { id: "K9", name: "Fob", category: "keys", price: 10, managerAdminCharge: 17.9 },
    ]}];
    const orders = [{
      id: "TOCS-FLOAT", date: "2026-07-05T00:00:00Z", orderCategory: "keys",
      status: "Paid", payment: "invoice", total: 30, contactInfo: { name: "T" },
      items: [{ planId: "SP9", planName: "Galada", productId: "K9", productName: "Fob", lotNumber: "1", qty: 3 }],
    }];
    const { sheet, index } = await build(orders, plans);

    const value = sheet.getCell(FIRST_DATA_ROW, index["Manager Admin Charge (AUD)"]).value;
    expect(value).toBe(53.7);
    expect(String(value)).not.toMatch(/9999/);
    // Footer too — it sums the per-order figures.
    expect(sheet.getCell(FIRST_DATA_ROW + 1, index["Manager Admin Charge (AUD)"]).value).toBe(53.7);
  });

  it("totals the admin charge across all orders in the footer", () => {
    const footer = FIRST_DATA_ROW + ORDERS.length;
    expect(ws.getCell(footer, col["Manager Admin Charge (AUD)"]).value).toBe(120);
    expect(ws.getCell(footer, col["Total (AUD)"]).value).toBeCloseTo(368.13, 2);
  });

  it("still renders without a plan catalog, using item snapshots only", async () => {
    const { sheet, index } = await build(ORDERS, []);
    expect(sheet.getCell(rowOf("TOCS-NEW"),    index["Manager Admin Charge (AUD)"]).value).toBe(20);
    expect(sheet.getCell(rowOf("TOCS-LEGACY"), index["Manager Admin Charge (AUD)"]).value).toBe("");
  });
});
