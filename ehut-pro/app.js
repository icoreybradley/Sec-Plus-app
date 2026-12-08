'use strict';
/* eHUT Bid & Invoice — everything is stored on this device (localStorage).
   Use Settings → Backup to save a copy to OneDrive. */
{
const KEY = 'ehut.v1';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const num = v => { const n = parseFloat(v); return isFinite(n) ? n : 0; };
const r2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
const money = n => (num(n)).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const iso = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
const today = () => iso(new Date());
const addDays = (s, n) => { const d = new Date(s + 'T00:00'); d.setDate(d.getDate() + n); return iso(d); };
const fmtDate = s => s ? new Date(s + 'T00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '';
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

const DEFAULT = {
  settings: {
    bizName: '', owner: '', phone: '', email: '', address: '', license: '', logo: '',
    taxRate: 0, laborCost: 35, laborBill: 75, markup: 20, overhead: 15, contingency: 5, margin: 25,
    minCharge: 150, terms: 14, invPrefix: 'INV-', estPrefix: 'EST-', nextInv: 1001, nextEst: 1001,
    payInfo: '', footer: 'Thank you for your business!',
    tripCharge: 15, shopSupplies: 10, warrantyDays: 30
  },
  customers: [], docs: [], pricebook: [], bid: null,
  rate: { income: 60000, expenses: 15000, hours: 30, weeks: 48 }
};

const CLAUSES = [
  ['Flat rate', () => 'Flat-rate price for the work described. If I find anything else that needs fixing, I will tell you the price and get your OK before doing it.'],
  ['Labor warranty', () => `Labor guaranteed for ${num(S().warrantyDays) || 30} days.`],
  ['Diagnostic fee', () => 'The diagnostic fee is due even if you decide not to go ahead with the repair. It is credited toward the repair if you do.'],
  ['Old parts returned', () => 'Old parts returned to the customer.'],
  ['Old parts recycled', () => 'Old parts and batteries taken for recycling.'],
  ['Not worth fixing', () => 'If the repair would cost more than the item is worth, I will tell you before starting.']
];
const PARTS_NOTE = 'Parts supplied by the customer. My warranty covers my labor only, not the parts.';
const STARTER_PB = [
  ['Diagnostic / troubleshooting', 'hr', 0, 65], ['Service call (first 30 min)', 'visit', 0, 75],
  ['Battery replacement, labor only (customer batteries)', 'job', 0, 150], ['Install customer-supplied part', 'hr', 0, 65],
  ['Clean & tune-up', 'job', 0, 90], ['Terminal / connector cleaning', 'job', 0, 25],
  ['Solder repair / connector replacement', 'each', 3, 45], ['Electronics board diagnosis', 'hr', 0, 65],
  ['Shop supplies', 'job', 8, 12], ['Trip charge', 'trip', 10, 15]
];

let db = load();
const S = () => db.settings;

function load() {
  try {
    const d = JSON.parse(localStorage.getItem(KEY));
    if (d && typeof d === 'object') return normalize(d);
  } catch (e) { /* fall through */ }
  return structuredClone(DEFAULT);
}
function normalize(d) {
  return {
    ...structuredClone(DEFAULT), ...d,
    settings: { ...DEFAULT.settings, ...(d.settings || {}) },
    rate: { ...DEFAULT.rate, ...(d.rate || {}) },
    customers: Array.isArray(d.customers) ? d.customers : [],
    docs: Array.isArray(d.docs) ? d.docs : [],
    pricebook: Array.isArray(d.pricebook) ? d.pricebook : []
  };
}
function save() {
  try { localStorage.setItem(KEY, JSON.stringify(db)); }
  catch (e) { toast('Could not save. Storage may be full — export a backup in Settings.'); }
}

/* ---------- small helpers ---------- */
let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 3800);
}
function modal(html, onMount) {
  const d = document.createElement('dialog');
  d.innerHTML = html;
  document.body.append(d);
  d.addEventListener('close', () => d.remove());
  onMount && onMount(d);
  d.showModal();
  return d;
}
function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
async function shareOrDownload(file, title) {
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  download(file, file.name);
  toast('Saved to Downloads — move it into your OneDrive folder or attach it to an email.');
}
const cust = id => db.customers.find(c => c.id === id);
const custName = id => cust(id)?.name || 'No customer';
const firstName = id => (cust(id)?.name || '').split(' ')[0];

/* ---------- money math ---------- */
function totals(d) {
  const sub = r2(d.items.reduce((a, i) => a + num(i.qty) * num(i.price), 0));
  const disc = r2(Math.min(num(d.discount), sub));
  const tax = r2((sub - disc) * num(d.taxRate) / 100);
  const total = r2(sub - disc + tax);
  const paid = r2((d.payments || []).reduce((a, p) => a + num(p.amount), 0));
  return { sub, disc, tax, total, paid, balance: r2(Math.max(0, total - paid)) };
}
function status(d) {
  if (d.kind === 'estimate') return d.status || 'draft';
  const t = totals(d);
  if (t.total > 0 && t.balance <= 0) return 'paid';
  if (d.status !== 'draft' && d.due && d.due < today()) return 'overdue';
  if (t.paid > 0) return 'partial';
  return d.status || 'draft';
}
const label = d => d.kind === 'estimate' ? 'Estimate' : (status(d) === 'paid' ? 'Receipt' : 'Invoice');
const pill = s => `<span class="pill s-${esc(s)}">${esc(s[0].toUpperCase() + s.slice(1))}</span>`;

function calcBid(b) {
  const st = S();
  const hours = num(b.workers) * num(b.hours);
  const labor = hours * num(b.laborCost);
  const mat = b.materials.reduce((a, m) => a + num(m.qty) * num(m.cost), 0);
  const other = num(b.travel) + num(b.supplies) + num(b.equipment) + num(b.disposal) + num(b.subs);
  const direct = labor + mat + other;
  const overhead = direct * num(b.overhead) / 100;
  const breakEven = direct + overhead;
  const cont = breakEven * num(b.contingency) / 100;
  const basis = breakEven + cont;
  const m = Math.min(Math.max(num(b.margin), 0), 90) / 100;
  const raw = basis / (1 - m);
  let target = Math.ceil(raw / 5) * 5;
  const minApplied = direct > 0 && target < num(st.minCharge);
  if (minApplied) target = num(st.minCharge);
  const profit = target - basis;
  const perHr = hours > 0 ? (target - mat - other) / hours : 0;
  const discount = r2(target * Math.min(Math.max(num(b.discountPct), 0), 100) / 100);
  const final = r2(target - discount);
  const perHrFinal = hours > 0 ? (final - mat - other) / hours : 0;
  return {
    hours, labor, mat, other, direct, overhead, breakEven, cont, basis, target, profit, perHr, minApplied, discount, final, perHrFinal,
    premium: Math.ceil(target * 1.15 / 5) * 5,
    floor: Math.ceil(breakEven),
    markupEq: m < 1 ? (m / (1 - m)) * 100 : 0
  };
}

