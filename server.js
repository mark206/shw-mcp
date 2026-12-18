import http from 'http';
import crypto from 'crypto';

// ── Credentials ───────────────────────────────────────────────────────────────
const TENANT     = process.env.C7_TENANT     || "spruce-hill-winery";
const APP_ID     = process.env.C7_APP_ID     || "shw-claude-integration";
const APP_SECRET = process.env.C7_APP_SECRET || "";

if (!APP_SECRET) {
  console.error("ERROR: C7_APP_SECRET environment variable is not set.");
  process.exit(1);
}
const BASE_URL   = "https://api.commerce7.com/v1";
const PORT       = process.env.PORT || 3000;

// ── Location IDs ──────────────────────────────────────────────────────────────
const LOC_SEATTLE      = "260678dc-fdf7-484c-8cca-7674efa31af0";
const LOC_GIG_HARBOR   = "6b0c61b0-c9cc-4c79-b318-089e6c5ad70d";
const LOC_TASTING_ROOM = "82d43a0c-5a34-4fc5-bc44-f27fa747c091";
const LOC_FAMILY_USE   = "733c34c7-647d-4897-af5d-2dfe6d39c081";
const LOC_LIBRARY      = "003467dc-2e9a-42a8-bb5c-40ad53207f43";
const LOCATION_NAMES   = {
  [LOC_SEATTLE]:      "Seattle",
  [LOC_GIG_HARBOR]:   "Gig Harbor",
  [LOC_TASTING_ROOM]: "Tasting Room Pours",
  [LOC_FAMILY_USE]:   "Family Use",
  [LOC_LIBRARY]:      "Library",
};
const BPC = 12; // bottles per case

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept",
  "Content-Type": "application/json",
};

// ── Commerce7 API ─────────────────────────────────────────────────────────────
const c7Auth = "Basic " + Buffer.from(`${APP_ID}:${APP_SECRET}`).toString("base64");

async function c7Get(path) {
  const r = await fetch(`${BASE_URL}${path}`, {
    headers: { "Authorization": c7Auth, "tenant": TENANT, "Content-Type": "application/json" }
  });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new Error(`C7 ${r.status}: ${e.message || r.statusText}`);
  }
  return r.json();
}

async function paginate(path, key, extraParams = "") {
  let page = 1, results = [], total = null;
  while (true) {
    const sep = path.includes("?") ? "&" : "?";
    const d = await c7Get(`${path}${sep}page=${page}&limit=50${extraParams}`);
    const batch = d[key] || [];
    if (total === null) total = d.total || batch.length;
    results = results.concat(batch);
    if (batch.length < 50 || results.length >= total) break;
    page++;
  }
  return results;
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function atLoc(v, lid) {
  return (v.inventory || []).find(i => i.inventoryLocationId === lid)?.availableForSaleCount || 0;
}
function allBottles(v) {
  return (v.inventory || []).reduce((s, i) => s + (i.availableForSaleCount || 0), 0);
}
function fmt(b) {
  if (b <= 0) return "0 bottles";
  const c = Math.floor(b / BPC), r = b % BPC;
  return r > 0 ? `${c} cases + ${r} btl (${b} total)` : `${c} cases (${b} btl)`;
}
function dollars(cents) { return `$${(cents / 100).toFixed(2)}`; }

// ── Pacific-time date handling ───────────────────────────────────────────────
// Commerce7 stores timestamps in UTC but its reports (Day Sales Summary, etc.)
// bucket orders by Pacific calendar day. All date filtering here does the same.
const TZ = "America/Los_Angeles";
const pacDayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
function pacificDay(iso) {          // "2026-11-01T02:48:06.000Z" -> "2026-10-31"
  if (!iso) return null;
  return pacDayFmt.format(new Date(iso));
}
function shiftDay(ymd, days) {      // "2026-10-31", +1 -> "2026-11-01"
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function inPacificRange(o, from_date, to_date) {
  const d = pacificDay(o.orderPaidDate);
  if (!d) return false;
  return (!from_date || d >= from_date) && (!to_date || d <= to_date);
}
// Ask the API for a window one day wider on each side (its date filter is UTC
// and date-only), then trim precisely by Pacific day client-side.
function apiDateWindow(from_date, to_date, field = "orderPaidDate") {
  if (!from_date && !to_date) return "";
  const lo = from_date ? shiftDay(from_date, -1) : "2000-01-01";
  const hi = to_date ? shiftDay(to_date, 2) : "2100-01-01";
  return `&${field}=btw:${lo}|${hi}`;
}

// ── Fulfillment (pickup / ship) date handling ────────────────────────────────
// When an order was actually picked up or shipped, which can be days or months
// after it was paid (club orders are paid at release and picked up later).
function fulfilledAt(o) {
  if (o.orderFulfilledDate) return o.orderFulfilledDate;
  const ds = (o.fulfillments || []).map(f => f.fulfillmentDate).filter(Boolean).sort();
  return ds.length ? ds[ds.length - 1] : null;
}
function dayInRange(d, from_date, to_date) {
  return !!d && (!from_date || d >= from_date) && (!to_date || d <= to_date);
}
// Whether the C7 order list honors an orderFulfilledDate filter. Probed once with
// a window no order can fall in: a filter that works returns nothing, a filter
// that is ignored returns orders. A failed probe is not cached, so it is retried.
let fulfilledFilterOk = null;
async function apiFiltersByFulfilledDate() {
  if (fulfilledFilterOk !== null) return fulfilledFilterOk;
  try {
    const d = await c7Get(`/order?paymentStatus=Paid&orderFulfilledDate=btw:1990-01-01|1990-01-02&limit=1`);
    fulfilledFilterOk = (d.orders || []).length === 0;
    return fulfilledFilterOk;
  } catch {
    return false;
  }
}
// Without that API filter, orders fulfilled in a window are found by scanning
// orders paid up to this many days before it (override with from_date).
const FULFILLED_LOOKBACK_DAYS = 45;
// ── Product -> department lookup (departments are how C7 groups products for accounting) ──
let deptCache = { at: 0, bySku: {}, byProductId: {} };
async function getDeptMaps() {
  if (Date.now() - deptCache.at < 10 * 60 * 1000) return deptCache;
  const products = await paginate("/product", "products");
  const bySku = {}, byProductId = {};
  for (const p of products) {
    const dept = p.department?.title || p.department?.code || "(none)";
    byProductId[p.id] = dept;
    for (const v of (p.variants || [])) if (v.sku) bySku[v.sku] = dept;
  }
  deptCache = { at: Date.now(), bySku, byProductId };
  return deptCache;
}
function isWineItem(item) {
  if (item.type) return item.type === "Wine";
  return /^20\d\d_/.test(item.sku || "");
}

// ── Customer tags, groups and custom fields ──────────────────────────────────
// Custom fields live in customer.metaData; tags and groups are arrays of {title}.
// The API can't filter on any of them, so filters read every customer (cached 10 min).
function customFields(c) {
  const out = {};
  for (const [k, v] of Object.entries(c.metaData || {})) {
    if (v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length)) continue;
    out[k] = v;
  }
  return out;
}
function fieldText(v) { return Array.isArray(v) ? v.join(", ") : typeof v === "object" ? JSON.stringify(v) : String(v); }
function normKey(k) { return String(k).toLowerCase().replace(/[^a-z0-9]/g, ""); }
let customersCache = { at: 0, customers: null };
async function getAllCustomers() {
  if (customersCache.customers && Date.now() - customersCache.at < 10 * 60 * 1000) return customersCache.customers;
  const customers = await paginate("/customer", "customers");
  customersCache = { at: Date.now(), customers };
  return customers;
}

// ── Customer notes ───────────────────────────────────────────────────────────
// Notes are their own records in C7 (GET /note), linked to a customer by customerId.
function noteWhen(n) { return n.noteDate || n.createdAt || null; }
// 'allergy "seattle pickup"' -> ["allergy", "seattle pickup"]; all terms must appear.
function parseSearch(s) {
  if (!s) return [];
  const terms = [];
  String(s).toLowerCase().replace(/"([^"]+)"|(\S+)/g, (_, phrase, word) => { terms.push((phrase || word).trim()); return ""; });
  return terms.filter(Boolean);
}
// The full note list is re-read at most every 5 minutes, so repeated searches are quick.
let notesCache = { at: 0, notes: null };
async function getAllNotes() {
  if (notesCache.notes && Date.now() - notesCache.at < 5 * 60 * 1000) return notesCache.notes;
  const notes = await paginate("/note", "notes");
  notesCache = { at: Date.now(), notes };
  return notes;
}
const customerCache = new Map();
async function getCustomerById(id) {
  if (customerCache.has(id)) return customerCache.get(id);
  let c = null;
  try { c = await c7Get(`/customer/${encodeURIComponent(id)}`); } catch { return null; } // don't cache a failed read
  customerCache.set(id, c);
  return c;
}

