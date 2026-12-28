/**
 * Import.gs — one-time import from another money app (Money Lover CSV).
 *
 * The CSV is converted outside the bot into one private file,
 * "moneta-import.json", which the owner puts in Google Drive. No personal
 * data is in this code. Run from the Apps Script editor, in this order:
 *
 *   importCheck()  reads the file and shows what will happen. Changes nothing.
 *   importRun()    builds two NEW spreadsheets from the template:
 *                    "MonetaBot History"  every old month, in Moneta's format
 *                    "MonetaBot Main …"   wallets, piutang, investments and
 *                                         the current month
 *                  Settings, users, categories and budgets are copied from
 *                  the sheet in use.
 *                  checks every balance, and only then switches the bot over.
 *                  If it stops halfway (6-minute limit), run it again.
 *   importUndo()   switches the bot back to the sheet from before.
 *
 * The sheet in use before is never changed or deleted.
 *
 * Old months are "Closed" in the Monthly Report, all linking to the one
 * History spreadsheet, so /report october 2025 works like a normal archive.
 */

const IMPORT_FILE = 'moneta-import.json';
const IMPORT_STATE = 'IMPORT_STATE'; // Script Property: { oldMainId, historyId, historyDone, mainId, done }

/** Shows what importRun would do. Changes nothing. */
function importCheck() {
  headerCacheOff_ = true;
  const data = importData_();
  const problems = importProblems_(data).concat(importSheetProblems_());
  importSummary_(data).forEach(function (l) { console.log(l); });
  if (openMainSheet_() !== null) {
    console.log('The bot uses this sheet now: ' + openMainSheet_().getName() + ' ' + openMainSheet_().getUrl());
    console.log('Your categories are kept: ' + loadCategories_(openMainSheet_()).map(function (c) {
      return c.name + (c.budget ? ' (budget ' + formatRp_(c.budget) + ')' : '');
    }).join(', '));
    console.log('Categories that will be added: ' + (importNewCategories_(data, openMainSheet_()).map(function (c) { return c['Category']; }).join(', ') || 'none'));
  }
  problems.forEach(function (p) { console.log('PROBLEM: ' + p); });
  console.log(problems.length ? 'FAIL: fix the problems above first. Nothing was changed.'
    : 'PASS: the file is fine. Next: run importRun. Nothing was changed yet.');
}

function importRun() {
  headerCacheOff_ = true; // two spreadsheets with the same tab names
  const data = importData_();
  const state = importState_();
  if (state.done) throw new Error('The import is already done. To go back to the old sheet, run importUndo.');
  const problems = importProblems_(data).concat(importSheetProblems_());
  if (problems.length) throw new Error('Nothing was changed. ' + problems.join(' '));
  if (!state.oldMainId) { state.oldMainId = requireProp_(PROP.MAIN_SHEET_ID); saveImportState_(state); }
  const old = SpreadsheetApp.openById(state.oldMainId);

  if (!state.historyDone) {
    const history = importCopy_(state, 'historyId', 'MonetaBot History');
    fillImport_(history, data.history, data, old);
    checkImport_(history, data.history);
    state.historyDone = true;
    saveImportState_(state);
    console.log('1/2 History is ready: ' + history.getUrl());
  }
  const history = SpreadsheetApp.openById(state.historyId);

  const main = importCopy_(state, 'mainId', 'MonetaBot Main ' + data.name);
  fillImport_(main, data.main, data, old);
  fillClosedMonths_(main, history, data);
  setSettingValue_(main, 'Main Sheet ID', main.getId());
  formatUsdRows_(main);
  checkImport_(main, data.main);
  if (!validateSheet(main.getId()).ok) throw new Error('The new sheet is incomplete (see the log). The bot still uses the old sheet.');

  switchMainSheet_(main.getId());
  state.done = true;
  saveImportState_(state);
  console.log('2/2 Main sheet is ready: ' + main.getUrl());
  console.log('PASS: import finished. The bot now uses the new sheet. The old one ("' + old.getName() + '") was not changed.');
}

/** Back to the sheet from before the import. The imported spreadsheets stay in Drive (delete them yourself). */
function importUndo() {
  const state = importState_();
  if (!state.oldMainId) { console.log('Nothing to undo.'); return; }
  SpreadsheetApp.openById(state.oldMainId); // still there? (throws if not)
  switchMainSheet_(state.oldMainId);
  PropertiesService.getScriptProperties().deleteProperty(IMPORT_STATE);
  console.log('Done: the bot uses the old sheet again. Anything logged in the imported sheet stays only there. ' +
    'You can delete "MonetaBot History" and the imported main sheet in Drive before importing again.');
}

// ---------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------