/* ---------- documents ---------- */
function newDoc(kind, extra = {}) {
  const st = S(); const inv = kind === 'invoice';
  const number = inv ? st.invPrefix + st.nextInv++ : st.estPrefix + st.nextEst++;
  const d = {
    id: uid(), kind, number, customerId: '', title: '', date: today(),
    due: addDays(today(), inv ? num(st.terms) : 30),
    items: [{ desc: '', qty: 1, price: 0 }], discount: 0, taxRate: num(st.taxRate), deposit: 0,
    notes: '', status: 'draft', payments: [], actualCost: '', created: Date.now(), ...extra
  };
  db.docs.unshift(d); save(); return d;
}
function docFromBid(kind) {
  const b = db.bid, c = calcBid(b);
  if (c.direct <= 0) return toast('Enter labor or material costs first.');
  const mk = 1 + num(S().markup) / 100; const items = []; let sold = 0;
  const add = (desc, qty, price) => { items.push({ desc, qty, price }); sold += qty * price; };
  if (num(b.travel) > 0) add('Trip charge', 1, r2(num(b.travel)));
  if (num(b.supplies) > 0) add('Shop supplies', 1, r2(num(b.supplies)));
  for (const m of b.materials) {
    if (num(m.qty) * num(m.cost) <= 0) continue;
    add(m.desc || 'Parts', num(m.qty), r2(num(m.cost) * mk));
  }
  const rest = r2(c.target - sold), hourlyStyle = b.style === 'hourly' && c.hours > 0;
  if (rest > 0) items.unshift(hourlyStyle
    ? { desc: 'Labor (hourly)', qty: +c.hours.toFixed(2), price: r2(rest / c.hours) }
    : { desc: `${b.job ? b.job + ' — ' : ''}labor, flat rate`, qty: 1, price: rest });
  else { items.length = 0; items.push({ desc: b.job || 'Repair', qty: 1, price: c.target }); }
  const notes = [b.style !== 'hourly' && CLAUSES[0][1](), CLAUSES[1][1]()].filter(Boolean).join('\n');
  const d = newDoc(kind, { title: b.job || '', customerId: b.customerId || '', items, bidCost: r2(c.basis), actualCost: '',
    discount: c.discount, discountLabel: c.discount ? (b.discountLabel || 'Discount') : '', custParts: !!b.custParts, notes });
  location.hash = 'edit-' + d.id;
}
function convertToInvoice(est) {
  const inv = newDoc('invoice', {
    customerId: est.customerId, title: est.title, items: structuredClone(est.items), discount: est.discount, discountLabel: est.discountLabel, custParts: est.custParts,
    taxRate: est.taxRate, notes: est.notes, fromEstimate: est.number, bidCost: est.bidCost
  });
  est.status = 'converted'; save();
  location.hash = 'edit-' + inv.id;
  toast(`Invoice ${inv.number} created from ${est.number}`);
}

function shareText(d) {
  const st = S(), t = totals(d), L = label(d), fn = firstName(d.customerId);
  const lines = [`Hi${fn ? ' ' + fn : ''}, here is your ${L.toLowerCase()} ${d.number} from ${st.bizName || 'us'}${d.title ? ' for ' + d.title : ''}.`];
  if (L === 'Receipt') lines.push(`Payment received: ${money(t.paid)}. Paid in full — thank you!`);
  else {
    lines.push(`Total: ${money(t.total)}`);
    if (t.paid > 0) lines.push(`Paid so far: ${money(t.paid)}`);
    if (d.kind === 'invoice') lines.push(`Balance due: ${money(t.balance)}${d.due ? ' by ' + fmtDate(d.due) : ''}`);
    if (d.kind === 'estimate' && num(d.deposit) > 0) lines.push(`Deposit to start: ${money(d.deposit)}`);
    if (d.kind === 'estimate' && d.due) lines.push(`This estimate is good until ${fmtDate(d.due)}.`);
    if (st.payInfo && d.kind === 'invoice') lines.push('', 'How to pay:', st.payInfo);
  }
  lines.push('', [st.owner || st.bizName, st.phone].filter(Boolean).join(' · '));
  return lines.join('\n').trim();
}
const fileName = d => `${d.number} ${custName(d.customerId)}`.replace(/[^\w\- ]+/g, '').trim() + '.pdf';

function buildPDF(d) {
  if (!window.jspdf) { toast('PDF tool did not load. Use Print → Save as PDF instead.'); return null; }
  const st = S(), t = totals(d), c = cust(d.customerId) || {}, L = label(d);
  const pdf = new window.jspdf.jsPDF({ unit: 'pt', format: 'letter' });
  const W = 612, M = 48, R = W - M; let y = M;
  const font = (sz, bold) => { pdf.setFontSize(sz); pdf.setFont('helvetica', bold ? 'bold' : 'normal'); };
  const gray = () => pdf.setTextColor(90); const ink = () => pdf.setTextColor(18);
  const need = h => { if (y + h > 740) { pdf.addPage(); y = M; } };

  if (st.logo) {
    try { const p = pdf.getImageProperties(st.logo); const h = 46, w = Math.min(160, p.width * h / p.height);
      pdf.addImage(st.logo, st.logo.startsWith('data:image/png') ? 'PNG' : 'JPEG', M, y, w, h); y += h + 10; } catch (e) { /* skip bad logo */ }
  }
  ink(); font(16, true); pdf.text(st.bizName || 'Your Business', M, y + 12); y += 30;
  font(10); gray();
  for (const l of [st.owner, ...String(st.address || '').split('\n'), st.phone, st.email, st.license && 'License # ' + st.license].filter(Boolean)) { pdf.text(l, M, y); y += 13; }

  let ry = M + 14; ink(); font(26, true); pdf.text(L.toUpperCase(), R, ry, { align: 'right' }); ry += 22; font(10);
  const meta = [[`${d.kind === 'estimate' ? 'Estimate' : 'Invoice'} #`, d.number], ['Date', fmtDate(d.date)]];
  if (d.kind === 'invoice' && L !== 'Receipt') meta.push(['Due', fmtDate(d.due)]);
  if (d.kind === 'estimate') meta.push(['Valid until', fmtDate(d.due)]);
  for (const [k, v] of meta) { gray(); pdf.text(k, R - 110, ry, { align: 'right' }); ink(); pdf.text(String(v), R, ry, { align: 'right' }); ry += 14; }

  y = Math.max(y, ry) + 10; pdf.setDrawColor(18); pdf.setLineWidth(2); pdf.line(M, y, R, y); y += 24;
  font(9, true); gray(); pdf.text('BILL TO', M, y); if (d.title) pdf.text('JOB', 330, y); y += 14;
  font(11, true); ink(); pdf.text(c.name || '—', M, y); if (d.title) pdf.text(pdf.splitTextToSize(d.title, R - 330), 330, y); y += 14;
  font(10); gray(); for (const l of [...String(c.address || '').split('\n'), c.phone, c.email].filter(Boolean)) { pdf.text(l, M, y); y += 13; }
  y += 14;

  const cx = { q: 380, p: 460 };
  font(9, true); gray(); pdf.text('DESCRIPTION', M, y); pdf.text('QTY', cx.q, y, { align: 'right' }); pdf.text('PRICE', cx.p, y, { align: 'right' }); pdf.text('AMOUNT', R, y, { align: 'right' });
  y += 6; pdf.setLineWidth(.5); pdf.setDrawColor(200); pdf.line(M, y, R, y); y += 16;
  font(10); ink();
  for (const i of d.items) {
    if (!i.desc && !num(i.price)) continue;
    const lines = pdf.splitTextToSize(i.desc || '', 290); need(lines.length * 13 + 10);
    pdf.text(lines, M, y); pdf.text(String(+num(i.qty).toFixed(2)), cx.q, y, { align: 'right' });
    pdf.text(money(i.price), cx.p, y, { align: 'right' }); pdf.text(money(num(i.qty) * num(i.price)), R, y, { align: 'right' });
    y += lines.length * 13 + 6; pdf.setDrawColor(235); pdf.line(M, y - 2, R, y - 2); y += 10;
  }
  const rows = [['Subtotal', t.sub]];
  if (t.disc) rows.push([d.discountLabel || 'Discount', -t.disc]);
  if (t.tax) rows.push([`Tax (${num(d.taxRate)}%)`, t.tax]);
  rows.push(['Total', t.total, true]);
  for (const p of d.payments || []) rows.push([`Paid ${fmtDate(p.date)}${p.method ? ' · ' + p.method : ''}`, -num(p.amount)]);
  if (d.kind === 'invoice') rows.push([L === 'Receipt' ? 'Balance' : 'Balance due', t.balance, true]);
  if (d.kind === 'estimate' && num(d.deposit)) rows.push(['Deposit to start', num(d.deposit), true]);
  need(rows.length * 18 + 20); y += 4;
  for (const [k, v, b] of rows) {
    font(b ? 12 : 10, b); b ? ink() : gray(); pdf.text(k, cx.p, y, { align: 'right' }); ink(); pdf.text(money(v), R, y, { align: 'right' }); y += b ? 20 : 16;
  }
  if (L === 'Receipt') { pdf.setTextColor(150, 205, 175); font(60, true); pdf.text('PAID', M + 10, y - 20, { angle: 14 }); ink(); }
  y += 10;
  const block = (title, text) => {
    if (!text) return; const lines = pdf.splitTextToSize(text, R - M); need(lines.length * 13 + 24);
    font(9, true); gray(); pdf.text(title, M, y); y += 13; font(10); ink(); pdf.text(lines, M, y); y += lines.length * 13 + 12;
  };
  if (d.kind === 'invoice' && L !== 'Receipt') block('HOW TO PAY', st.payInfo);
  if (d.custParts) block('PARTS', PARTS_NOTE);
  block('NOTES', d.notes);
  if (d.kind === 'estimate') {
    need(60); y += 30; pdf.setDrawColor(18); pdf.setLineWidth(.7); pdf.line(M, y, 360, y); pdf.line(390, y, R, y);
    font(9); gray(); pdf.text('Accepted by (signature)', M, y + 12); pdf.text('Date', 390, y + 12); y += 30;
  }
  if (st.footer) { need(30); y += 10; font(10, true); ink(); pdf.text(st.footer, W / 2, y, { align: 'center' }); }
  return pdf.output('blob');
}