// An order's customer name. POS orders usually have no billTo/shipTo, so the
// name has to come from the order's embedded customer or the customer record.
function personName(p) { return `${p?.firstName || ""} ${p?.lastName || ""}`.trim(); }
function inlineOrderName(o) { return personName(o.customer) || personName(o.billTo) || personName(o.shipTo); }
const NAME_LOOKUP_ONE_BY_ONE = 25; // more missing names than this: read every customer once (cached 10 min)
async function fillOrderNames(orders) {
  const names = new Map(orders.map(o => [o, inlineOrderName(o)]));
  const missing = [...new Set(orders.filter(o => !names.get(o) && o.customerId).map(o => o.customerId))];
  if (missing.length) {
    const byId = {};
    if (missing.length > NAME_LOOKUP_ONE_BY_ONE) {
      for (const c of await getAllCustomers()) byId[c.id] = c;
    }
    const todo = missing.filter(id => !byId[id]);
    for (let i = 0; i < todo.length; i += 5) {
      const batch = todo.slice(i, i + 5);
      const found = await Promise.all(batch.map(getCustomerById));
      batch.forEach((id, k) => { byId[id] = found[k]; });
    }
    for (const o of orders) if (!names.get(o) && o.customerId) names.set(o, personName(byId[o.customerId]));
  }
  return names;
}

