import ExcelJS from 'exceljs';

const FOREST   = 'FF1C3326';
const SAGE     = 'FF4A7255';
const SAGE_LT  = 'FFE4EDE7';
const CREAM    = 'FFF7F3EC';
const BORDER   = 'FFD8D2C8';
const WHITE    = 'FFFFFFFF';
const INK      = 'FF1A1F1C';

const STATUS_FONT = {
  'Issued':               'FF1E4A32',
  'Cancelled':            'FF7A2020',
  'On Hold':              'FF8B5E00',
  'Pending Payment':      INK,
  'Processing':           INK,
  'Awaiting Documents':   INK,
  'Invoice to be issued': INK,
};

const COLS = [
  { header: 'Order ID',               key: 'orderId',        width: 18 },
  { header: 'Date',                   key: 'date',           width: 13 },
  { header: 'Order Type',             key: 'orderType',      width: 17 },
  { header: 'Name',                   key: 'name',           width: 22 },
  { header: 'Email',                  key: 'email',          width: 28 },
  { header: 'Phone',                  key: 'phone',          width: 15 },
  { header: 'Building Name',          key: 'building',       width: 26 },
  { header: 'Lot Number',             key: 'lot',            width: 13 },
  { header: 'Applicant Type',         key: 'applicantType',  width: 16 },
  { header: 'Owner Name',             key: 'ownerName',      width: 20 },
  { header: 'Company',                key: 'company',        width: 20 },
  { header: 'Delivery Address',       key: 'address',        width: 32 },
  { header: 'Shipping Method',        key: 'shippingMethod', width: 18 },
  { header: 'Shipping Cost (AUD)',    key: 'shippingCost',   width: 16 },
  { header: 'Items',                  key: 'items',          width: 8  },
  { header: 'Total (AUD)',            key: 'total',          width: 14 },
  { header: 'Payment',                key: 'payment',        width: 14 },
  { header: 'Status',                 key: 'status',         width: 22 },
  { header: 'Manager Admin Charge (AUD)', key: 'adminCharge', width: 24 },
];

const N = COLS.length; // 19

function fill(cell, argb) {
  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } };
}

const qtyOf = it => Math.max(1, Math.floor(Number(it?.qty) || 1));

// Order dates are stored as ISO instants. The Date column used to write a
// pre-formatted string, which Excel treats as text: it can't be sorted
// chronologically, filtered by date range, or used in a formula.
//
// Two things matter for writing a real date. First, the calendar day is
// resolved in Australian time rather than the server's — the rest of the
// server-side stack already formats order dates as Australia/Sydney (pdf.js,
// email.js), and the admin order list renders them in the viewer's local
// timezone, which is the same. The old string came out as the UTC day purely
// because Vercel runs UTC with no timeZone option, so an order placed late
// evening in Australia showed one day on its invoice and the day before in
// this export. Second, the value is built with Date.UTC so the serial Excel
// stores is exactly that calendar day, whatever timezone the exporting server
// happens to be in — ExcelJS converts using the UTC value.
const AU_TIME_ZONE = 'Australia/Sydney';
const auDateFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: AU_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
});

function auCalendarDate(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const p = auDateFormat.formatToParts(d).reduce((acc, part) => (acc[part.type] = part.value, acc), {});
  return new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)));
}

// Manager Admin Charge is snapshotted onto each order item at creation time,
// but orders placed before that snapshot existed on the Vercel backend carry
// no value at all (the public plan catalog strips the field, so the browser's
// cart always sent 0). Indexing the live catalog lets the export fall back to
// the building's configured charge for those orders instead of showing blank.
// Matching is by planId+productId, with a name match as a secondary key for
// items that predate stable ids.
function buildAdminChargeIndex(plans) {
  const byId = new Map();
  const byName = new Map();
  const norm = v => String(v ?? '').trim().toLowerCase();
  for (const plan of plans || []) {
    for (const prod of plan.products || []) {
      const charge = Number(prod.managerAdminCharge);
      if (!Number.isFinite(charge) || charge <= 0) continue;
      byId.set(`${plan.id}\u0000${prod.id}`, charge);
      byName.set(`${norm(plan.name)}\u0000${norm(prod.name)}`, charge);
    }
  }
  return { byId, byName, norm };
}