/* ---------- views ---------- */
const view = () => $('#view');

function vDash() {
  const st = S(), inv = db.docs.filter(d => d.kind === 'invoice');
  const open = inv.filter(d => ['sent', 'partial', 'overdue'].includes(status(d)));
  const over = inv.filter(d => status(d) === 'overdue');
  const outstanding = open.reduce((a, d) => a + totals(d).balance, 0);
  const ym = today().slice(0, 7), yr = today().slice(0, 4);
  const pays = inv.flatMap(d => d.payments || []);
  const paidMonth = pays.filter(p => (p.date || '').startsWith(ym)).reduce((a, p) => a + num(p.amount), 0);
  const paidYear = pays.filter(p => (p.date || '').startsWith(yr)).reduce((a, p) => a + num(p.amount), 0);
  const ests = db.docs.filter(d => d.kind === 'estimate');
  const pending = ests.filter(d => d.status === 'sent');
  const won = ests.filter(d => ['accepted', 'converted'].includes(d.status)).length, lost = ests.filter(d => d.status === 'declined').length;
  const costed = inv.filter(d => status(d) === 'paid' && num(d.actualCost) > 0);
  const realMargin = costed.length ? costed.reduce((a, d) => { const T = totals(d).total - totals(d).tax; return a + (T - num(d.actualCost)) / T; }, 0) / costed.length * 100 : null;
  const headline = over.length ? `${money(over.reduce((a, d) => a + totals(d).balance, 0))} is overdue`
    : outstanding ? `${money(outstanding)} waiting to be paid` : 'Nothing owed to you right now';
  const attention = [...over, ...open.filter(d => !over.includes(d))].slice(0, 6);
  return `
  ${!st.bizName ? `<div class="note">Start in <a href="#settings">Settings</a>: add your business name, phone, logo and payment info. It prints on every estimate and invoice.</div>` : ''}
  <h1>${esc(headline)}</h1>
  <div class="row" style="margin:6px 0 20px">
    <a class="btn primary" href="#bid">Price a new job</a>
    <a class="btn dark" href="#new-invoice">New invoice</a>
    <a class="btn" href="#new-estimate">New estimate</a>
  </div>
  <div class="grid g3" style="margin-bottom:18px">
    <div class="card kpi"><div class="lbl">Outstanding</div><div class="val">${money(outstanding)}</div><div class="small muted">${open.length} open invoice${open.length === 1 ? '' : 's'}</div></div>
    <div class="card kpi ${over.length ? 'warn' : ''}"><div class="lbl">Overdue</div><div class="val">${over.length}</div><div class="small muted">${over.length ? 'Send a reminder text' : 'All on time'}</div></div>
    <div class="card kpi good"><div class="lbl">Collected this month</div><div class="val">${money(paidMonth)}</div><div class="small muted">${money(paidYear)} this year</div></div>
    <div class="card kpi"><div class="lbl">Estimates waiting</div><div class="val">${money(pending.reduce((a, d) => a + totals(d).total, 0))}</div><div class="small muted">${pending.length} sent, no answer yet</div></div>
    <div class="card kpi"><div class="lbl">Win rate</div><div class="val">${won + lost ? Math.round(won / (won + lost) * 100) + '%' : '—'}</div><div class="small muted">${won} won · ${lost} lost</div></div>
    <div class="card kpi"><div class="lbl">Real profit margin</div><div class="val">${realMargin == null ? '—' : realMargin.toFixed(0) + '%'}</div><div class="small muted">${costed.length ? `From ${costed.length} paid job${costed.length === 1 ? '' : 's'} with actual costs` : 'Enter actual costs on paid invoices'}</div></div>
  </div>
  <div class="grid g2">
    <div class="card"><h2>Needs attention</h2>${attention.length ? docTable(attention) : '<p class="muted">No unpaid invoices.</p>'}</div>
    <div class="card"><h2>Recent</h2>${db.docs.length ? docTable(db.docs.slice(0, 6)) : '<p class="muted">Your estimates and invoices will show up here.</p>'}</div>
  </div>`;
}

function docTable(list, full) {
  return `<div class="scroll"><table class="stack"><thead><tr><th>Number</th><th>Customer</th>${full ? '<th>Job</th><th>Date</th>' : ''}<th class="n">Total</th>${full ? '<th class="n">Balance</th>' : ''}<th>Status</th></tr></thead><tbody>
  ${list.map(d => { const t = totals(d); return `<tr class="click" data-go="doc-${esc(d.id)}"><td><b>${esc(d.number)}</b></td><td>${esc(custName(d.customerId))}</td>${full ? `<td>${esc(d.title)}</td><td>${esc(fmtDate(d.date))}</td>` : ''}<td class="n">${money(t.total)}</td>${full ? `<td class="n">${d.kind === 'invoice' ? money(t.balance) : ''}</td>` : ''}<td>${pill(status(d))}</td></tr>`; }).join('')}
  </tbody></table></div>`;
}

let docFilter = 'all', docSearch = '';
function vDocs() {
  const f = {
    all: () => true, estimates: d => d.kind === 'estimate', unpaid: d => d.kind === 'invoice' && ['sent', 'partial', 'overdue', 'draft'].includes(status(d)),
    overdue: d => status(d) === 'overdue', paid: d => status(d) === 'paid'
  };
  const q = docSearch.toLowerCase();
  const list = db.docs.filter(f[docFilter]).filter(d => !q || [d.number, d.title, custName(d.customerId)].join(' ').toLowerCase().includes(q));
  return `<div class="row spread"><h1>Invoices &amp; estimates</h1><div class="row"><a class="btn dark" href="#new-invoice">New invoice</a><a class="btn" href="#new-estimate">New estimate</a></div></div>
  <div class="tabs">${Object.keys(f).map(k => `<button data-filter="${k}" class="${k === docFilter ? 'on' : ''}">${k[0].toUpperCase() + k.slice(1)}</button>`).join('')}</div>
  <div class="field" style="max-width:420px"><input id="docq" type="search" placeholder="Search number, customer or job" value="${esc(docSearch)}"></div>
  <div class="card">${list.length ? docTable(list, true) : '<div class="empty">Nothing here yet.</div>'}</div>`;
}