// ── Tool definitions ──────────────────────────────────────────────────────────
const TOOLS = [
  {
    name: "get_inventory",
    description: "Get current wine inventory. Filter by location (seattle, gig_harbor, or all). Shows cases and bottles.",
    inputSchema: { type: "object", properties: {
      location:       { type: "string", enum: ["all","seattle","gig_harbor"], default: "all" },
      min_bottles:    { type: "number", default: 1 },
      available_only: { type: "boolean", default: true },
    }},
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "get_product",
    description: "Look up a specific wine by name or SKU. Returns full inventory detail across all locations.",
    inputSchema: { type: "object", properties: { search: { type: "string" } }, required: ["search"] },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "check_restock",
    description: "Check which wines at a location are below a target case level.",
    inputSchema: { type: "object", properties: {
      location:     { type: "string", enum: ["seattle","gig_harbor"] },
      target_cases: { type: "number", default: 4 },
    }, required: ["location"] },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "compare_locations",
    description: "Compare inventory side by side between Seattle and Gig Harbor for all available wines.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "get_all_locations",
    description: "Get inventory across all five locations: Seattle, Gig Harbor, Tasting Room Pours, Family Use, and Library.",
    inputSchema: { type: "object", properties: {
      available_only:    { type: "boolean", default: true },
      min_total_bottles: { type: "number", default: 1 },
    }},
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "get_sales",
    description: "Get sales from Commerce7 paid orders by Pacific-time calendar day (matches C7 reports). Returns net/gross revenue, discounts, tax, tips, and bottles per wine. Use wine_only=false to tie to the Day Sales Summary.",
    inputSchema: { type: "object", properties: {
      from_date:  { type: "string", description: "Start date YYYY-MM-DD" },
      to_date:    { type: "string", description: "End date YYYY-MM-DD" },
      channel:    { type: "string", enum: ["all","Web","POS","Club"], default: "all" },
      wine_only:  { type: "boolean", default: true },
      include_raw_sample: { type: "boolean", default: false, description: "Debug: include the field names of one raw order so available fields can be inspected" },
    }, required: ["from_date","to_date"] },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "get_orders",
    description: "Get orders with full detail. Date filters use Pacific-time calendar days (matches C7 reports). Filter by paid date, fulfilled date (when the order was picked up or shipped), channel, customer name/ID, or fulfillment status (e.g. unfulfilled club pickups). Each order shows its fulfilled date and each item the inventory location it came from.",
    inputSchema: { type: "object", properties: {
      from_date:     { type: "string", description: "Paid-date start YYYY-MM-DD (optional)" },
      to_date:       { type: "string", description: "Paid-date end YYYY-MM-DD (optional)" },
      fulfilled_from: { type: "string", description: "Fulfilled-date start YYYY-MM-DD (optional). Use with fulfilled_to to find orders picked up or shipped in a window regardless of when they were paid, e.g. club pickups over a weekend." },
      fulfilled_to:   { type: "string", description: "Fulfilled-date end YYYY-MM-DD (optional)" },
      channel:       { type: "string", enum: ["all","Web","POS","Club"], default: "all" },
      customer_name: { type: "string", description: "Filter by customer name (partial match)" },
      customer_id:   { type: "string", description: "Filter by Commerce7 customer ID (exact)" },
      fulfillment_status: { type: "string", enum: ["all","Not Fulfilled","Partially Fulfilled","Fulfilled","No Fulfillment Required"], default: "all", description: "Filter by fulfillment status (e.g. Not Fulfilled = awaiting pickup/shipment)" },
      limit:         { type: "number", default: 20, description: "Max orders to return (default 20, max 200)" },
    }},
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "get_club_members",
    description: "Get wine club membership data. Returns members by club tier with signup date, status and cancel date, plus counts by club and pickup location. Use tag to see only memberships of customers with a tag (e.g. 'Founder's Club'), including their past cancelled memberships with status all.",
    inputSchema: { type: "object", properties: {
      status: { type: "string", enum: ["Active","Cancelled","Paused","all"], default: "Active" },
      tag:    { type: "string", description: "Only memberships of customers with a tag or group whose name contains this, case-insensitive" },
      limit:  { type: "number", default: 50, description: "Max members listed per club, most recent signups first (default 50, max 500)" },
    }},
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "get_customers",
    description: "Look up customers by name, email or customer ID, or find every customer with a given tag, group or custom field (e.g. tag 'Founders Club', custom field 'Import Source'). Returns contact info, club status, lifetime value, order history, tags, groups and custom fields. Use list_fields=true to see which tags, groups and custom fields exist.",
    inputSchema: { type: "object", properties: {
      search:       { type: "string", description: "Name or email to search for (optional when filtering by tag or custom field)" },
      customer_id:  { type: "string", description: "Look up one customer by Commerce7 customer ID (exact), e.g. the customer_id on an order" },
      tag:          { type: "string", description: "Only customers with a tag or group whose name contains this, case-insensitive (e.g. 'Founders')" },
      custom_field: { type: "string", description: "Only customers with this custom field filled in. Matches the field name loosely: 'Import Source', 'import-source' and 'importSource' are the same." },
      custom_value: { type: "string", description: "With custom_field: only customers whose value contains this, case-insensitive" },
      list_fields:  { type: "boolean", default: false, description: "Instead of customers, return every tag, group and custom field in use, with how many customers have each" },
      limit:        { type: "number", default: 10, description: "Max customers to return (default 10, max 200)" },
    }},
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "get_notes",
    description: "Search the notes staff have added to customers in Commerce7 (read-only). Find every note mentioning something (e.g. 'allergy', 'Seattle pickup'), read all notes for one customer, or list recent notes. Returns note text, note date (Pacific), and the customer's name, email and club status.",
    inputSchema: { type: "object", properties: {
      search:        { type: "string", description: "Text to find in note content, case-insensitive. Several words must all appear, in any order; put a phrase in double quotes to match it exactly." },
      customer_name: { type: "string", description: "Only notes for customers matching this name or email" },
      customer_id:   { type: "string", description: "Only notes for this Commerce7 customer ID (exact)" },
      from_date:     { type: "string", description: "Note-date start YYYY-MM-DD, Pacific (optional)" },
      to_date:       { type: "string", description: "Note-date end YYYY-MM-DD, Pacific (optional)" },
      limit:         { type: "number", default: 50, description: "Max notes to return, newest first (default 50, max 200)" },
    }},
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "get_reservations",
    description: "Get reservations with customer name, email, guest count and club status. Filter by Pacific-day date range (from_date/to_date, inclusive) and/or status.",
    inputSchema: { type: "object", properties: {
      from_date: { type: "string", description: "Start date YYYY-MM-DD (optional)" },
      to_date:   { type: "string", description: "End date YYYY-MM-DD (optional)" },
      status:    { type: "string", description: "Filter by status (optional)" },
      limit:     { type: "number", default: 20 },
    }},
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "get_coupons",
    description: "Get active coupons and promotions. Returns discount codes, values, usage counts, and expiry dates.",
    inputSchema: { type: "object", properties: {
      active_only: { type: "boolean", default: true },
    }},
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
];

// ── Tool execution ─────────────────────────────────────────────────────────────
async function executeTool(name, args = {}) {

  // ── get_inventory ──────────────────────────────────────────────────────────
  if (name === "get_inventory") {
    const { location = "all", min_bottles = 1, available_only = true } = args;
    const products = await paginate("/product", "products");
    const rows = [];
    for (const p of products) {
      if (p.department?.code !== "Wine") continue;
      if (available_only && p.adminStatus !== "Available") continue;
      for (const v of (p.variants || [])) {
        if (!v.hasInventory) continue;
        const b = location === "seattle" ? atLoc(v, LOC_SEATTLE)
                : location === "gig_harbor" ? atLoc(v, LOC_GIG_HARBOR)
                : allBottles(v);
        if (b < min_bottles) continue;
        const row = { name: p.title, subtitle: p.subTitle || "", sku: v.sku, wine_type: p.wine?.type || "", bottles: b, cases: Math.floor(b / BPC), remainder: b % BPC, formatted: fmt(b) };
        if (location === "all") {
          row.seattle_bottles      = atLoc(v, LOC_SEATTLE);
          row.gig_harbor_bottles   = atLoc(v, LOC_GIG_HARBOR);
          row.tasting_room_bottles = atLoc(v, LOC_TASTING_ROOM);
          row.family_use_bottles   = atLoc(v, LOC_FAMILY_USE);
        }
        rows.push(row);
      }
    }
    rows.sort((a, b) => b.bottles - a.bottles);
    const tot = rows.reduce((s, r) => s + r.bottles, 0);
    return { location, summary: { total_skus: rows.length, total_bottles: tot, total_cases: Math.floor(tot / BPC) }, wines: rows };
  }

  // ── get_product ────────────────────────────────────────────────────────────
  if (name === "get_product") {
    const products = await paginate("/product", "products");
    const q = (args.search || "").toLowerCase();
    const matches = products.filter(p => p.title?.toLowerCase().includes(q) || p.variants?.some(v => v.sku?.toLowerCase().includes(q)));
    if (!matches.length) return { message: `No wines found matching "${args.search}".` };
    return matches.map(p => ({
      id: p.id, title: p.title, subtitle: p.subTitle, wine_type: p.wine?.type, type: p.type,
      department: p.department ? (p.department.title || p.department.code || null) : null,
      department_code: p.department?.code || null,
      admin_status: p.adminStatus, web_status: p.webStatus, price: dollars(p.variants?.[0]?.price || 0),
      variants: p.variants.map(v => ({
        sku: v.sku, price: dollars(v.price), has_inventory: v.hasInventory,
        inventory_by_location: Object.fromEntries((v.inventory || []).map(i => [
          LOCATION_NAMES[i.inventoryLocationId] || i.inventoryLocationId,
          { available: i.availableForSaleCount, reserved: i.reserveCount, allocated: i.allocatedCount, formatted: fmt(i.availableForSaleCount || 0) }
        ])),
        total_bottles: allBottles(v), total_formatted: fmt(allBottles(v)),
      })),
    }));
  }

  // ── check_restock ──────────────────────────────────────────────────────────
  if (name === "check_restock") {
    const { location, target_cases = 4 } = args;
    const lid = location === "seattle" ? LOC_SEATTLE : LOC_GIG_HARBOR;
    const tb  = target_cases * BPC;
    const products = await paginate("/product", "products");
    const flagged = [], ok = [];
    for (const p of products) {
      if (p.department?.code !== "Wine" || p.adminStatus !== "Available") continue;
      for (const v of (p.variants || [])) {
        if (!v.hasInventory) continue;
        const b = atLoc(v, lid); if (b <= 0) continue;
        const needed = Math.max(0, tb - b);
        const e = { name: p.title, sku: v.sku, bottles: b, formatted: fmt(b), needed_bottles: needed, needed_cases: Math.ceil(needed / BPC), at_target: needed === 0 };
        needed > 0 ? flagged.push(e) : ok.push(e);
      }
    }
    flagged.sort((a, b) => b.needed_bottles - a.needed_bottles);
    return { location: LOCATION_NAMES[lid], target_cases, summary: { below_target: flagged.length, at_or_above: ok.length, total_bottles_needed: flagged.reduce((s, r) => s + r.needed_bottles, 0) }, needs_restock: flagged, at_target: ok };
  }

  // ── compare_locations ──────────────────────────────────────────────────────
  if (name === "compare_locations") {
    const products = await paginate("/product", "products");
    const rows = [];
    for (const p of products) {
      if (p.department?.code !== "Wine" || p.adminStatus !== "Available") continue;
      for (const v of (p.variants || [])) {
        if (!v.hasInventory) continue;
        const s = atLoc(v, LOC_SEATTLE), h = atLoc(v, LOC_GIG_HARBOR);
        if (s + h === 0) continue;
        rows.push({ name: p.title, sku: v.sku, wine_type: p.wine?.type || "", seattle_bottles: s, seattle_formatted: fmt(s), gig_harbor_bottles: h, gig_harbor_formatted: fmt(h), total_bottles: s + h, total_formatted: fmt(s + h) });
      }
    }
    rows.sort((a, b) => b.total_bottles - a.total_bottles);
    return { summary: { total_skus: rows.length, seattle_total: rows.reduce((s, r) => s + r.seattle_bottles, 0), gig_harbor_total: rows.reduce((s, r) => s + r.gig_harbor_bottles, 0) }, wines: rows };
  }

  // ── get_all_locations ──────────────────────────────────────────────────────
  if (name === "get_all_locations") {
    const { available_only = true, min_total_bottles = 1 } = args;
    const products = await paginate("/product", "products");
    const rows = [];
    for (const p of products) {
      if (p.department?.code !== "Wine") continue;
      if (available_only && p.adminStatus !== "Available") continue;
      for (const v of (p.variants || [])) {
        if (!v.hasInventory) continue;
        const s = atLoc(v, LOC_SEATTLE), h = atLoc(v, LOC_GIG_HARBOR), t = atLoc(v, LOC_TASTING_ROOM), f = atLoc(v, LOC_FAMILY_USE), l = atLoc(v, LOC_LIBRARY);
        const total = s + h + t + f + l;
        if (total < min_total_bottles) continue;
        rows.push({ name: p.title, sku: v.sku, wine_type: p.wine?.type || "", seattle: s, gig_harbor: h, tasting_room_pours: t, family_use: f, library: l, total_bottles: total, total_formatted: fmt(total) });
      }
    }
    rows.sort((a, b) => b.total_bottles - a.total_bottles);
    const totals = { seattle: 0, gig_harbor: 0, tasting_room_pours: 0, family_use: 0, library: 0, grand_total: 0 };
    rows.forEach(r => { totals.seattle += r.seattle; totals.gig_harbor += r.gig_harbor; totals.tasting_room_pours += r.tasting_room_pours; totals.family_use += r.family_use; totals.library += r.library; totals.grand_total += r.total_bottles; });
    return { summary: { total_skus: rows.length, ...totals }, wines: rows };
  }

  // ── get_sales ──────────────────────────────────────────────────────────────
  if (name === "get_sales") {
    const { from_date, to_date, channel = "all", wine_only = true, include_raw_sample = false } = args;
    const dept = await getDeptMaps().catch(() => ({ bySku: {}, byProductId: {} }));
    const byDept = {}, byType = {}, tenders = {}, discByName = {}; let discOrderTotal = 0;
    let basePath = `/order?paymentStatus=Paid${apiDateWindow(from_date, to_date)}`;
    if (channel !== "all") basePath += `&channel=${channel}`;
    const allOrders = await paginate(basePath, "orders");
    const orders = allOrders.filter(o => inPacificRange(o, from_date, to_date));

    const byProduct = {};
    let lineRevenue = 0, grossRevenue = 0, bottles = 0, units = 0, orderIds = new Set();
    let subTotal = 0, taxTotal = 0, tipTotal = 0, shipTotal = 0, total = 0, totalAfterTip = 0;
    for (const o of orders) {
      let hasWine = false;
      for (const item of (o.items || [])) {
        const isWine = isWineItem(item);
        if (wine_only && !isWine) continue;
        const qty = item.quantity || 0;
        const line = (item.price || 0) * qty;
        const gross = (item.originalPrice ?? item.price ?? 0) * qty;
        if (!byProduct[item.sku]) byProduct[item.sku] = { title: item.productTitle, sku: item.sku, is_wine: isWine, units: 0, revenue: 0, gross: 0, order_ids: new Set() };
        const r = byProduct[item.sku];
        r.units += qty; r.revenue += line; r.gross += gross; r.order_ids.add(o.id);
        lineRevenue += line; grossRevenue += gross; units += qty;
        const dn = dept.bySku[item.sku] || dept.byProductId[item.productId] || "(unknown)";
        const d = byDept[dn] || (byDept[dn] = { net: 0, gross: 0, units: 0 });
        d.net += line; d.gross += gross; d.units += qty;
        const tn = item.type || "(none)";
        const t = byType[tn] || (byType[tn] = { net: 0, gross: 0, units: 0 });
        t.net += line; t.gross += gross; t.units += qty;
        if (isWine) { bottles += qty; hasWine = true; }
      }
      if (hasWine || !wine_only) {
        for (const pay of (o.tenders || [])) {
          const base = pay.tenderType || "(unknown)";
          const k = (base === "External" && pay.otherPaymentMethod) ? `External: ${pay.otherPaymentMethod}` : base;
          const key = `${k} | ${pay.chargeType || "?"} | ${pay.chargeStatus || "?"}`;
          const t = tenders[key] || (tenders[key] = { amount: 0, tip: 0, count: 0 });
          t.amount += pay.amountTendered || 0; t.tip += pay.tip || 0; t.count++;
        }
        for (const c of [...(o.coupons || []), ...(o.promotions || [])]) {
          const n = (c.title || c.code || "(unnamed)") + (o.promotions?.includes(c) ? " [promotion]" : " [coupon]");
          const d = discByName[n] || (discByName[n] = { value: 0, orders: 0 });
          d.value += c.totalValue ?? c.productValue ?? 0; d.orders++;
        }
        discOrderTotal += o.discountTotal || 0;
        orderIds.add(o.id);
        subTotal += o.subTotal || 0; taxTotal += o.taxTotal || 0; tipTotal += o.tipTotal || 0;
        shipTotal += o.shipTotal || 0; total += o.total || 0; totalAfterTip += o.totalAfterTip || 0;
      }
    }
    const wines = Object.values(byProduct)
      .map(r => ({ title: r.title, sku: r.sku, is_wine: r.is_wine, bottles: r.is_wine ? r.units : 0, units: r.units, cases: r.is_wine ? Math.floor(r.units / BPC) : 0,
                   revenue: dollars(r.revenue), gross: dollars(r.gross), discount: dollars(r.gross - r.revenue),
                   avg_price: r.units > 0 ? dollars(r.revenue / r.units) : "$0", orders: r.order_ids.size }))
      .sort((a, b) => b.units - a.units);
    return {
      period: `${from_date} to ${to_date} (Pacific calendar days)`,
      channel: channel === "all" ? "All channels" : channel,
      summary: {
        total_orders: orderIds.size,
        total_bottles: bottles,                       // wine bottles only
        total_cases: Math.floor(bottles / BPC),
        total_units: units,                           // all line items incl. tastings, pours, merch
        net_revenue: dollars(lineRevenue),            // sum of line prices after discounts
        gross_revenue: dollars(grossRevenue),         // at original price
        discounts: dollars(grossRevenue - lineRevenue),
        total_revenue: dollars(lineRevenue),          // kept for backward compatibility (= net_revenue)
        // Order-level totals (whole orders counted; ties to C7 Day Sales Summary when wine_only=false)
        order_subtotal: dollars(subTotal),
        shipping: dollars(shipTotal),
        tax: dollars(taxTotal),
        order_total: dollars(total),
        tips: dollars(tipTotal),
        total_after_tip: dollars(totalAfterTip),
      },
      by_department: Object.fromEntries(Object.entries(byDept).map(([k, v]) => [k, { net: dollars(v.net), gross: dollars(v.gross), discount: dollars(v.gross - v.net), units: v.units }])),
      by_item_type: Object.fromEntries(Object.entries(byType).map(([k, v]) => [k, { net: dollars(v.net), gross: dollars(v.gross), discount: dollars(v.gross - v.net), units: v.units }])),
      discounts_by_name: Object.fromEntries(Object.entries(discByName).sort((a, b) => b[1].value - a[1].value).map(([k, v]) => [k, { total: dollars(v.value), orders: v.orders }])),
      discounts_order_level_total: dollars(discOrderTotal),   // sum of order.discountTotal; compare with summary.discounts
      tender_totals: Object.fromEntries(Object.entries(tenders).sort().map(([k, v]) => [k, { amount_excl_tip: dollars(v.amount), tips: dollars(v.tip), amount_incl_tip: dollars(v.amount + v.tip), payments: v.count }])),
      ...(include_raw_sample && orders[0] ? {
        raw_order_fields: Object.keys(orders[0]),
        raw_item_fields: Object.keys((orders[0].items || [])[0] || {}),
        raw_tender_sample: (orders[0].tenders || []).map(({ creditCard, ...rest }) => ({ ...rest, creditCard: creditCard ? { gateway: creditCard.gateway, cardBrand: creditCard.cardBrand } : null })),
        raw_order_with_coupon: (({ coupons, promotions, discountTotal, subTotal, items }) => ({ coupons, promotions, discountTotal, subTotal, first_item: items?.[0] && { sku: items[0].sku, price: items[0].price, originalPrice: items[0].originalPrice } }))(orders.find(o => (o.coupons || []).length) || {}),
        raw_order_with_promotion: (({ coupons, promotions, discountTotal }) => ({ coupons, promotions, discountTotal }))(orders.find(o => (o.promotions || []).length) || {}),
        raw_non_sale_tenders: orders.flatMap(o => (o.tenders || []).filter(t => t.chargeType !== "Sale" || t.chargeStatus !== "Success").map(({ creditCard, ...r }) => r)).slice(0, 3),
      } : {}),
      note: wine_only ? "wine_only=true: non-wine items excluded from revenue/units; order-level totals cover whole orders that contain wine" : "Order-level totals tie to the Commerce7 Day Sales Summary report",
      by_wine: wines
    };
  }

  // ── get_orders ─────────────────────────────────────────────────────────────
  if (name === "get_orders") {
    const { from_date, to_date, fulfilled_from, fulfilled_to, channel = "all", customer_name, customer_id, fulfillment_status = "all", limit = 20 } = args;
    const byFulfilled = !!(fulfilled_from || fulfilled_to);
    let path = `/order?paymentStatus=Paid`;
    let note;
    if (byFulfilled && await apiFiltersByFulfilledDate()) {
      path += apiDateWindow(fulfilled_from, fulfilled_to, "orderFulfilledDate") + apiDateWindow(from_date, to_date);
    } else if (byFulfilled) {
      const paidFrom = from_date || shiftDay(fulfilled_from || fulfilled_to, -FULFILLED_LOOKBACK_DAYS);
      path += apiDateWindow(paidFrom, to_date);
      if (!from_date) note = `Only orders paid on or after ${paidFrom} were searched. Pass from_date to look further back (e.g. club orders paid months before pickup).`;
    } else {
      path += apiDateWindow(from_date, to_date);
    }
    if (channel !== "all") path += `&channel=${channel}`;
    if (customer_id) path += `&customerId=${encodeURIComponent(customer_id)}`;
    if (fulfillment_status !== "all") path += `&fulfillmentStatus=${encodeURIComponent(fulfillment_status)}`;
    const cap = Math.min(limit, 200);
    let orders;
    if (from_date || to_date || byFulfilled || customer_id || fulfillment_status !== "all") {
      // Fetch the whole (widened) window, then trim by Pacific day
      orders = (await paginate(path, "orders")).filter(o => inPacificRange(o, from_date, to_date));
      if (byFulfilled) orders = orders.filter(o => dayInRange(pacificDay(fulfilledAt(o)), fulfilled_from, fulfilled_to));
    } else {
      const d = await c7Get(`${path}&limit=${cap}`);
      orders = d.orders || [];
    }
    if (customer_name) {
      // POS orders often carry no name of their own, so also match customers C7 finds by that name.
      const q = customer_name.toLowerCase();
      const ids = new Set(((await c7Get(`/customer?q=${encodeURIComponent(customer_name)}&limit=50`).catch(() => ({}))).customers || []).map(c => c.id));
      orders = orders.filter(o => {
        if (o.customerId && ids.has(o.customerId)) return true;
        return [o.customer, o.billTo, o.shipTo].some(p => {
          const fn = (p?.firstName || "").toLowerCase(), ln = (p?.lastName || "").toLowerCase();
          return (fn && fn.includes(q)) || (ln && ln.includes(q)) || (fn && ln && `${fn} ${ln}`.includes(q));
        });
      });
    }
    const sortKey = byFulfilled ? (o => fulfilledAt(o) || "") : (o => o.orderPaidDate || "");
    orders.sort((a, b) => sortKey(b).localeCompare(sortKey(a)));
    const matched = orders.length;
    orders = orders.slice(0, cap);
    const names = await fillOrderNames(orders);
    return {
      total_matching: matched,
      returned: orders.length,
      truncated: matched > orders.length,
      note,
      orders: orders.map(o => ({
        order_number:  o.orderNumber,
        date:          o.orderPaidDate,
        date_pacific:  pacificDay(o.orderPaidDate),
        channel:       o.channel,
        pos_profile:   o.posProfile?.title || o.posProfile?.name || undefined,
        customer:      names.get(o) || "",
        ship_to:       (personName(o.shipTo) && personName(o.shipTo) !== names.get(o)) ? personName(o.shipTo) : undefined,
        subtotal:      dollars(o.subTotal),
        tax:           dollars(o.taxTotal || 0),
        total:         dollars(o.total),
        tip:           dollars(o.tipTotal || 0),
        total_after_tip: dollars(o.totalAfterTip ?? o.total),
        item_count:    o.items?.length || 0,
        items:         (o.items || []).map(i => ({ title: i.productTitle, sku: i.sku, type: i.type, department_code: i.departmentCode || null, product_id: i.productId, qty: i.quantity, qty_fulfilled: i.quantityFulfilled, location: LOCATION_NAMES[i.inventoryLocationId] || i.inventoryLocationId || undefined, price: dollars(i.price), original_price: dollars(i.originalPrice ?? i.price) })),
        fulfillment:   o.fulfillmentStatus,
        fulfilled_date: fulfilledAt(o) || undefined,
        fulfilled_date_pacific: pacificDay(fulfilledAt(o)) || undefined,
        delivery_method: o.orderDeliveryMethod,
        customer_id:   o.customerId,
        customer_type: o.customerType,
        club_package:  o.clubPackageId ? (o.clubPackage?.title || o.clubPackageId) : undefined,
      }))
    };
  }

  // ── get_club_members ───────────────────────────────────────────────────────
  if (name === "get_club_members") {
    const { status = "Active", tag, limit = 50 } = args;
    let memberships = await paginate(status === "all" ? "/club-membership" : `/club-membership?status=${status}`, "clubMemberships");
    if (tag) {
      const tq = tag.toLowerCase();
      const ids = new Set((await getAllCustomers())
        .filter(c => [...(c.tags || []), ...(c.groups || [])].some(t => (t?.title || "").toLowerCase().includes(tq)))
        .map(c => c.id));
      memberships = memberships.filter(m => ids.has(m.customerId || m.customer?.id));
    }
    // C7 nests the club under m.club and the person under m.customer (there is no m.clubTitle / m.firstName)
    const perClub = Math.max(1, Math.min(limit, 500));
    const byClub = {};
    const byLocation = {};      // pickup location (or "Ship") → { count, by_club }
    for (const m of memberships) {
      const title = m.club?.title || m.clubTitle || "Unknown";
      if (!byClub[title]) byClub[title] = { club: title, count: 0, by_delivery: {}, members: [] };
      byClub[title].count++;
      const method = m.orderDeliveryMethod || m.deliveryMethod || "Unknown";
      const loc = method === "Pickup"
        ? (LOCATION_NAMES[m.pickupInventoryLocationId] || m.pickupInventoryLocation?.title || m.pickupInventoryLocationId || "Pickup (unassigned)")
        : method;
      byClub[title].by_delivery[loc] = (byClub[title].by_delivery[loc] || 0) + 1;
      if (!byLocation[loc]) byLocation[loc] = { location: loc, count: 0, by_club: {} };
      byLocation[loc].count++;
      byLocation[loc].by_club[title] = (byLocation[loc].by_club[title] || 0) + 1;
      byClub[title].members.push({
        name:        `${m.customer?.firstName || ""} ${m.customer?.lastName || ""}`.trim() || m.customerId || "",
        email:       m.customer?.emails?.[0]?.email || m.customer?.email || "",
        customer_id: m.customerId || m.customer?.id || undefined,
        signup_date: pacificDay(m.signupDate || m.createdAt) || null,
        status:      m.status,
        delivery:    loc,
        city:        m.customer?.city || null,
        ...(m.cancelDate ? { cancel_date: pacificDay(m.cancelDate) } : {}),
      });
    }
    for (const c of Object.values(byClub)) {
      c.members.sort((a, b) => (b.signup_date || "").localeCompare(a.signup_date || ""));   // most recent signups first
      c.members_shown = Math.min(perClub, c.members.length);
      c.members = c.members.slice(0, perClub);
    }
    return {
      status_filter: status,
      tag_filter: tag || undefined,
      total_memberships: memberships.length,
      by_location: Object.values(byLocation).sort((a, b) => b.count - a.count),
      note: `members lists show up to ${perClub} most recent signups per club; raise limit (max 500) for more`,
      by_club: Object.values(byClub).sort((a, b) => b.count - a.count),
    };
  }

  // ── get_customers ──────────────────────────────────────────────────────────
  if (name === "get_customers") {
    const { search, customer_id, tag, custom_field, custom_value, list_fields = false, limit = 10 } = args;
    const cap = Math.max(1, Math.min(limit, 200));

    // Which tags, groups and custom fields exist, across every customer.
    if (list_fields) {
      const all = await getAllCustomers();
      const tags = {}, groups = {}, fields = {};
      for (const c of all) {
        for (const t of c.tags || [])   if (t?.title) tags[t.title]   = (tags[t.title]   || 0) + 1;
        for (const g of c.groups || []) if (g?.title) groups[g.title] = (groups[g.title] || 0) + 1;
        for (const [k, v] of Object.entries(customFields(c))) {
          const f = fields[k] || (fields[k] = { customers: 0, example_values: [] });
          f.customers++;
          const sv = fieldText(v);
          if (f.example_values.length < 5 && !f.example_values.includes(sv)) f.example_values.push(sv);
        }
      }
      const byCount = o => Object.fromEntries(Object.entries(o).sort((a, b) => b[1] - a[1]));
      return { customers_scanned: all.length, tags: byCount(tags), groups: byCount(groups), custom_fields: fields };
    }

    if (!search && !customer_id && !tag && !custom_field) throw new Error("Give search, customer_id, tag or custom_field (or list_fields=true).");
    const filtering = !!(tag || custom_field);
    let customers, total;
    if (customer_id) {
      const c = await getCustomerById(customer_id);
      customers = c ? [c] : []; total = customers.length;
    } else if (search && !filtering) {
      const d = await c7Get(`/customer?q=${encodeURIComponent(search)}&limit=${Math.min(cap, 50)}`);
      customers = d.customers || []; total = d.total;
    } else {
      // Tags and custom fields can't be filtered by the API, so filter every customer here.
      customers = search
        ? await paginate(`/customer?q=${encodeURIComponent(search)}`, "customers")
        : await getAllCustomers();
      const tq = (tag || "").toLowerCase();
      const fk = normKey(custom_field || "");
      const fv = (custom_value || "").toLowerCase();
      customers = customers.filter(c => {
        if (tag && ![...(c.tags || []), ...(c.groups || [])].some(t => (t?.title || "").toLowerCase().includes(tq))) return false;
        if (custom_field) {
          const hit = Object.entries(customFields(c)).find(([k]) => normKey(k) === fk || normKey(k).includes(fk));
          if (!hit) return false;
          if (custom_value && !fieldText(hit[1]).toLowerCase().includes(fv)) return false;
        }
        return true;
      });
      total = customers.length;
    }
    const shown = customers.slice(0, cap);
    return {
      total_found: total,
      returned: shown.length,
      truncated: (total || 0) > shown.length,
      customers: shown.map(c => ({
        id:             c.id,
        name:           `${c.firstName || ""} ${c.lastName || ""}`.trim(),
        email:          c.emails?.[0]?.email || "",
        city:           c.city,
        state:          c.stateCode,
        club_status:    c.orderInformation?.currentClubTitle || "Not a member",
        lifetime_value: dollars(c.orderInformation?.lifetimeValue || 0),
        order_count:    c.orderInformation?.orderCount || 0,
        last_order:     c.orderInformation?.lastOrderDate || null,
        is_club_member: c.orderInformation?.isActiveClubMember || false,
        acquisition_channel: c.orderInformation?.acquisitionChannel || undefined,
        tags:           (c.tags || []).map(t => t?.title).filter(Boolean),
        groups:         (c.groups || []).map(g => g?.title).filter(Boolean),
        custom_fields:  customFields(c),
      }))
    };
  }

  // ── get_notes ──────────────────────────────────────────────────────────────
  if (name === "get_notes") {
    const { search, customer_name, customer_id, from_date, to_date, limit = 50 } = args;
    const cap = Math.max(1, Math.min(limit, 200));

    // Which customers to look at: one ID, everyone matching a name, or all.
    let customerIds = null;
    if (customer_id) customerIds = [customer_id];
    else if (customer_name) {
      const d = await c7Get(`/customer?q=${encodeURIComponent(customer_name)}&limit=50`);
      customerIds = (d.customers || []).map(c => c.id);
      if (!customerIds.length) return { total_matching: 0, returned: 0, truncated: false, note: `No customer matches "${customer_name}".`, notes: [] };
    }
    let notes = [];
    if (customerIds) {
      for (const id of customerIds) notes = notes.concat(await paginate(`/note?customerId=${encodeURIComponent(id)}`, "notes"));
    } else {
      notes = await getAllNotes();
    }

    // Text match is done here, not by the API, so it is predictable: every term must appear.
    const terms = parseSearch(search);
    notes = notes.filter(n => {
      const text = (n.content || "").toLowerCase();
      if (!terms.every(t => text.includes(t))) return false;
      if (!from_date && !to_date) return true;
      return dayInRange(pacificDay(noteWhen(n)), from_date, to_date);
    });
    notes.sort((a, b) => (noteWhen(b) || "").localeCompare(noteWhen(a) || ""));
    const matched = notes.length;
    notes = notes.slice(0, cap);

    // Name each note's customer (embedded on the note if C7 sends it, else looked up once per customer).
    const people = {};
    for (const id of [...new Set(notes.map(n => n.customerId).filter(Boolean))]) {
      const embedded = notes.find(n => n.customerId === id && n.customer)?.customer;
      people[id] = embedded || await getCustomerById(id);
    }
    return {
      total_matching: matched,
      returned: notes.length,
      truncated: matched > notes.length,
      notes: notes.map(n => {
        const c = people[n.customerId] || {};
        return {
          note_date_pacific: pacificDay(noteWhen(n)),
          content:        n.content || "",
          type:           n.type,
          customer:       `${c.firstName || ""} ${c.lastName || ""}`.trim() || undefined,
          customer_email: c.emails?.[0]?.email || undefined,
          club_status:    c.orderInformation?.currentClubTitle || undefined,
          customer_id:    n.customerId,
          order_id:       n.orderId || undefined,
          note_id:        n.id,
        };
      }),
    };
  }

  // ── get_reservations ───────────────────────────────────────────────────────
  if (name === "get_reservations") {
    const { from_date, to_date, status, limit = 20 } = args;
    // C7 rejects two separate reservationDate params; use a single btw: range,
    // padded a day each side (API filter is UTC date-only), then trim by Pacific day.
    let extra = "";
    if (from_date || to_date) {
      const lo = from_date ? shiftDay(from_date, -1) : "2000-01-01";
      const hi = to_date ? shiftDay(to_date, 2) : "2100-01-01";
      extra += `&reservationDate=btw:${lo}|${hi}`;
    }
    if (status) extra += `&status=${encodeURIComponent(status)}`;
    let reservations;
    if (from_date || to_date) {
      reservations = await paginate("/reservation", "reservations", extra);
      reservations = reservations.filter(r => {
        const day = pacificDay(r.reservationDate);
        return day && (!from_date || day >= from_date) && (!to_date || day <= to_date);
      });
    } else {
      const d = await c7Get(`/reservation?limit=${Math.min(limit, 50)}${extra}`);
      reservations = d.reservations || [];
    }
    reservations.sort((a, b) => (a.reservationDate || "").localeCompare(b.reservationDate || ""));
    const pacTime = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    return {
      total: reservations.length,
      reservations: reservations.map(r => {
        const cu = r.customer || {};
        const first = cu.firstName || r.firstName || "";
        const last  = cu.lastName  || r.lastName  || "";
        return {
          id:                 r.id,
          reservation_number: r.reservationNumber,
          date:               r.reservationDate,
          date_pacific:       r.reservationDate ? pacTime.format(new Date(r.reservationDate)) : null,
          guest_count:        r.guestCount,
          status:             r.status,
          experience:         r.reservationType?.title || r.reservationType?.name || null,
          table:              r.table?.title || r.table?.name || r.table?.number || null,
          room:               r.location?.title || r.location?.name || null,
          customer_id:        r.customerId || cu.id || null,
          customer:           `${first} ${last}`.trim(),
          email:              cu.emails?.[0]?.email || r.email || "",
          phone:              cu.phones?.[0]?.phone || r.phone || "",
          club_status:        cu.orderInformation?.currentClubTitle || null,
          is_club_member:     cu.orderInformation?.isActiveClubMember ?? null,
          location:           LOCATION_NAMES[r.inventoryLocationId] || r.inventoryLocationId,
          notes:              r.notes || "",
        };
      })
    };
  }

  // ── get_coupons ────────────────────────────────────────────────────────────
  if (name === "get_coupons") {
    const { active_only = true } = args;
    const coupons = await paginate("/coupon", "coupons");
    const filtered = active_only ? coupons.filter(c => c.status === "Active") : coupons;
    return {
      total: filtered.length,
      coupons: filtered.map(c => ({
        code:        c.code,
        title:       c.title,
        status:      c.status,
        type:        c.type,
        value:       c.amount ? dollars(c.amount) : c.percent ? `${c.percent}%` : "N/A",
        uses:        c.useCount || 0,
        max_uses:    c.maxUses || "unlimited",
        expires:     c.expiryDate || "no expiry",
        min_order:   c.minimumOrderAmount ? dollars(c.minimumOrderAmount) : "none",
      }))
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

// ── Access key ─────────────────────────────────────────────────────────────────
// Set MCP_ACCESS_KEY in Railway to lock the server. Tool calls must then carry
// the key, either as the last part of the URL path (https://host/mcp/<key>, how
// the Claude connector sends it) or as "Authorization: Bearer <key>".
// Without MCP_ACCESS_KEY the server stays open, so a deploy never locks you out
// before the key is set; a warning is logged at startup.
const ACCESS_KEY = process.env.MCP_ACCESS_KEY || "";
const sha = v => crypto.createHash("sha256").update(String(v)).digest();
function keyMatches(given) {
  return !!given && crypto.timingSafeEqual(sha(given), sha(ACCESS_KEY));
}
function hasAccess(req) {
  if (!ACCESS_KEY) return true;
  const path = (req.url || "/").split("?")[0];
  const last = decodeURIComponent(path.split("/").filter(Boolean).pop() || "");
  const bearer = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  return keyMatches(last) || keyMatches(bearer);
}

// ── JSON-RPC helpers ───────────────────────────────────────────────────────────
const jrpc      = (id, result)        => JSON.stringify({ jsonrpc: "2.0", id, result });
const jrpcError = (id, code, message) => JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });

// ── HTTP Server ────────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  // CORS headers on every response
  Object.entries(CORS).forEach(([k, v]) => res.setHeader(k, v));

  if (req.method === "OPTIONS") {
    res.writeHead(200); res.end("{}"); return;
  }

  if (req.method === "GET") {
    const url = req.url || "/";

    // OAuth protected resource metadata — tells Claude this server needs no auth
    if (url === "/.well-known/oauth-protected-resource" || url === "/.well-known/oauth-protected-resource/") {
      res.writeHead(200);
      res.end(JSON.stringify({
        resource: "https://shw-mcp-production.up.railway.app",
        authorization_servers: [],
        bearer_methods_supported: [],
        scopes_supported: []
      }));
      return;
    }

    // MCP discovery / health check
    res.writeHead(200);
    res.end(JSON.stringify({
      name: "shw-commerce7",
      version: "1.0.0",
      description: "Spruce Hill Winery Commerce7 MCP",
      authentication: { type: "none" }
    }));
    return;
  }

  if (req.method !== "POST") {
    res.writeHead(405); res.end(JSON.stringify({ error: "Method not allowed" })); return;
  }

  // Every tool call needs the access key once MCP_ACCESS_KEY is set.
  // 403, not 401, so Claude reports the error instead of starting a sign-in flow.
  if (!hasAccess(req)) {
    res.writeHead(403); res.end(jrpcError(null, -32001, "Forbidden: missing or wrong access key")); return;
  }

  // Read body
  let body;
  try {
    const raw = await new Promise((resolve, reject) => {
      let data = "";
      req.on("data", chunk => data += chunk);
      req.on("end",  () => resolve(data));
      req.on("error", reject);
    });
    body = raw ? JSON.parse(raw) : {};
  } catch (e) {
    res.writeHead(200); res.end(jrpcError(null, -32700, "Parse error")); return;
  }

  const { id = null, method, params = {} } = body || {};
  if (!method) { res.writeHead(200); res.end(jrpcError(null, -32600, "Invalid request")); return; }

  try {
    let result;
    if (method === "initialize") {
      result = { protocolVersion: "2024-11-05", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "shw-commerce7", version: "1.0.0" } };
    } else if (method === "notifications/initialized") {
      res.writeHead(200); res.end("{}"); return;
    } else if (method === "tools/list") {
      result = { tools: TOOLS };
    } else if (method === "tools/call") {
      const toolResult = await executeTool(params.name, params.arguments || {});
      result = { content: [{ type: "text", text: JSON.stringify(toolResult, null, 2) }] };
    } else if (method === "ping") {
      result = {};
    } else {
      res.writeHead(200); res.end(jrpcError(id, -32601, `Method not found: ${method}`)); return;
    }
    res.writeHead(200); res.end(jrpc(id, result));
  } catch (e) {
    console.error("Tool error:", e.message);
    res.writeHead(200); res.end(jrpcError(id, -32603, e.message));
  }
});

server.listen(PORT, () => {
  console.log(`SHW MCP server running on port ${PORT}`);
  if (!ACCESS_KEY) console.warn("WARNING: MCP_ACCESS_KEY is not set; anyone with the URL can call every tool.");
});
