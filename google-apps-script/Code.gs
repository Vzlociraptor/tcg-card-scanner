/**
 * TCG Card Scanner -> Google Sheets connector
 * (version 4: price updates; version 3 added storage boxes and deck-building columns; version 2 quantity and total).
 *
 * Paste this whole file into Extensions > Apps Script of your Google Sheet, then
 * Deploy > New deployment > Web app (Execute as: Me, Who has access: Anyone).
 * Copy the Web app URL into the scanner's Settings.
 * Updating an existing connector: paste over the old code, then
 * Deploy > Manage deployments > Edit (pencil) > Version: New version > Deploy. The URL stays the same.
 *
 * The SECRET below matches your scanner, so only your scanner can add rows and update prices.
 */
const SECRET = '__SCANNER_SECRET__';
const VERSION = 4;
const SHEET_NAME = 'Card Collection';
const HEADERS = [
  'Date Added', 'Box', 'Box ID', 'Game', 'Card Name', 'Set', 'Set Code', 'Card #', 'Rarity', 'Printing',
  'Condition', 'Language', 'Color Identity', 'Card Type', 'Subtype', 'Mana Value',
  'Quantity', 'Price (USD)', 'Total (USD)', 'Price When Added', 'Price Updated', 'TCGplayer Link', 'TCGplayer Product ID'
];
// Sheets made by version 1 named the price column differently.
const ALIASES = { 'Price (USD)': ['Market Price (USD)'] };
const HEADER_BG = '#eef2f7';
const MONEY = '$#,##0.00';
const DAY = 'yyyy-mm-dd';

function doPost(e) {
  let body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return reply({ ok: false, error: 'Bad request body' });
  }
  if (body.secret !== SECRET) {
    return reply({ ok: false, error: 'Secret does not match. Copy the script again from the scanner Settings and redeploy.' });
  }
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sheet = getSheet();
    const cols = columns(sheet);
    // The scanner sends "test" with these two as well: a connector that doesn't know them yet then only answers
    // with its version instead of adding an empty row.
    if (body.action === 'cards') return reply({ ok: true, version: VERSION, cards: listCards(sheet, cols) });
    if (body.action === 'prices') return reply(setPrices(sheet, cols, body.updates || []));
    if (body.test) {
      return reply({ ok: true, version: VERSION, message: 'Connected to "' + SpreadsheetApp.getActiveSpreadsheet().getName() + '" > ' + SHEET_NAME });
    }
    const r = body.row || {};
    const price = r.price === '' || r.price == null ? '' : Number(r.price);
    let qty = parseInt(r.quantity, 10);
    if (!(qty >= 1)) qty = 1;
    const mv = r.manaValue === '' || r.manaValue == null ? '' : Number(r.manaValue);
    const values = {
      'Date Added': new Date(),
      'Box': asText(r.box),
      'Box ID': asText(r.boxId),
      'Color Identity': text(r.colorIdentity),
      'Card Type': text(r.cardType),
      'Subtype': text(r.subtype),
      'Mana Value': isNaN(mv) ? '' : mv,
      'Game': text(r.gameLabel || r.game),
      'Card Name': text(r.name),
      'Set': text(r.set),
      'Set Code': text(r.setCode),
      'Card #': text(r.number),
      'Rarity': text(r.rarity),
      'Printing': text(r.printing),
      'Condition': text(r.condition),
      'Language': text(r.language),
      'Quantity': qty,
      'Price (USD)': isNaN(price) ? '' : price,
      'Total (USD)': '',
      'Price When Added': isNaN(price) ? '' : price,
      'Price Updated': '',
      'TCGplayer Link': text(r.url),
      'TCGplayer Product ID': text(r.productId)
    };
    const out = new Array(sheet.getLastColumn()).fill('');
    HEADERS.forEach(function (h) { out[cols[h] - 1] = values[h]; });
    sheet.appendRow(out);
    const row = sheet.getLastRow();
    sheet.getRange(row, cols['Date Added']).setNumberFormat('yyyy-mm-dd hh:mm');
    sheet.getRange(row, cols['Price (USD)']).setNumberFormat(MONEY);
    sheet.getRange(row, cols['Price When Added']).setNumberFormat(MONEY);
    sheet.getRange(row, cols['Total (USD)']).setFormulaR1C1(totalFormula(cols)).setNumberFormat(MONEY);
    return reply({ ok: true, row: row, version: VERSION });
  } finally {
    lock.releaseLock();
  }
}

function doGet() {
  return reply({ ok: true, version: VERSION, message: 'TCG Card Scanner connector is running.' });
}

function getSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) sheet = ss.insertSheet(SHEET_NAME);
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold').setBackground(HEADER_BG);
    sheet.setFrozenRows(1);
    sheet.setColumnWidth(HEADERS.indexOf('Card Name') + 1, 220);
    sheet.setColumnWidth(HEADERS.indexOf('Set') + 1, 220);
  }
  return sheet;
}

// Every card in the sheet, with its row number, so the scanner can look up today's prices.
function listCards(sheet, cols) {
  const n = sheet.getLastRow() - 1;
  if (n < 1) return [];
  const range = sheet.getRange(2, 1, n, sheet.getLastColumn());
  const values = range.getValues();
  const shown = range.getDisplayValues();
  const formulas = sheet.getRange(2, cols['Price (USD)'], n, 1).getFormulas();
  return values.map(function (v, i) {
    const s = function (h) { return String(shown[i][cols[h] - 1]).trim(); };
    const qty = v[cols['Quantity'] - 1];
    return {
      row: i + 2, name: s('Card Name'), set: s('Set'), setCode: s('Set Code'), number: s('Card #'), boxId: s('Box ID'),
      printing: s('Printing'), condition: s('Condition'), language: s('Language'),
      productId: String(v[cols['TCGplayer Product ID'] - 1]).replace(/\D/g, ''),
      quantity: qty === '' ? 1 : Number(qty) || 0,
      price: amount(v[cols['Price (USD)'] - 1]),
      formula: formulas[i][0] !== ''  // the user's own calculation: never overwritten
    };
  }).filter(function (c) { return c.name || c.productId; });
}