function vDoc(id) {
  const d = db.docs.find(x => x.id === id); if (!d) return notFound();
  const st = S(), c = cust(d.customerId) || {}, t = totals(d), L = label(d), s = status(d);
  const est = d.kind === 'estimate';
  return `
  <div class="actions no-print">
    <a class="btn" href="#edit-${esc(d.id)}">Edit</a>
    <button class="primary" data-act="share">Share PDF</button>
    <button data-act="print">Print</button>
    <button data-act="email">Email</button>
    <button data-act="text">Text</button>
    <button data-act="pdf">Download PDF</button>
    <button data-act="copy">Copy message</button>
    ${est ? `<button data-act="convert" class="dark">Convert to invoice</button>` : (t.balance > 0 ? `<button data-act="pay" class="dark">Record payment</button>` : '')}
  </div>
  <div class="actions no-print small"><span class="muted" style="align-self:center">Status: ${pill(s)}</span>
    ${est ? ['sent', 'accepted', 'declined'].map(x => `<button class="x" data-status="${x}">Mark ${x}</button>`).join('') : (s === 'draft' ? `<button class="x" data-status="sent">Mark sent</button>` : '')}
    <button class="x" data-act="dup">Duplicate</button><button class="x danger" data-act="del">Delete</button>
  </div>
  <article class="paper" id="paper">
    ${L === 'Receipt' ? '<div class="stamp">PAID</div>' : ''}
    <div class="ph">
      <div>${st.logo ? `<img class="logo" src="${esc(st.logo)}" alt="">` : ''}
        <div class="biz">${esc(st.bizName || 'Your Business')}</div>
        <div class="fine">${esc([st.owner, st.address, st.phone, st.email, st.license && 'License # ' + st.license].filter(Boolean).join('\n'))}</div></div>
      <div><div class="kind">${L.toUpperCase()}</div>
        <div class="meta"># ${esc(d.number)}<br>Date: ${esc(fmtDate(d.date))}
        ${d.kind === 'invoice' && L !== 'Receipt' ? `<br>Due: ${esc(fmtDate(d.due))}` : ''}${est ? `<br>Valid until: ${esc(fmtDate(d.due))}` : ''}</div></div>
    </div>
    <div class="grid g2" style="margin-bottom:18px">
      <div><div class="small" style="color:#555;font-weight:700">BILL TO</div><b>${esc(c.name || '—')}</b><div class="fine">${esc([c.address, c.phone, c.email].filter(Boolean).join('\n'))}</div></div>
      ${d.title ? `<div><div class="small" style="color:#555;font-weight:700">JOB</div><b>${esc(d.title)}</b></div>` : ''}
    </div>
    <table><thead><tr><th>Description</th><th class="n">Qty</th><th class="n">Price</th><th class="n">Amount</th></tr></thead><tbody>
      ${d.items.filter(i => i.desc || num(i.price)).map(i => `<tr><td>${esc(i.desc)}</td><td class="n">${+num(i.qty).toFixed(2)}</td><td class="n">${money(i.price)}</td><td class="n">${money(num(i.qty) * num(i.price))}</td></tr>`).join('')}
    </tbody></table>
    <div class="tot">
      <div><span>Subtotal</span><span>${money(t.sub)}</span></div>
      ${t.disc ? `<div><span>${esc(d.discountLabel || 'Discount')}</span><span>−${money(t.disc)}</span></div>` : ''}
      ${t.tax ? `<div><span>Tax (${num(d.taxRate)}%)</span><span>${money(t.tax)}</span></div>` : ''}
      <div class="big"><span>Total</span><span>${money(t.total)}</span></div>
      ${(d.payments || []).map(p => `<div><span>Paid ${esc(fmtDate(p.date))}${p.method ? ' · ' + esc(p.method) : ''}</span><span>−${money(p.amount)}</span></div>`).join('')}
      ${d.kind === 'invoice' ? `<div class="big"><span>${L === 'Receipt' ? 'Balance' : 'Balance due'}</span><span>${money(t.balance)}</span></div>` : ''}
      ${est && num(d.deposit) ? `<div class="big"><span>Deposit to start</span><span>${money(d.deposit)}</span></div>` : ''}
    </div>
    ${d.kind === 'invoice' && L !== 'Receipt' && st.payInfo ? `<h3 style="margin-top:22px">How to pay</h3><div class="fine">${esc(st.payInfo)}</div>` : ''}
    ${d.custParts ? `<h3 style="margin-top:18px">Parts</h3><div class="fine">${esc(PARTS_NOTE)}</div>` : ''}
    ${d.notes ? `<h3 style="margin-top:18px">Notes</h3><div class="fine">${esc(d.notes)}</div>` : ''}
    ${est ? `<div class="sig"><div>Accepted by (signature)</div><div>Date</div></div>` : ''}
    ${st.footer ? `<p style="text-align:center;font-weight:700;margin-top:28px">${esc(st.footer)}</p>` : ''}
  </article>`;
}