function importData_() {
  const files = DriveApp.getFilesByName(IMPORT_FILE);
  const found = [];
  while (files.hasNext()) { const f = files.next(); if (!f.isTrashed()) found.push(f); }
  if (found.length === 0) throw new Error('"' + IMPORT_FILE + '" is not in your Google Drive. Upload it to the same Google account as the bot.');
  if (found.length > 1) throw new Error('There are ' + found.length + ' files called "' + IMPORT_FILE + '" in Drive. Keep only the newest one.');
  return JSON.parse(found[0].getBlob().getDataAsString('UTF-8'));
}

/** Problems inside the file itself (pure; tested by testImport). */
function importProblems_(data) {
  const out = [];
  if (!data || data.version !== 1 || !data.main || !data.history) return ['The import file has the wrong format.'];
  [['History', data.history], ['Main', data.main]].forEach(function (x) {
    const part = x[1];
    const wallets = {};
    part.wallets.forEach(function (w) { wallets[w['Wallet']] = w; });
    const cats = {};
    data.categories.forEach(function (c) { cats[c['Category']] = true; });
    const rows = importRows_(part);
    const bad = rows.filter(function (r) {
      return !(r['Date'] instanceof Date) || isNaN(r['Date']) || !(r['Amount'] > 0) || Math.round(r['Amount']) !== r['Amount'] ||
        !wallets[r['Wallet']] || (r['Direction'] === 'Transfer' && !wallets[r['To Wallet']]) ||
        LISTS.TRX_TYPES.indexOf(r['Type']) === -1 || LISTS.DIRECTIONS.indexOf(r['Direction']) === -1 ||
        (r['Category'] && !cats[r['Category']]);
    });
    if (bad.length) out.push(x[0] + ': ' + bad.length + ' bad rows, first: ' + bad[0]['Trx ID'] + '.');
    part.wallets.forEach(function (w) {
      if (walletKind_(w['Wallet Type'])) return;
      const end = importBalance_(w, rows);
      if (end !== part.balances[w['Wallet']]) out.push(x[0] + ': ' + w['Wallet'] + ' ends at ' + end + ', expected ' + part.balances[w['Wallet']] + '.');
    });
  });
  const start = importDate_(data.start);
  if (importRows_(data.history).some(function (r) { return r['Date'] >= start; })) out.push('History has rows from the current month.');
  if (importRows_(data.main).some(function (r) { return r['Date'] < start; })) out.push('Main has rows from an old month.');
  return out;
}

/** Problems with the template or the sheet in use. */
function importSheetProblems_() {
  const out = [];
  [['template', PROP.TEMPLATE_ID], ['main sheet', PROP.MAIN_SHEET_ID]].forEach(function (x) {
    const id = getProp_(x[1]);
    if (id === null) out.push('There is no ' + x[0] + ' (' + x[1] + ' is not set).');
    else if (!validateSheet(id).ok) out.push('The ' + x[0] + ' needs an update: run upgradeSheets first.');
  });
  return out;
}

/** 'yyyy-mm-dd' → that day at 12:00 (withTime) or 00:00. */
function importDate_(s, withTime) {
  const m = String(s).match(/^(\d{4})-(\d\d)-(\d\d)$/);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), withTime ? 12 : 0) : new Date(NaN);
}

/** The compact rows of the file (part.columns + part.trx) as { header: value }. */
function importRows_(part) {
  return part.trx.map(function (v) {
    const o = {};
    part.columns.forEach(function (h, i) { o[h] = v[i]; });
    o['Date'] = importDate_(o['Date'], true);
    return o;
  });
}

function importBalance_(wallet, rows) {
  return rows.reduce(function (s, r) {
    return s + walletEffect_({ 'amount': r['Amount'], 'direction': r['Direction'], 'wallet': r['Wallet'], 'to wallet': r['To Wallet'] }, wallet['Wallet']);
  }, Number(wallet['Opening Balance']) || 0);
}

/** 'yyyy-mm-dd' texts of a row become dates. */
function importObject_(o) {
  const out = {};
  Object.keys(o).forEach(function (k) { out[k] = /^\d{4}-\d\d-\d\d$/.test(String(o[k])) ? importDate_(o[k]) : o[k]; });
  return out;
}

function importSummary_(data) {
  const L = ['History: ' + data.history.trx.length + ' rows before ' + data.start, 'Main: ' + data.main.trx.length + ' rows from ' + data.start];
  data.main.wallets.forEach(function (w) {
    if (!walletKind_(w['Wallet Type'])) L.push('  ' + w['Wallet'] + ' ' + formatRp_(data.main.balances[w['Wallet']]));
  });
  data.main.debts.forEach(function (d) { L.push('  ' + d['Type'] + ' ' + d['Name'] + ' left ' + formatRp_(data.main.remaining[d['Debt ID']])); });
  data.main.investments.forEach(function (x) { L.push('  ' + x['Asset Name'] + ' ' + formatNumId_(x['Quantity'], 8) + ' ' + x['Unit'] + ', cost ' + formatRp_(x['Acquisition Cost'])); });
  return L;
}