// Per-unit charge for one item: the order's own snapshot wins; the catalog is
// only consulted when the item has none.
function itemAdminCharge(item, idx) {
  const snap = Number(item?.managerAdminCharge);
  if (Number.isFinite(snap) && snap > 0) return snap;
  if (!idx) return 0;
  return idx.byId.get(`${item?.planId}\u0000${item?.productId}`)
      ?? idx.byName.get(`${idx.norm(item?.planName)}\u0000${idx.norm(item?.productName)}`)
      ?? 0;
}

// Rounded to cents. Charges like $17.90 accumulate binary floating-point error
// (17.9 × 3 = 53.699999999999996), and the raw value is what lands in the cell:
// the column's number format still shows $53.70, but anyone who sums the column
// in Excel gets the drift. Currency belongs in cents at the boundary.
const toCents = n => Math.round(n * 100) / 100;

function orderAdminCharge(order, idx) {
  return toCents((order.items || []).reduce((s, it) => s + itemAdminCharge(it, idx) * qtyOf(it), 0));
}

export async function generateOrderListExcel(orders, cfg = {}, plans = []) {
  const chargeIdx = buildAdminChargeIndex(plans);

  const wb = new ExcelJS.Workbook();
  wb.creator = 'TOCS OC Portal';
  wb.created = new Date();

  const ws = wb.addWorksheet('Orders', {
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
    views: [{ state: 'frozen', xSplit: 0, ySplit: 4 }],
  });

  ws.columns = COLS.map(c => ({ key: c.key, width: c.width }));

  // ── Header block: rows 1-3 ──────────────────────────────────────────────
  ws.getRow(1).height = 8;
  ws.getRow(2).height = 44;
  ws.getRow(3).height = 10;

  for (let r = 1; r <= 3; r++) {
    for (let c = 1; c <= N; c++) fill(ws.getCell(r, c), FOREST);
  }

  // Logo
  let logoEndCol = 0;
  if (cfg.logo && cfg.logo.startsWith('data:image/')) {
    try {
      const [meta, b64] = cfg.logo.split(',');
      const ext  = /png/i.test(meta) ? 'png' : 'jpeg';
      const imgId = wb.addImage({ buffer: Buffer.from(b64, 'base64'), extension: ext });
      ws.addImage(imgId, {
        tl: { col: 0.3, row: 0.25 },
        br: { col: 3.7, row: 2.75 },
        editAs: 'oneCell',
      });
      logoEndCol = 4;
    } catch { /* no logo */ }
  }

  // Title
  const titleStart = logoEndCol > 0 ? logoEndCol + 1 : 1;
  const titleEnd   = N - 3;
  ws.mergeCells(1, titleStart, 3, titleEnd);
  const titleCell      = ws.getCell(1, titleStart);
  titleCell.value      = 'TOCS ORDER EXPORT';
  titleCell.font       = { bold: true, size: 22, color: { argb: WHITE }, name: 'Calibri' };
  titleCell.alignment  = { vertical: 'middle', horizontal: logoEndCol > 0 ? 'left' : 'center' };

  // Date stamp (top-right, last 3 cols)
  ws.mergeCells(1, N - 2, 3, N);
  const dateCell       = ws.getCell(1, N - 2);
  const dateStr        = new Date().toLocaleDateString('en-AU', { day: '2-digit', month: 'short', year: 'numeric' });
  dateCell.value       = `Generated: ${dateStr}`;
  dateCell.font        = { size: 9, color: { argb: 'FFAACCAA' }, name: 'Calibri' };
  dateCell.alignment   = { vertical: 'bottom', horizontal: 'right' };

  // ── Column header row (row 4) ───────────────────────────────────────────
  ws.getRow(4).height = 24;
  COLS.forEach((col, i) => {
    const cell      = ws.getCell(4, i + 1);
    cell.value      = col.header;
    fill(cell, SAGE);
    cell.font       = { bold: true, size: 10, color: { argb: WHITE }, name: 'Calibri' };
    cell.alignment  = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.border     = {
      right:  { style: 'thin',   color: { argb: 'FF2D5540' } },
      bottom: { style: 'medium', color: { argb: FOREST } },
    };
  });

  // ── Data rows (row 5+) ──────────────────────────────────────────────────
  orders.forEach((o, idx) => {
    const rowNum  = 5 + idx;
    const rowBg   = idx % 2 === 0 ? WHITE : CREAM;
    const ci      = o.contactInfo || {};
    const effType = ci.applicantType || (ci.companyName ? 'agent' : 'owner');
    const sa      = ci.shippingAddress;
    const addr    = sa?.street ? [sa.street, sa.suburb, sa.state, sa.postcode].filter(Boolean).join(', ') : '';
    const adminChg = orderAdminCharge(o, chargeIdx);
    const orderType = { oc: 'OC Certificate', keys: 'Keys / Fobs' }[o.orderCategory] || '';

    ws.getRow(rowNum).height = 18;

    const values = [
      o.id,
      auCalendarDate(o.date),
      orderType,
      ci.name        ?? '',
      ci.email       ?? '',
      ci.phone       ?? '',
      o.items?.[0]?.planName  ?? '',
      o.items?.[0]?.lotNumber ?? '',
      effType === 'agent' ? 'Agent' : 'Owner',
      ci.ownerName   ?? '',
      ci.companyName ?? '',
      addr,
      o.selectedShipping?.name ?? '',
      o.selectedShipping?.cost > 0 ? o.selectedShipping.cost : null,
      // Total units ordered, matching the admin order list's "Items" column —
      // it counts quantity, not line items, so a single 3× fob line reads 3.
      (o.items || []).reduce((s, it) => s + qtyOf(it), 0),
      o.total ?? 0,
      o.payment ?? '',
      o.status  ?? '',
      adminChg  >  0 ? adminChg : null,
    ];

    values.forEach((val, i) => {
      const cell   = ws.getCell(rowNum, i + 1);
      const colKey = COLS[i].key;

      if ((colKey === 'total' || colKey === 'shippingCost' || colKey === 'adminCharge') && val !== null) {
        cell.value  = typeof val === 'number' ? val : parseFloat(val) || 0;
        cell.numFmt = '"$"#,##0.00';
      } else if (colKey === 'items') {
        cell.value  = val;
        cell.numFmt = '0';
      } else if (colKey === 'date') {
        // A real date, not a string — sortable chronologically, filterable by
        // range, and usable in formulas. An unparseable stored date leaves the
        // cell blank rather than writing "Invalid Date".
        if (val instanceof Date) {
          cell.value  = val;
          cell.numFmt = 'dd/mm/yyyy';
        } else {
          cell.value = '';
        }
      } else {
        cell.value = val ?? '';
      }

      fill(cell, rowBg);
      cell.font      = {
        size:  9.5,
        color: { argb: colKey === 'status' ? (STATUS_FONT[String(val)] || INK) : INK },
        name:  'Calibri',
        bold:  colKey === 'status',
      };
      cell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: false };
      cell.border    = {
        bottom: { style: 'thin', color: { argb: BORDER } },
        right:  { style: 'thin', color: { argb: 'FFE8E4DE' } },
      };
    });
  });

  // ── Totals footer row ───────────────────────────────────────────────────
  if (orders.length > 0) {
    const footRow = 5 + orders.length;
    ws.getRow(footRow).height = 20;

    for (let c = 1; c <= N; c++) fill(ws.getCell(footRow, c), SAGE_LT);

    const labelCell     = ws.getCell(footRow, 1);
    labelCell.value     = `${orders.length} order${orders.length !== 1 ? 's' : ''}`;
    labelCell.font      = { bold: true, size: 10, color: { argb: FOREST }, name: 'Calibri' };
    labelCell.alignment = { vertical: 'middle', horizontal: 'left' };

    const totalColIdx   = COLS.findIndex(c => c.key === 'total') + 1;
    const grandTotal    = toCents(orders.reduce((s, o) => s + (o.total || 0), 0));
    const totalCell     = ws.getCell(footRow, totalColIdx);
    totalCell.value     = grandTotal;
    totalCell.numFmt    = '"$"#,##0.00';
    totalCell.font      = { bold: true, size: 10, color: { argb: FOREST }, name: 'Calibri' };
    totalCell.alignment = { vertical: 'middle', horizontal: 'left' };

    const adminColIdx   = COLS.findIndex(c => c.key === 'adminCharge') + 1;
    const adminTotal    = toCents(orders.reduce((s, o) => s + orderAdminCharge(o, chargeIdx), 0));
    if (adminTotal > 0) {
      const adminCell     = ws.getCell(footRow, adminColIdx);
      adminCell.value     = adminTotal;
      adminCell.numFmt    = '"$"#,##0.00';
      adminCell.font      = { bold: true, size: 10, color: { argb: FOREST }, name: 'Calibri' };
      adminCell.alignment = { vertical: 'middle', horizontal: 'left' };
    }
  }

  return Buffer.from(await wb.xlsx.writeBuffer());
}