function custOptions(sel) {
  return `<option value="">— Choose customer —</option>${db.customers.slice().sort((a, b) => a.name.localeCompare(b.name)).map(c => `<option value="${esc(c.id)}" ${c.id === sel ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}<option value="__new">+ New customer…</option>`;
}

function vEdit(id) {
  const d = db.docs.find(x => x.id === id); if (!d) return notFound();
  const inv = d.kind === 'invoice';
  return `<div class="row spread"><h1>${inv ? 'Invoice' : 'Estimate'} ${esc(d.number)}</h1><a class="btn primary" href="#doc-${esc(d.id)}">Done — preview</a></div>
  <div class="grid g2" style="align-items:start">
    <div class="card">
      <div class="field"><label for="e-cust">Customer</label><select id="e-cust" data-d="customerId">${custOptions(d.customerId)}</select></div>
      <div class="field"><label for="e-title">Job name</label><input id="e-title" data-d="title" value="${esc(d.title)}" placeholder="e.g. Deck repair — 123 Oak St"></div>
      <div class="fields">
        <div class="field"><label for="e-num">Number</label><input id="e-num" data-d="number" value="${esc(d.number)}"></div>
        <div class="field"><label for="e-date">Date</label><input id="e-date" type="date" data-d="date" value="${esc(d.date)}"></div>
        <div class="field"><label for="e-due">${inv ? 'Due date' : 'Valid until'}</label><input id="e-due" type="date" data-d="due" value="${esc(d.due)}"></div>
      </div>
    </div>
    <div class="card">
      <div class="fields">
        <div class="field"><label for="e-disc">Discount $</label><input id="e-disc" type="number" inputmode="decimal" step="0.01" data-d="discount" value="${esc(d.discount)}"></div>
        <div class="field"><label for="e-dl">Discount name</label><input id="e-dl" data-d="discountLabel" value="${esc(d.discountLabel || '')}" placeholder="Friend discount"></div>
        <div class="field"><label for="e-tax">Tax %</label><input id="e-tax" type="number" inputmode="decimal" step="0.01" data-d="taxRate" value="${esc(d.taxRate)}"></div>
        ${inv ? '' : `<div class="field"><label for="e-dep">Deposit to start $</label><input id="e-dep" type="number" inputmode="decimal" step="0.01" data-d="deposit" value="${esc(d.deposit)}"></div>`}
      </div>
      ${inv ? `<div class="field"><label for="e-act">Actual job cost $ <span class="hint">Private — what the job really cost you. Used to show your real profit.</span></label><input id="e-act" type="number" inputmode="decimal" step="0.01" data-d="actualCost" value="${esc(d.actualCost)}" placeholder="${d.bidCost ? 'Bid estimated ' + money(d.bidCost) : ''}"></div>` : ''}
      <label class="check"><input type="checkbox" data-d="custParts" ${d.custParts ? 'checked' : ''}> Customer supplied the parts <span class="hint">Prints: “${esc(PARTS_NOTE)}”</span></label>
      <div id="tots"></div>
    </div>
  </div>
  <div class="card" style="margin-top:16px"><h2>Line items</h2>
    <div class="scroll"><table class="items"><thead><tr><th>Description</th><th style="width:90px" class="n">Qty</th><th style="width:130px" class="n">Price</th><th style="width:110px" class="n">Amount</th><th style="width:44px"></th></tr></thead><tbody>
    ${d.items.map((i, k) => `<tr><td><input data-i="${k}" data-f="desc" value="${esc(i.desc)}" placeholder="What you did or supplied" aria-label="Description"></td>
      <td><input data-i="${k}" data-f="qty" type="number" inputmode="decimal" step="any" value="${esc(i.qty)}" aria-label="Quantity"></td>
      <td><input data-i="${k}" data-f="price" type="number" inputmode="decimal" step="0.01" value="${esc(i.price)}" aria-label="Price"></td>
      <td class="n" id="amt-${k}">${money(num(i.qty) * num(i.price))}</td><td><button class="x" data-del-item="${k}" aria-label="Remove line">✕</button></td></tr>`).join('')}
    </tbody></table></div>
    <div class="row" style="margin-top:10px"><button data-act="add-item">+ Add line</button>
      ${db.pricebook.length ? `<select id="pb-add" style="width:auto"><option value="">+ From price book…</option>${db.pricebook.map(p => `<option value="${esc(p.id)}">${esc(p.name)} — ${money(p.price)}${p.unit ? '/' + esc(p.unit) : ''}</option>`).join('')}</select>` : ''}</div>
  </div>
  <div class="card" style="margin-top:16px"><div class="field"><label for="e-notes">Notes for the customer <span class="hint">Scope, warranty, what's not included, change-order terms…</span></label><textarea id="e-notes" data-d="notes">${esc(d.notes)}</textarea></div>
    <div class="row small"><span class="muted">Add standard wording:</span>${CLAUSES.map(([n], k) => `<button class="x chip" data-clause="${k}">+ ${esc(n)}</button>`).join('')}</div></div>
  ${inv ? `<div class="card" style="margin-top:16px"><div class="row spread"><h2>Payments</h2><button class="dark" data-act="pay">Record payment</button></div>
    ${(d.payments || []).length ? `<table><tbody>${d.payments.map((p, k) => `<tr><td>${esc(fmtDate(p.date))}</td><td>${esc(p.method)}</td><td class="n">${money(p.amount)}</td><td style="width:44px"><button class="x" data-del-pay="${k}" aria-label="Remove payment">✕</button></td></tr>`).join('')}</tbody></table>` : '<p class="muted">No payments yet.</p>'}</div>` : ''}`;
}
function renderTotals(d) {
  const t = totals(d), el = $('#tots'); if (!el) return;
  el.innerHTML = `<dl class="kv"><dt>Subtotal</dt><dd>${money(t.sub)}</dd>${t.disc ? `<dt>${esc(d.discountLabel || 'Discount')}</dt><dd>−${money(t.disc)}</dd>` : ''}<dt>Tax</dt><dd>${money(t.tax)}</dd><dt><b>Total</b></dt><dd style="font-size:20px">${money(t.total)}</dd>${d.kind === 'invoice' ? `<dt>Paid</dt><dd>${money(t.paid)}</dd><dt><b>Balance</b></dt><dd>${money(t.balance)}</dd>` : ''}</dl>`;
}

function defaultBid() {
  const st = S();
  return { job: '', customerId: '', style: 'flat', custParts: false, workers: 1, hours: 2, laborCost: st.laborCost, materials: [{ desc: '', qty: 1, cost: 0 }],
    travel: st.tripCharge, supplies: st.shopSupplies, equipment: 0, disposal: 0, subs: 0, overhead: st.overhead, contingency: st.contingency, margin: st.margin,
    discountPct: 0, discountLabel: 'Friend discount' };
}
const nf = (id, lbl, key, val, hint, attrs = '') => `<div class="field"><label for="${id}">${lbl}${hint ? ` <span class="hint">${hint}</span>` : ''}</label><input id="${id}" type="number" inputmode="decimal" step="any" ${attrs} data-b="${key}" value="${esc(val)}"></div>`;

function vBid() {
  if (!db.bid) { db.bid = defaultBid(); save(); }
  const b = db.bid, r = db.rate;
  return `<div class="row spread"><h1>Price a job</h1><button class="x" data-act="reset-bid">Start over</button></div>
  <div class="grid g2" style="align-items:start">
    <div class="stack-gap">
      <div class="card"><h2>The job</h2>
        <div class="field"><label for="b-job">Job name</label><input id="b-job" data-b="job" value="${esc(b.job)}" placeholder="e.g. Replace batteries on floor scrubber"></div>
        <div class="field"><label for="b-cust">Customer</label><select id="b-cust" data-b="customerId">${custOptions(b.customerId)}</select></div>
        <div class="field"><label for="b-style">How to charge <span class="hint">Flat rate is best when you can picture the whole job</span></label>
          <select id="b-style" data-b="style"><option value="flat" ${b.style !== 'hourly' ? 'selected' : ''}>Flat rate — one price for the job</option><option value="hourly" ${b.style === 'hourly' ? 'selected' : ''}>Hourly — show hours × rate</option></select></div>
        <label class="check"><input type="checkbox" data-b="custParts" ${b.custParts ? 'checked' : ''}> Customer is supplying the parts <span class="hint">You charge labor only. The invoice says your warranty covers labor, not their parts.</span></label></div>
      <div class="card"><h2>Labor</h2><div class="fields">
        ${nf('b-w', 'People', 'workers', b.workers)}${nf('b-h', 'Hours each', 'hours', b.hours, 'Add travel &amp; cleanup time')}
        ${nf('b-lc', 'Cost per hour $', 'laborCost', b.laborCost, 'What you pay each person')}</div></div>
      <div class="card"><h2>${b.custParts ? 'Parts you supply (if any)' : 'Parts &amp; materials'}</h2>${b.custParts ? '<p class="small muted" style="margin-top:0">Leave empty when the customer bought the parts.</p>' : ''}
        <div class="scroll"><table class="items"><thead><tr><th>Item</th><th class="n" style="width:80px">Qty</th><th class="n" style="width:120px">Your cost</th><th style="width:44px"></th></tr></thead><tbody>
        ${b.materials.map((m, k) => `<tr><td><input data-m="${k}" data-f="desc" value="${esc(m.desc)}" placeholder="Item" aria-label="Item"></td><td><input data-m="${k}" data-f="qty" type="number" inputmode="decimal" step="any" value="${esc(m.qty)}" aria-label="Qty"></td><td><input data-m="${k}" data-f="cost" type="number" inputmode="decimal" step="0.01" value="${esc(m.cost)}" aria-label="Unit cost"></td><td><button class="x" data-del-mat="${k}" aria-label="Remove">✕</button></td></tr>`).join('')}
        </tbody></table></div>
        <div class="row" style="margin-top:10px"><button data-act="add-mat">+ Add material</button>
        ${db.pricebook.length ? `<select id="pb-mat" style="width:auto"><option value="">+ From price book…</option>${db.pricebook.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select>` : ''}</div></div>
      <div class="card"><h2>Other job costs</h2><div class="fields">
        ${nf('b-tr', 'Trip charge $', 'travel', b.travel, 'Gas &amp; drive time; own line')}${nf('b-sp', 'Shop supplies $', 'supplies', b.supplies, 'Cleaner, ties, solder, grease')}
        ${nf('b-eq', 'Equipment rental $', 'equipment', b.equipment)}${nf('b-di', 'Disposal, recycling $', 'disposal', b.disposal)}${nf('b-su', 'Subcontractors $', 'subs', b.subs)}</div>
        <p class="small muted" style="margin-bottom:0">Your tools aren't a line item. Overhead % (below) covers their wear.</p></div>
      <div class="card"><h2>Your business numbers</h2><div class="fields">
        ${nf('b-oh', 'Overhead %', 'overhead', b.overhead, 'Insurance, truck, tools, phone')}
        ${nf('b-co', 'Cushion %', 'contingency', b.contingency, 'For surprises')}
        ${nf('b-ma', 'Profit margin %', 'margin', b.margin, 'Share of the price you keep', 'max="90"')}</div></div>
      <div class="card"><h2>Discount <span class="muted small">(optional)</span></h2>
        <p class="small muted" style="margin-top:0">Show the full price, then the discount, so the customer sees what the work is worth.</p>
        <div class="fields">${nf('b-dp', 'Discount %', 'discountPct', b.discountPct, '', 'min="0" max="100"')}
        <div class="field"><label for="b-dl">Shown as</label><input id="b-dl" data-b="discountLabel" value="${esc(b.discountLabel || '')}" placeholder="Friend discount"></div></div></div>
    </div>
    <div class="card result" id="bidres"></div>
  </div>
  <a id="bidmini" href="#bidres" class="no-print"><span>Bid this job at</span><b id="bidmini-p"></b></a>
  <div class="card" style="margin-top:16px"><h2>What should my hourly rate be?</h2>
    <p class="muted" style="margin-top:0">Count only <b>billable</b> hours — time on job sites. Driving to estimates, buying supplies and paperwork don't count.</p>
    <div class="fields">
      <div class="field"><label for="r-i">Take-home pay goal / year $</label><input id="r-i" type="number" inputmode="decimal" data-r="income" value="${esc(r.income)}"></div>
      <div class="field"><label for="r-e">Business expenses / year $</label><input id="r-e" type="number" inputmode="decimal" data-r="expenses" value="${esc(r.expenses)}"></div>
      <div class="field"><label for="r-h">Billable hours / week</label><input id="r-h" type="number" inputmode="decimal" data-r="hours" value="${esc(r.hours)}"></div>
      <div class="field"><label for="r-w">Working weeks / year</label><input id="r-w" type="number" inputmode="decimal" data-r="weeks" value="${esc(r.weeks)}"></div>
    </div>
    <div class="row spread"><div id="rateout"></div><button data-act="use-rate">Use as my target rate</button></div>
  </div>`;
}
const hourly = () => { const r = db.rate, h = num(r.hours) * num(r.weeks); return h ? (num(r.income) + num(r.expenses)) / h : 0; };
function renderBidResult() {
  const el = $('#bidres'); if (!el) return;
  const b = db.bid, c = calcBid(b), st = S(), T = c.target || 1;
  const seg = [['Labor', c.labor, '#14202b'], ['Materials', c.mat, '#5c7a91'], ['Other', c.other, '#9db3c4'], ['Overhead', c.overhead, '#c9a227'], ['Cushion', c.cont, '#e0c97a'], ['Profit', Math.max(0, c.profit), '#d7263d']];
  const notes = [];
  if (c.direct > 0 && c.hours > 0 && num(st.laborBill) > 0) {
    notes.push(c.perHr < num(st.laborBill)
      ? `<div class="note bad">This price earns <b>${money(c.perHr)}/hr</b> of labor. Your target is ${money(st.laborBill)}/hr — raise the margin or add hours.</div>`
      : `<div class="note ok">This price earns <b>${money(c.perHr)}/hr</b> of labor — at or above your ${money(st.laborBill)}/hr target.</div>`);
  }
  if (c.minApplied) notes.push(`<div class="note">Your minimum job charge of ${money(st.minCharge)} was applied.</div>`);
  if (num(b.margin) < 15 && c.direct > 0) notes.push(`<div class="note bad">A margin under 15% leaves little room if the job runs long.</div>`);
  if (c.discount > 0 && c.hours > 0) notes.push(`<div class="note">After the ${esc(b.discountLabel || 'discount')} you earn <b>${money(c.perHrFinal)}/hr</b>.</div>`);
  const mini = $('#bidmini-p'); if (mini) mini.textContent = money(c.final);
  el.innerHTML = `<div class="muted">Bid this job at</div>
    <div class="price">${money(c.target)}</div>
    ${c.discount > 0 ? `<div style="margin-top:6px">${esc(b.discountLabel || 'Discount')} −${money(c.discount)} → customer pays <b>${money(c.final)}</b> <span class="muted">(before tax)</span></div>` : ''}
    <div class="bar" aria-hidden="true">${seg.map(([, v, col]) => `<span style="width:${Math.max(0, v / T * 100)}%;background:${col}"></span>`).join('')}</div>
    <div class="legend">${seg.map(([n, v, col]) => `<span><i style="background:${col}"></i>${n} ${money(v)}</span>`).join('')}</div>
    <div class="tiers">
      <div><span class="small muted">Walk-away</span><b>${money(c.floor)}</b><span class="small muted">Zero profit</span></div>
      <div class="mid"><span class="small muted">Target</span><b>${money(c.target)}</b><span class="small muted">${money(c.profit)} profit</span></div>
      <div><span class="small muted">Premium</span><b>${money(c.premium)}</b><span class="small muted">Rush / top tier</span></div>
    </div>
    ${notes.join('')}
    <dl class="kv"><dt>Direct costs</dt><dd>${money(c.direct)}</dd><dt>Crew hours</dt><dd>${+c.hours.toFixed(2)}</dd>
      <dt>${num(b.margin)}% margin equals markup of</dt><dd>${c.markupEq.toFixed(0)}%</dd></dl>
    <p class="small muted">Margin is the share of the <i>price</i> you keep. Markup is added on top of <i>cost</i>. Mixing them up is the most common reason bids come in too low.</p>
    <div class="row" style="margin-top:12px"><button class="primary" data-act="bid-est">Make estimate</button><button class="dark" data-act="bid-inv">Make invoice</button></div>`;
}
function renderRate() { const el = $('#rateout'); if (el) el.innerHTML = `Charge at least <b style="font-size:22px">${money(hourly())}/hr</b> per billable hour.`; }

let custSearch = '';
function vCustomers() {
  const q = custSearch.toLowerCase();
  const list = db.customers.filter(c => !q || [c.name, c.phone, c.email, c.address].join(' ').toLowerCase().includes(q)).sort((a, b) => a.name.localeCompare(b.name));
  const owed = id => db.docs.filter(d => d.customerId === id && d.kind === 'invoice').reduce((a, d) => a + totals(d).balance, 0);
  return `<div class="row spread"><h1>Customers</h1><button class="primary" data-act="new-cust">Add customer</button></div>
  <div class="field" style="max-width:420px"><input id="custq" type="search" placeholder="Search customers" value="${esc(custSearch)}"></div>
  <div class="card">${list.length ? `<div class="scroll"><table class="stack"><thead><tr><th>Name</th><th>Phone</th><th>Email</th><th class="n">Owes you</th></tr></thead><tbody>
  ${list.map(c => `<tr class="click" data-cust="${esc(c.id)}"><td><b>${esc(c.name)}</b></td><td>${esc(c.phone)}</td><td>${esc(c.email)}</td><td class="n">${money(owed(c.id))}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">No customers yet. Add one, or add them as you write invoices.</div>'}</div>`;
}
function custDialog(id, onSaved) {
  const c = cust(id) || { id: '', name: '', phone: '', email: '', address: '', notes: '' };
  const hist = c.id ? db.docs.filter(d => d.customerId === c.id) : [];
  modal(`<form method="dialog" id="cf"><h2>${c.id ? 'Edit customer' : 'New customer'}</h2>
    <div class="field"><label for="c-n">Name</label><input id="c-n" name="name" required value="${esc(c.name)}"></div>
    <div class="field"><label for="c-p">Mobile phone</label><input id="c-p" name="phone" type="tel" value="${esc(c.phone)}"></div>
    <div class="field"><label for="c-e">Email</label><input id="c-e" name="email" type="email" value="${esc(c.email)}"></div>
    <div class="field"><label for="c-a">Address</label><textarea id="c-a" name="address" style="min-height:60px">${esc(c.address)}</textarea></div>
    <div class="field"><label for="c-o">Private notes</label><textarea id="c-o" name="notes" style="min-height:60px">${esc(c.notes)}</textarea></div>
    ${hist.length ? `<p class="small muted">${hist.length} estimate/invoice${hist.length === 1 ? '' : 's'}: ${hist.slice(0, 5).map(d => `<a href="#doc-${esc(d.id)}" data-close>${esc(d.number)}</a>`).join(', ')}</p>` : ''}
    <div class="row spread"><div class="row">${c.id ? '<button type="button" class="x danger" data-cdel>Delete</button>' : ''}</div>
    <div class="row"><button type="button" data-close>Cancel</button><button class="primary" value="ok">Save</button></div></div></form>`, dlg => {
    dlg.addEventListener('click', e => { if (e.target.closest('[data-close]')) dlg.close(); });
    $('[data-cdel]', dlg)?.addEventListener('click', () => {
      if (!confirm(`Delete ${c.name}? Their invoices stay but show "No customer".`)) return;
      db.customers = db.customers.filter(x => x.id !== c.id); save(); dlg.close(); render();
    });
    $('#cf', dlg).addEventListener('submit', e => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target));
      if (!f.name.trim()) return;
      if (c.id) Object.assign(c, f); else { Object.assign(c, f, { id: uid() }); db.customers.push(c); }
      save(); dlg.close(); onSaved ? onSaved(c) : render();
    });
  });
}

