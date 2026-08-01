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