// ---------------------------------------------------------------------------
// Building the new spreadsheets
// ---------------------------------------------------------------------------

function importState_() {
  return JSON.parse(getProp_(IMPORT_STATE) || '{}');
}

function saveImportState_(state) {
  PropertiesService.getScriptProperties().setProperty(IMPORT_STATE, JSON.stringify(state));
}

function switchMainSheet_(id) {
  PropertiesService.getScriptProperties().setProperty(PROP.MAIN_SHEET_ID, id);
  mainSheetCache_ = null;
  clearConfigCache();
}

/** A fresh copy of the template. A half-filled copy from an earlier try of this import goes to the trash. */
function importCopy_(state, key, name) {
  if (state[key]) {
    try { DriveApp.getFileById(state[key]).setTrashed(true); } catch (err) { console.log('The earlier try was already gone.'); }
  }
  const template = DriveApp.getFileById(requireProp_(PROP.TEMPLATE_ID));
  const parents = template.getParents();
  const copy = template.makeCopy(name, parents.hasNext() ? parents.next() : DriveApp.getRootFolder());
  state[key] = copy.getId();
  saveImportState_(state);
  return SpreadsheetApp.openById(copy.getId());
}

/** Empties the typed columns `headers` (all typed columns when not given) from row 2 down. */
function importClear_(sheet, headers) {
  const last = sheet.getLastRow();
  if (last < 2) return;
  const info = getHeaderInfo_(sheet);
  info.headers.forEach(function (h, i) {
    if (h === '' || info.formulas[i] !== '' || (headers && headers.indexOf(h) === -1)) return;
    sheet.getRange(2, i + 1, last - 1, 1).clearContent();
  });
}

function fillImport_(ss, part, data, old) {
  // Settings: your users, password and other settings from the sheet in use
  const settings = ss.getSheetByName(TAB.SETTINGS);
  const oldSettings = old.getSheetByName(TAB.SETTINGS);
  const users = ['Chat ID', 'Display Name', 'GoPay Name', 'Active'];
  const oldUsers = importTexts_(oldSettings, 'Display Name', users);
  importClear_(settings, users.map(function (h) { return h.toLowerCase(); }));
  writeRowsByHeaders_(settings, 2, oldUsers);
  importTexts_(oldSettings, 'Setting', ['Setting', 'Value']).forEach(function (s) { setSettingValue_(ss, s['Setting'], s['Value']); });
  Object.keys(data.settings).forEach(function (k) { setSettingValue_(ss, k, data.settings[k]); });
  [['Investment Categories', data.investmentCategories], ['Wallet Groups', []]].forEach(function (x) { // your lists + what the file needs
    const mine = importTexts_(oldSettings, x[0], [x[0]]).map(function (r) { return r[x[0]]; });
    const list = mine.concat(x[1].filter(function (n) { return mine.indexOf(n) === -1; }));
    importClear_(settings, [x[0].toLowerCase()]);
    writeRowsByHeaders_(settings, 2, list.map(function (n) { const o = {}; o[x[0]] = n; return o; }));
  });

  // Categories: yours from the sheet in use (budgets, keywords, default wallets), then the file's names that are missing.
  // History gets no budgets: old months would otherwise be compared with today's budgets in /report.
  const cats = ss.getSheetByName(TAB.CATEGORIES);
  const walletNames = part.wallets.map(function (w) { return w['Wallet']; });
  const mine = readTableByHeaders_(old.getSheetByName(TAB.CATEGORIES), 'Category').map(function (r) {
    return { 'Category': String(r['category']).trim(), 'Type': r['type'], 'Monthly Budget': part === data.main ? r['monthly budget'] : '',
      'Keywords': r['keywords'], 'Default Wallet': walletNames.indexOf(String(r['default wallet']).trim()) === -1 ? '' : r['default wallet'] };
  });
  importClear_(cats);
  writeRowsByHeaders_(cats, 2, mine.concat(importNewCategories_(data, old)));

  const wallets = ss.getSheetByName(TAB.WALLETS);
  importClear_(wallets);
  writeRowsByHeaders_(wallets, 2, part.wallets);

  const me = oldUsers.length ? oldUsers[0]['Display Name'] : 'Me';
  writeRowsByHeaders_(ss.getSheetByName(TAB.TRANSACTIONS), 2, importRows_(part).map(function (r) { r['Logged By'] = me; r['Input Source'] = 'Sheet'; return r; }));
  const put = function (tab, rows) { if (rows && rows.length) writeRowsByHeaders_(ss.getSheetByName(tab), 2, rows.map(importObject_)); };
  put(TAB.CONTACTS, part.contacts);
  put(TAB.DEBTS, part.debts);
  put(TAB.INVESTMENTS, part.investments);
  put(TAB.PRICES, part.prices);
  SpreadsheetApp.flush();
}