function vSettings() {
  const st = S();
  const tf = (k, lbl, type = 'text', hint = '') => `<div class="field"><label for="s-${k}">${lbl}${hint ? ` <span class="hint">${hint}</span>` : ''}</label><input id="s-${k}" type="${type}" ${type === 'number' ? 'inputmode="decimal" step="any"' : ''} data-s="${k}" value="${esc(st[k])}"></div>`;
  return `<h1>Settings</h1>
  <div class="grid g2" style="align-items:start">
    <div class="card"><h2>Your business</h2>
      ${tf('bizName', 'Business name')}${tf('owner', 'Your name')}${tf('phone', 'Phone', 'tel')}${tf('email', 'Email', 'email')}
      <div class="field"><label for="s-address">Address</label><textarea id="s-address" data-s="address" style="min-height:60px">${esc(st.address)}</textarea></div>
      ${tf('license', 'License / registration #')}
      <div class="field"><label for="s-logo">Logo <span class="hint">PNG or JPG. Prints on every document.</span></label>
        ${st.logo ? `<div class="row"><img src="${esc(st.logo)}" alt="Your logo" style="max-height:56px;max-width:160px"><button class="x danger" data-act="rm-logo">Remove</button></div>` : ''}
        <input id="s-logo" type="file" accept="image/png,image/jpeg"></div>
    </div>
    <div class="card"><h2>Getting paid</h2>
      <div class="field"><label for="s-payInfo">How customers can pay you <span class="hint">Shown on invoices. e.g. Zelle: (555) 123-4567 · Checks payable to …</span></label><textarea id="s-payInfo" data-s="payInfo">${esc(st.payInfo)}</textarea></div>
      ${tf('footer', 'Thank-you line')}
      <div class="fields">${tf('terms', 'Pay within (days)', 'number')}${tf('taxRate', 'Sales tax %', 'number')}${tf('minCharge', 'Minimum job $', 'number')}</div>
      <div class="fields">${tf('invPrefix', 'Invoice prefix')}${tf('nextInv', 'Next invoice #', 'number')}${tf('estPrefix', 'Estimate prefix')}${tf('nextEst', 'Next estimate #', 'number')}</div>
    </div>
    <div class="card"><h2>Pricing defaults</h2><p class="muted small" style="margin-top:0">Every new bid starts with these.</p>
      <div class="fields">${tf('laborCost', 'Labor cost / hr $', 'number')}${tf('laborBill', 'Target billable rate / hr $', 'number')}${tf('overhead', 'Overhead %', 'number')}${tf('contingency', 'Cushion %', 'number')}${tf('margin', 'Profit margin %', 'number')}${tf('markup', 'Parts markup %', 'number', 'When you buy the parts')}${tf('tripCharge', 'Trip charge $', 'number')}${tf('shopSupplies', 'Shop supplies $', 'number')}${tf('warrantyDays', 'Labor warranty (days)', 'number')}</div>
    </div>
    <div class="card"><h2>Backup &amp; reports</h2>
      <p class="muted small" style="margin-top:0">Your data lives only on this device. Save a backup to OneDrive every week — on a phone, choose OneDrive in the share menu.</p>
      <div class="row"><button class="dark" data-act="backup">Save backup</button><label class="btn" for="restore" style="margin:0">Restore backup</label><input id="restore" type="file" accept=".json,application/json" hidden></div>
      <div class="row" style="margin-top:10px"><button data-act="csv">Export invoices (CSV for taxes)</button></div>
      <div class="row" style="margin-top:18px"><button class="x danger" data-act="wipe">Erase all data on this device</button></div>
    </div>
  </div>
  <div class="card" style="margin-top:16px"><div class="row spread"><h2>Price book</h2><div class="row"><button data-act="starter-pb">Add repair starter items</button><button data-act="add-pb">+ Add item</button></div></div>
    <p class="muted small" style="margin-top:0">Services and materials you use often. Pick them when bidding or invoicing.</p>
    ${db.pricebook.length ? `<div class="scroll"><table class="items"><thead><tr><th>Name</th><th style="width:90px">Unit</th><th class="n" style="width:120px">Your cost</th><th class="n" style="width:120px">You charge</th><th style="width:44px"></th></tr></thead><tbody>
    ${db.pricebook.map((p, k) => `<tr><td><input data-pb="${k}" data-f="name" value="${esc(p.name)}" aria-label="Name"></td><td><input data-pb="${k}" data-f="unit" value="${esc(p.unit)}" placeholder="hr, sq ft" aria-label="Unit"></td><td><input data-pb="${k}" data-f="cost" type="number" inputmode="decimal" step="0.01" value="${esc(p.cost)}" aria-label="Cost"></td><td><input data-pb="${k}" data-f="price" type="number" inputmode="decimal" step="0.01" value="${esc(p.price)}" aria-label="Price"></td><td><button class="x" data-del-pb="${k}" aria-label="Remove">✕</button></td></tr>`).join('')}
    </tbody></table></div>` : ''}
  </div>`;
}