// Writes new prices. A row is only changed if it still holds the same card at the same price as when the scanner
// read it, because rows can be sorted, edited or deleted in the meantime.
function setPrices(sheet, cols, updates) {
  const cards = {};
  listCards(sheet, cols).forEach(function (c) { cards[c.row] = c; });
  const missed = [];
  const todo = updates.filter(function (u) {
    const c = cards[u.row];
    const same = c && !c.formula && typeof u.price === 'number' && u.price >= 0 && c.productId === u.productId &&
      c.printing === u.printing && c.condition === u.condition && c.price === u.old;
    if (!same) missed.push(u.row);
    return same;
  }).sort(function (a, b) { return a.row - b.row; });
  if (!todo.length) return { ok: true, version: VERSION, updated: 0, missed: missed };
  const all = function (h) { return sheet.getRange(1, cols[h], sheet.getLastRow(), 1).getValues(); };
  const first = all('Price When Added');
  const last = all('Price Updated');
  const today = new Date();
  for (let i = 0; i < todo.length;) {
    let end = i + 1; // neighboring rows are written together, which is much faster
    while (end < todo.length && todo[end].row === todo[end - 1].row + 1) end++;
    const part = todo.slice(i, end);
    const column = function (h) { return sheet.getRange(part[0].row, cols[h], part.length, 1); };
    column('Price When Added').setNumberFormat(MONEY).setValues(part.map(function (u) {
      const was = first[u.row - 1][0];
      return [was === '' && last[u.row - 1][0] === '' ? u.old : was]; // rows typed in by hand don't have one yet
    }));
    column('Price (USD)').setNumberFormat(MONEY).setValues(part.map(function (u) { return [u.price]; }));
    column('Price Updated').setNumberFormat(DAY).setValues(part.map(function () { return [today]; }));
    i = end;
  }
  return { ok: true, version: VERSION, updated: todo.length, missed: missed };
}

// A price as a number, or '' if there is none. Prices typed as text ("$1.50") count too.
function amount(v) {
  if (typeof v === 'number') return v;
  const s = String(v).replace(/[$,\s]/g, '');
  return s === '' || isNaN(s) ? '' : Number(s);
}

// Finds each column by its header (1-based). Columns missing from an older sheet are inserted next to
// the column they follow, so existing rows stay lined up; existing cards get Quantity 1 and a Total, and the price
// they have now as Price When Added.
// New Box / card-detail columns stay blank for cards added before they existed.
function columns(sheet) {
  let head = readHead(sheet);
  const cols = {};
  const added = {};
  HEADERS.forEach(function (h, k) {
    let i = findHeader(head, h);
    if (i < 0) {
      const prev = k > 0 ? findHeader(head, HEADERS[k - 1]) + 1 : 0;
      if (prev) sheet.insertColumnAfter(prev); else sheet.insertColumnBefore(1);
      sheet.getRange(1, prev + 1).setValue(h).setFontWeight('bold').setBackground(HEADER_BG);
      head = readHead(sheet);
      i = prev;
      added[h] = true;
    }
  });
  HEADERS.forEach(function (h) { cols[h] = findHeader(head, h) + 1; });
  const dataRows = sheet.getLastRow() - 1;
  if (dataRows > 0) {
    if (added['Quantity']) {
      const ones = [];
      for (let n = 0; n < dataRows; n++) ones.push([1]);
      sheet.getRange(2, cols['Quantity'], dataRows, 1).setNumberFormat('0').setValues(ones);
    }
    if (added['Total (USD)']) {
      sheet.getRange(2, cols['Total (USD)'], dataRows, 1).setFormulaR1C1(totalFormula(cols)).setNumberFormat(MONEY);
    }
    if (added['Price When Added']) {
      const prices = sheet.getRange(2, cols['Price (USD)'], dataRows, 1).getValues();
      sheet.getRange(2, cols['Price When Added'], dataRows, 1).setNumberFormat(MONEY).setValues(prices);
    }
    if (added['Price Updated']) sheet.getRange(2, cols['Price Updated'], dataRows, 1).setNumberFormat(DAY);
  }
  return cols;
}

function readHead(sheet) {
  const width = Math.max(sheet.getLastColumn(), 1);
  return sheet.getRange(1, 1, 1, width).getValues()[0].map(function (v) { return String(v).trim(); });
}

function findHeader(head, h) {
  const names = [h].concat(ALIASES[h] || []);
  for (let n = 0; n < names.length; n++) {
    const i = head.indexOf(names[n]);
    if (i >= 0) return i;
  }
  return -1;
}

// Total = Quantity x Price, blank when there is no price. A blank quantity counts as 1.
function totalFormula(cols) {
  const q = 'RC' + cols['Quantity'];
  const p = 'RC' + cols['Price (USD)'];
  return '=IF(' + p + '="","",IF(' + q + '="",1,' + q + ')*' + p + ')';
}

// Keep card text from being treated as a formula (e.g. a name starting with "=") or a date (card number 5/12).
function text(v) {
  const s = v == null ? '' : String(v);
  return /^[=+\-@]|^\d+\/\d+$/.test(s) ? "'" + s : s;
}

// Always stored as text, so a box called "001" or an ID like "12-0001" isn't turned into a number or date.
// (The leading apostrophe is hidden by Sheets.)
function asText(v) {
  const s = v == null ? '' : String(v);
  return s === '' ? '' : "'" + s;
}

function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