/** Categories of the file that the sheet in use doesn't have yet (names compared without upper/lower case). */
function importNewCategories_(data, old) {
  const have = readTableByHeaders_(old.getSheetByName(TAB.CATEGORIES), 'Category').map(function (r) { return String(r['category']).trim().toLowerCase(); });
  return data.categories.filter(function (c) { return have.indexOf(c['Category'].toLowerCase()) === -1; });
}

/** Chosen columns of a table as shown in the sheet (so a password like 0000 stays 0000). */
function importTexts_(sheet, keyHeader, headers) {
  const map = getHeaderMap_(sheet);
  const values = sheet.getRange(1, 1, sheet.getLastRow(), sheet.getLastColumn()).getDisplayValues();
  return values.slice(1).filter(function (v) { return String(v[map[keyHeader.toLowerCase()]]).trim() !== ''; }).map(function (v) {
    const o = {};
    headers.forEach(function (h) { o[h] = String(v[map[h.toLowerCase()]]).trim(); });
    return o;
  });
}

/** One Closed Monthly Report row per old month, linking to the History spreadsheet, plus its Category_History rows. */
function fillClosedMonths_(main, history, data) {
  const src = collectReportSource_(history);
  const link = history.getUrl();
  const now = new Date();
  const keys = unique_(src.trx.map(function (r) { return monthKey_(r['date'].getFullYear(), r['date'].getMonth()); }).sort(function (a, b) { return a - b; }));
  const rows = keys.map(function (key) {
    const ym = monthOfKey_(key);
    const v = reportRowValues_(buildReportData_(src, ym.year, ym.month, now), 'Closed', now, link, data.note);
    // Old investment values weren't recorded, so these stay empty instead of 0.
    ['Portfolio Value', 'Unrealized Gain', 'Realized Gain', 'Net Worth'].forEach(function (h) { v[h] = ''; });
    return v;
  });
  writeRowsByHeaders_(main.getSheetByName(TAB.REPORT), 2, rows);
  writeRowsByHeaders_(main.getSheetByName(TAB.CATEGORY_HISTORY), 2, importCategoryHistory_(src.trx, keys));
  SpreadsheetApp.flush();
}

/** Category_History rows of the old months (the Dashboard's category trends); pure, tested by testImport. */
function importCategoryHistory_(trx, keys) {
  return keys.reduce(function (out, key) {
    const ym = monthOfKey_(key);
    return out.concat(categoryTotals_(trx, new Date(ym.year, ym.month, 1), new Date(ym.year, ym.month + 1, 1)).map(function (c) {
      return { 'Month Key': key, 'Month': monthLabel_(ym.year, ym.month, false), 'Category': c.category, 'Type': c.type, 'Amount': c.amount };
    }));
  }, []);
}

/** Compares what the sheet itself calculates with the expected numbers; throws (before switching) when anything differs. */
function checkImport_(ss, part) {
  SpreadsheetApp.flush();
  const wrong = [];
  const same = function (name, actual, expected, tolerance) {
    if (Math.abs(actual - expected) > (tolerance || 0.5)) wrong.push(name + ': ' + actual + ' instead of ' + expected);
  };
  const t = trxCountAndSum_(ss);
  same('Number of rows', t.count, part.trx.length);
  same('Total of all rows', t.sum, part.trx.reduce(function (s, v) { return s + v[part.columns.indexOf('Amount')]; }, 0));
  const wallets = loadWallets_(ss);
  Object.keys(part.balances).forEach(function (name) {
    const w = findWallet_(wallets, name);
    if (w === null) wrong.push('Wallet ' + name + ' is missing');
    else same(name, w.balance, part.balances[name], walletKind_(w.kind) ? 5 : 0.5);
  });
  loadDebts_(ss).forEach(function (d) { same(d.id, d.remaining, part.remaining[d.id]); });
  if (wrong.length) throw new Error(ss.getName() + ' does not match, so the bot was NOT switched. Send this to Claude: ' + wrong.join('; '));
  console.log('PASS: ' + ss.getName() + ': ' + t.count + ' rows, ' + Object.keys(part.balances).length + ' wallet balances' +
    (part.debts && part.debts.length ? ', ' + part.debts.length + ' piutang' : '') + ' match.');
}