const notFound = () => `<div class="empty"><h2>Not found</h2><a href="#docs">Back to invoices</a></div>`;

/* ---------- router ---------- */
let current = {};
function render() {
  const m = (location.hash.slice(1) || 'dash').match(/^([a-z]+)(?:-(.+))?$/) || [];
  let [, name = 'dash', id] = m;
  if (name === 'new') { const d = newDoc(id === 'estimate' ? 'estimate' : 'invoice'); location.replace('#edit-' + d.id); return; }
  current = { name, id };
  const v = { dash: vDash, bid: vBid, docs: vDocs, doc: () => vDoc(id), edit: () => vEdit(id), customers: vCustomers, settings: vSettings }[name] || vDash;
  view().innerHTML = v();
  view().classList.toggle('has-mini', name === 'bid');
  const tab = { doc: 'docs', edit: 'docs' }[name] || name;
  $$('#nav a').forEach(a => a.classList.toggle('on', a.getAttribute('href') === '#' + tab));
  if (name === 'bid') { renderBidResult(); renderRate(); }
  if (name === 'edit') { const d = db.docs.find(x => x.id === id); d && renderTotals(d); }
  if (!render.keepScroll) window.scrollTo(0, 0);
  render.keepScroll = false;
}
const rerender = () => { render.keepScroll = true; render(); };
const curDoc = () => db.docs.find(x => x.id === current.id);

/* ---------- events ---------- */
document.addEventListener('input', e => {
  const t = e.target, ds = t.dataset;
  if (t.id === 'docq') { docSearch = t.value; rerender(); const q = $('#docq'); q.focus(); q.setSelectionRange(q.value.length, q.value.length); return; }
  if (t.id === 'custq') { custSearch = t.value; rerender(); const q = $('#custq'); q.focus(); q.setSelectionRange(q.value.length, q.value.length); return; }
  if (ds.b !== undefined && t.type === 'checkbox') { db.bid[ds.b] = t.checked; save(); rerender(); return; }
  if (ds.b !== undefined && t.tagName !== 'SELECT') { db.bid[ds.b] = t.value; save(); renderBidResult(); return; }
  if (ds.m !== undefined) { db.bid.materials[+ds.m][ds.f] = t.value; save(); renderBidResult(); return; }
  if (ds.r !== undefined) { db.rate[ds.r] = t.value; save(); renderRate(); return; }
  if (ds.s !== undefined) { S()[ds.s] = t.type === 'number' ? num(t.value) : t.value; save(); return; }
  if (ds.pb !== undefined) { db.pricebook[+ds.pb][ds.f] = t.value; save(); return; }
  const d = curDoc(); if (!d) return;
  if (ds.d !== undefined && t.type === 'checkbox') { d[ds.d] = t.checked; save(); return; }
  if (ds.d !== undefined && t.tagName !== 'SELECT') { d[ds.d] = t.value; save(); renderTotals(d); return; }
  if (ds.i !== undefined) {
    const it = d.items[+ds.i]; it[ds.f] = t.value; save();
    const a = $('#amt-' + ds.i); if (a) a.textContent = money(num(it.qty) * num(it.price)); renderTotals(d);
  }
});

document.addEventListener('change', e => {
  const t = e.target;
  if (t.matches('select[data-b], select[data-d]')) {
    const isBid = t.dataset.b !== undefined, obj = isBid ? db.bid : curDoc(), key = isBid ? t.dataset.b : t.dataset.d;
    if (t.value === '__new') { custDialog('', c => { obj[key] = c.id; save(); rerender(); }); t.value = obj[key] || ''; return; }
    obj[key] = t.value; save(); if (isBid) renderBidResult(); return;
  }
  if (t.id === 'pb-add') { const p = db.pricebook.find(x => x.id === t.value); const d = curDoc(); if (p && d) { d.items = d.items.filter(i => i.desc || num(i.price)); d.items.push({ desc: p.name + (p.unit ? ` (per ${p.unit})` : ''), qty: 1, price: num(p.price) }); save(); rerender(); } return; }
  if (t.id === 'pb-mat') { const p = db.pricebook.find(x => x.id === t.value); if (p) { db.bid.materials = db.bid.materials.filter(m => m.desc || num(m.cost)); db.bid.materials.push({ desc: p.name, qty: 1, cost: num(p.cost) }); save(); rerender(); } return; }
  if (t.id === 's-logo' && t.files[0]) { readLogo(t.files[0]); return; }
  if (t.id === 'restore' && t.files[0]) { restore(t.files[0]); }
});

function readLogo(file) {
  const img = new Image(), url = URL.createObjectURL(file);
  img.onload = () => {
    const sc = Math.min(1, 400 / img.width, 200 / img.height), cv = document.createElement('canvas');
    cv.width = Math.round(img.width * sc); cv.height = Math.round(img.height * sc);
    cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
    S().logo = cv.toDataURL(file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png', .9); save(); URL.revokeObjectURL(url); rerender(); toast('Logo saved');
  };
  img.onerror = () => toast('Could not read that image.');
  img.src = url;
}
function restore(file) {
  file.text().then(txt => {
    const d = JSON.parse(txt);
    if (!d || !Array.isArray(d.docs) || !d.settings) throw new Error('bad');
    if (!confirm(`Replace everything on this device with this backup (${d.docs.length} documents, ${(d.customers || []).length} customers)?`)) return;
    db = normalize(d); save(); render(); toast('Backup restored');
  }).catch(() => toast('That file is not an eHUT backup.'));
}

function payDialog(d) {
  const t = totals(d);
  modal(`<form method="dialog" id="pf"><h2>Record payment</h2><p class="muted" style="margin-top:0">${esc(d.number)} · balance ${money(t.balance)}</p>
    <div class="fields"><div class="field"><label for="p-a">Amount $</label><input id="p-a" name="amount" type="number" inputmode="decimal" step="0.01" required value="${t.balance}"></div>
    <div class="field"><label for="p-d">Date</label><input id="p-d" name="date" type="date" value="${today()}"></div></div>
    <div class="field"><label for="p-m">Method</label><select id="p-m" name="method">${['Cash', 'Check', 'Card', 'Zelle', 'Venmo', 'Cash App', 'PayPal', 'Bank transfer', 'Other'].map(x => `<option>${x}</option>`).join('')}</select></div>
    <div class="row" style="justify-content:flex-end"><button type="button" data-close>Cancel</button><button class="primary">Save payment</button></div></form>`, dlg => {
    dlg.addEventListener('click', e => { if (e.target.closest('[data-close]')) dlg.close(); });
    $('#pf', dlg).addEventListener('submit', e => {
      e.preventDefault(); const f = Object.fromEntries(new FormData(e.target));
      if (num(f.amount) <= 0) return;
      d.payments = d.payments || []; d.payments.push({ amount: r2(num(f.amount)), date: f.date || today(), method: f.method });
      if (d.status === 'draft') d.status = 'sent';
      save(); dlg.close(); rerender();
      toast(totals(d).balance <= 0 ? 'Paid in full — tap Share PDF or Text to send the receipt.' : 'Payment saved');
    });
  });
}

document.addEventListener('click', async e => {
  const t = e.target.closest('button,[data-go],[data-cust]'); if (!t) return;
  const ds = t.dataset, d = curDoc();
  if (ds.go) { location.hash = ds.go; return; }
  if (ds.cust) { custDialog(ds.cust); return; }
  if (ds.filter) { docFilter = ds.filter; rerender(); return; }
  if (ds.status && d) { d.status = ds.status; save(); rerender(); return; }
  if (ds.delItem !== undefined && d) { d.items.splice(+ds.delItem, 1); if (!d.items.length) d.items.push({ desc: '', qty: 1, price: 0 }); save(); rerender(); return; }
  if (ds.delPay !== undefined && d) { if (confirm('Remove this payment?')) { d.payments.splice(+ds.delPay, 1); save(); rerender(); } return; }
  if (ds.delMat !== undefined) { db.bid.materials.splice(+ds.delMat, 1); if (!db.bid.materials.length) db.bid.materials.push({ desc: '', qty: 1, cost: 0 }); save(); rerender(); return; }
  if (ds.clause !== undefined && d) {
    const txt = CLAUSES[+ds.clause][1]();
    if (!(d.notes || '').includes(txt)) { d.notes = (d.notes ? d.notes.trimEnd() + '\n' : '') + txt; save(); const ta = $('#e-notes'); if (ta) ta.value = d.notes; }
    return;
  }
  if (ds.delPb !== undefined) { db.pricebook.splice(+ds.delPb, 1); save(); rerender(); return; }
  const c = d && cust(d.customerId);
  switch (ds.act) {
    case 'add-item': d.items.push({ desc: '', qty: 1, price: 0 }); save(); rerender(); $$('[data-f="desc"]').pop()?.focus(); break;
    case 'add-mat': db.bid.materials.push({ desc: '', qty: 1, cost: 0 }); save(); rerender(); $$('[data-m][data-f="desc"]').pop()?.focus(); break;
    case 'starter-pb': {
      const have = new Set(db.pricebook.map(p => p.name.toLowerCase())); let n = 0;
      for (const [name, unit, cost, price] of STARTER_PB) if (!have.has(name.toLowerCase())) { db.pricebook.push({ id: uid(), name, unit, cost, price }); n++; }
      save(); rerender(); toast(n ? `Added ${n} repair items — change the prices to yours` : 'Those items are already in your price book'); break;
    }
    case 'add-pb': db.pricebook.push({ id: uid(), name: '', unit: '', cost: 0, price: 0 }); save(); rerender(); $$('[data-pb][data-f="name"]').pop()?.focus(); break;
    case 'reset-bid': if (confirm('Clear this bid and start a new one?')) { db.bid = defaultBid(); save(); rerender(); } break;
    case 'bid-est': docFromBid('estimate'); break;
    case 'bid-inv': docFromBid('invoice'); break;
    case 'use-rate': S().laborBill = r2(hourly()); save(); renderBidResult(); toast(`Target rate set to ${money(hourly())}/hr`); break;
    case 'new-cust': custDialog(''); break;
    case 'pay': payDialog(d); break;
    case 'print': window.print(); break;
    case 'pdf': { const b = buildPDF(d); if (b) download(b, fileName(d)); break; }
    case 'share': { const b = buildPDF(d); if (b) await shareOrDownload(new File([b], fileName(d), { type: 'application/pdf' }), `${label(d)} ${d.number}`); break; }
    case 'email': {
      if (!c?.email) toast('Tip: add an email to this customer so it fills in automatically.');
      location.href = `mailto:${encodeURIComponent(c?.email || '')}?subject=${encodeURIComponent(`${label(d)} ${d.number} from ${S().bizName || ''}`.trim())}&body=${encodeURIComponent(shareText(d) + '\n\n(To attach the PDF, use Share PDF and pick your email app.)')}`;
      break;
    }
    case 'text': {
      if (!c?.phone) toast('Tip: add a mobile number to this customer so it fills in automatically.');
      location.href = `sms:${encodeURIComponent((c?.phone || '').replace(/[^\d+]/g, ''))}${isIOS ? '&' : '?'}body=${encodeURIComponent(shareText(d))}`;
      break;
    }
    case 'copy': try { await navigator.clipboard.writeText(shareText(d)); toast('Message copied — paste it anywhere'); } catch (er) { toast('Copy was blocked by the browser'); } break;
    case 'convert': convertToInvoice(d); break;
    case 'dup': { const n = newDoc(d.kind, { customerId: d.customerId, title: d.title, items: structuredClone(d.items), discount: d.discount, discountLabel: d.discountLabel, custParts: d.custParts, taxRate: d.taxRate, notes: d.notes, deposit: d.deposit }); location.hash = 'edit-' + n.id; break; }
    case 'del': if (confirm(`Delete ${d.number}? This cannot be undone.`)) { db.docs = db.docs.filter(x => x !== d); save(); location.hash = 'docs'; } break;
    case 'rm-logo': S().logo = ''; save(); rerender(); break;
    case 'backup': {
      const f = new File([JSON.stringify(db, null, 1)], `ehut-backup-${today()}.json`, { type: 'application/json' });
      await shareOrDownload(f, 'eHUT backup'); break;
    }
    case 'csv': {
      const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const rows = [['Number', 'Type', 'Date', 'Due', 'Customer', 'Job', 'Subtotal', 'Discount', 'Tax', 'Total', 'Paid', 'Balance', 'Status', 'Actual cost']];
      for (const x of db.docs) { const T = totals(x); rows.push([x.number, x.kind, x.date, x.due, custName(x.customerId), x.title, T.sub, T.disc, T.tax, T.total, T.paid, T.balance, status(x), x.actualCost]); }
      await shareOrDownload(new File([rows.map(r => r.map(q).join(',')).join('\r\n')], `ehut-invoices-${today()}.csv`, { type: 'text/csv' }), 'eHUT invoices'); break;
    }
    case 'wipe': if (confirm('Erase ALL estimates, invoices, customers and settings on this device? Save a backup first.') && confirm('Are you sure? This cannot be undone.')) { localStorage.removeItem(KEY); db = structuredClone(DEFAULT); render(); } break;
  }
});

window.addEventListener('hashchange', render);
render();
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('service-worker.js').catch(() => {});
}
