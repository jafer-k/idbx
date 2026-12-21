/*!
 * idb-explorer.js — IndexedDB management & explorer module
 * ------------------------------------------------------------------
 * Generic client: works with any database the origin exposes.
 * The caller may optionally provide a known database name.
 *
 * Quick start (console):
 *   idb.connect('jebar2')             // if you know the name
 *   idb.listDatabases()               // discover all databases
 *   idb.ui({ container: document.body })  // picker + explorer
 *
 * Lucide icons (data-lucide) are rendered via window.lucide.createIcons()
 * if the script is loaded in the page.
 */
(function (global) {
  'use strict';

  /* ============ Utilities ============ */
  const isObj = (v) => v !== null && typeof v === 'object';
  const isPlainObj = (v) =>
    isObj(v) && !Array.isArray(v) && !(v instanceof Date) &&
    !(typeof Blob !== 'undefined' && v instanceof Blob) &&
    !(v instanceof ArrayBuffer) && !ArrayBuffer.isView(v) &&
    !(v instanceof Map) && !(v instanceof Set) && !(v instanceof RegExp);
    
    
  function escapeHtml(s) {
  var str = String(s);
  var out = '';
  for (var i = 0; i < str.length; i++) {
    var code = str.charCodeAt(i);
    if (code === 38) out += '&amp;'; // &
    else if (code === 60) out += '&lt;'; // <
    else if (code === 62) out += '&gt;'; // >
    else if (code === 34) out += '&quot;'; // "
    else if (code === 39) out += '&#39;'; // '
    else out += str.charAt(i);
  }
  return out;
}

  function debounce(fn, ms) {
    let t;
    return function (...args) {
      clearTimeout(t);
      t = setTimeout(() => fn.apply(this, args), ms);
    };
  }

  function refreshIcons() {
    if (global.lucide && typeof global.lucide.createIcons === 'function') {
      try { global.lucide.createIcons(); } catch (e) {}
    }
  }

  function formatValue(v, depth, seen, maxDepth) {
    depth = depth || 0; seen = seen || new WeakSet(); maxDepth = maxDepth || 6;
    if (v === null) return 'null';
    if (v === undefined) return 'undefined';
    const t = typeof v;
    if (t === 'string') return JSON.stringify(v);
    if (t === 'number' || t === 'boolean' || t === 'bigint') return String(v);
    if (t === 'symbol') return v.toString();
    if (t === 'function') return `[Function ${v.name || 'anonymous'}]`;
    if (v instanceof Date) return `Date(${isNaN(v.getTime()) ? 'Invalid' : v.toISOString()})`;
    if (v instanceof RegExp) return v.toString();
    if (typeof Blob !== 'undefined' && v instanceof Blob) return `Blob(${v.type || 'unknown'}, ${v.size} bytes)`;
    if (v instanceof ArrayBuffer) return `ArrayBuffer(${v.byteLength} bytes)`;
    if (ArrayBuffer.isView(v)) return `${v.constructor.name}(${v.byteLength} bytes)`;
    if (seen.has(v)) return '[Circular]';
    if (depth > maxDepth) return '…';
    seen.add(v);
    if (v instanceof Map) {
      const parts = []; let i = 0;
      for (const [k, val] of v) {
        if (i++ > 50) { parts.push(`… +${v.size - 50} more`); break; }
        parts.push(`${formatValue(k, depth + 1, seen, maxDepth)} => ${formatValue(val, depth + 1, seen, maxDepth)}`);
      }
      return `Map(${v.size}) { ${parts.join(', ')} }`;
    }
    if (v instanceof Set) {
      const parts = []; let i = 0;
      for (const val of v) {
        if (i++ > 50) { parts.push(`… +${v.size - 50} more`); break; }
        parts.push(formatValue(val, depth + 1, seen, maxDepth));
      }
      return `Set(${v.size}) { ${parts.join(', ')} }`;
    }
    if (Array.isArray(v)) {
      const parts = v.slice(0, 50).map((x) => formatValue(x, depth + 1, seen, maxDepth));
      if (v.length > 50) parts.push(`… +${v.length - 50} more`);
      return '[' + parts.join(', ') + ']';
    }
    const keys = Object.keys(v);
    const parts = keys.slice(0, 50).map((k) => {
      const name = /^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k);
      return `${name}: ${formatValue(v[k], depth + 1, seen, maxDepth)}`;
    });
    if (keys.length > 50) parts.push(`… +${keys.length - 50} more`);
    return '{ ' + parts.join(', ') + ' }';
  }

  function toPlain(v, seen) {
    seen = seen || new WeakSet();
    if (v === null || v === undefined) return v;
    const t = typeof v;
    if (t === 'number') return Number.isFinite(v) ? v : String(v);
    if (t === 'string' || t === 'boolean') return v;
    if (t === 'bigint') return `${v}n`;
    if (t === 'function') return '[Function]';
    if (t === 'symbol') return String(v);
    if (v instanceof Date) return v.toISOString();
    if (v instanceof RegExp) return String(v);
    if (typeof Blob !== 'undefined' && v instanceof Blob) return { __type: 'Blob', size: v.size, mime: v.type };
    if (v instanceof ArrayBuffer) return { __type: 'ArrayBuffer', byteLength: v.byteLength };
    if (ArrayBuffer.isView(v)) return { __type: v.constructor.name, byteLength: v.byteLength };
    if (seen.has(v)) return '[Circular]';
    seen.add(v);
    if (v instanceof Map) return { __type: 'Map', entries: [...v.entries()].map(([k, val]) => [toPlain(k, seen), toPlain(val, seen)]) };
    if (v instanceof Set) return { __type: 'Set', values: [...v].map((x) => toPlain(x, seen)) };
    if (Array.isArray(v)) return v.map((x) => toPlain(x, seen));
    const out = {};
    for (const k of Object.keys(v)) out[k] = toPlain(v[k], seen);
    return out;
  }

  function safeStringify(v) {
    try { return JSON.stringify(toPlain(v)); } catch (e) { return String(v); }
  }

  function preview(v, max) {
    max = max || 80;
    const s = formatValue(v);
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  }
  
  /* ============ Size estimation ============ */
const _byteEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function approxStringBytes(s) {
  return _byteEncoder ? _byteEncoder.encode(s).length : s.length;
}

function approxValueBytes(v, seen) {
  if (v === null || v === undefined) return 0;
  const t = typeof v;
  if (t === 'string') return approxStringBytes(v);
  if (t === 'number') return 8;
  if (t === 'boolean') return 1;
  if (t === 'bigint') return 8;
  if (t === 'symbol') return 8;
  if (t === 'function') return 0;
  if (v instanceof Date) return 8;
  if (v instanceof RegExp) return 8;
  if (typeof Blob !== 'undefined' && v instanceof Blob) return v.size || 0;
  if (v instanceof ArrayBuffer) return v.byteLength;
  if (ArrayBuffer.isView(v)) return v.byteLength;
  
  seen = seen || new WeakSet();
  if (seen.has(v)) return 0;
  seen.add(v);
  
  if (Array.isArray(v)) {
    let s = 8;
    for (let i = 0; i < v.length; i++) s += approxValueBytes(v[i], seen);
    return s;
  }
  if (v instanceof Map) {
    let s = 16;
    for (const [k, val] of v) {
      s += approxValueBytes(k, seen) + approxValueBytes(val, seen);
    }
    return s;
  }
  if (v instanceof Set) {
    let s = 16;
    for (const val of v) s += approxValueBytes(val, seen);
    return s;
  }
  if (t === 'object') {
    let s = 8;
    const keys = Object.keys(v);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      s += approxStringBytes(k) + 1 + approxValueBytes(v[k], seen);
    }
    return s;
  }
  return 0;
}

function formatBytes(n) {
  if (!n || n < 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

  function toTableRow(rec) {
    const row = { __key: preview(rec.key, 60) };
    const kStr = preview(rec.key, 60);
    const pkStr = preview(rec.primaryKey, 60);
    if (kStr !== pkStr) row.__pk = pkStr;
    if (isPlainObj(rec.value)) {
      for (const k of Object.keys(rec.value)) row[k] = preview(rec.value[k], 60);
    } else {
      row.__value = preview(rec.value, 140);
    }
    return row;
  }

  /* ============ IDB promise wrappers ============ */
  function reqProm(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  function txProm(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Transaction error'));
      tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
  }
  function openDB(name, version, onUpgrade) {
    return new Promise((resolve, reject) => {
      let req;
      try { req = version == null ? indexedDB.open(name) : indexedDB.open(name, version); }
      catch (e) { return reject(e); }
      req.onupgradeneeded = (ev) => {
        if (typeof onUpgrade === 'function') onUpgrade(req.result, req.transaction, ev);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error(`Opening "${name}" is blocked. Close other tabs using this DB.`));
    });
  }
  function openExistingDB(name) {
    return new Promise((resolve, reject) => {
      let created = false;
      const req = indexedDB.open(name);
      req.onupgradeneeded = () => { created = true; try { req.transaction.abort(); } catch (e) {} };
      req.onsuccess = () => {
        if (created) { try { req.result.close(); } catch (e) {} reject(new Error(`Database "${name}" does not exist.`)); }
        else resolve(req.result);
      };
      req.onerror = () => { created ? reject(new Error(`Database "${name}" does not exist.`)) : reject(req.error); };
      req.onblocked = () => reject(new Error(`Opening "${name}" is blocked.`));
    });
  }

  /* ============ IDBExplorer class ============ */
  class IDBExplorer {
    /**
     * @param {string|null} [dbName] Optional database name.
     *   Omit to let the caller / UI pick any available database.
     */
    constructor(dbName) {
      this.dbName = dbName || null;
      this.db = null;
      this._ui = null;
    }

    /** List every database this origin can open. Returns null if unsupported. */
    static async listDatabases() {
      if (typeof indexedDB.databases !== 'function') return null;
      try {
        const dbs = await indexedDB.databases();
        return Array.isArray(dbs) ? dbs : [];
      } catch (e) {
        return null;
      }
    }

    /**
     * Open a database. If `name` is supplied it becomes the current target;
     * otherwise the previously-set `this.dbName` is used.
     */
    async connect(name) {
      if (name !== undefined && name !== null && name !== '') {
        if (this.dbName && name !== this.dbName) this.close();
        this.dbName = name;
      }
      if (!this.dbName) {
        throw new Error('No database selected. Provide a name: connect("dbName") or set this.dbName.');
      }
      if (this.db) return this.db;
      const db = await openExistingDB(this.dbName);
      db.onversionchange = () => { try { db.close(); } catch (e) {} this.db = null; };
      this.db = db;
      return db;
    }

    /** Switch to a different database (closes the current one). */
    async switchTo(name) {
      if (!name) throw new Error('Database name required');
      this.close();
      this.dbName = name;
      if (this._ui && this._ui.refresh) {
        await this._ui.refresh();
      } else {
        await this.connect();
      }
      return this.db;
    }

    /** Open or create `this.dbName`. Requires a name to be set first. */
    async openOrCreate(version) {
      if (!this.dbName) {
        throw new Error('No database name set. Set this.dbName, call connect(name), or use createDatabase(name).');
      }
      if (this.db) return this.db;
      const db = await openDB(this.dbName, version);
      db.onversionchange = () => { try { db.close(); } catch (e) {} this.db = null; };
      this.db = db;
      return db;
    }

    /**
     * Create a brand-new database with an initial store.
     * @param {string} name
     * @param {object} [options]
     *   version  {number}  default 1
     *   stores   {Array<{name, keyPath?, autoIncrement?, indexes?}>}
     *            default: [{ name: 'main', keyPath: null, autoIncrement: true }]
     */
    async createDatabase(name, options) {
      if (!name) throw new Error('Database name required');
      options = options || {};

      const existing = await IDBExplorer.listDatabases();
      if (existing && existing.some((d) => d.name === name)) {
        throw new Error(`Database "${name}" already exists.`);
      }

      if (this.dbName && name !== this.dbName) this.close();
      this.dbName = name;

      const stores = options.stores || [
        { name: 'main', keyPath: null, autoIncrement: true },
      ];

      const db = await openDB(name, options.version || 1, (d) => {
        for (const st of stores) {
          const os = d.createObjectStore(st.name, {
            keyPath: st.keyPath === undefined ? null : st.keyPath,
            autoIncrement: !!st.autoIncrement,
          });
          for (const idx of (st.indexes || [])) {
            os.createIndex(idx.name, idx.keyPath, {
              unique: !!idx.unique,
              multiEntry: !!idx.multiEntry,
            });
          }
        }
      });
      db.onversionchange = () => { try { db.close(); } catch (e) {} this.db = null; };
      this.db = db;
      return db;
    }

    close() {
      if (this.db) { try { this.db.close(); } catch (e) {} this.db = null; }
    }

    /* ---------------- schema ---------------- */
    async schema() {
      const db = await this.connect();
      const names = Array.from(db.objectStoreNames);
      const stores = [];
      if (names.length) {
        const tx = db.transaction(names, 'readonly');
        for (const name of names) {
          const store = tx.objectStore(name);
          stores.push({
            name, keyPath: store.keyPath, autoIncrement: store.autoIncrement,
            indexes: Array.from(store.indexNames).map((iName) => {
              const idx = store.index(iName);
              return { name: iName, keyPath: idx.keyPath, unique: idx.unique, multiEntry: idx.multiEntry };
            }),
          });
        }
      }
      return { name: db.name, version: db.version, stores };
    }
    async storeNames() {
      const db = await this.connect();
      return Array.from(db.objectStoreNames);
    }
    
    /**
 * Estimate the logical size (in bytes) of every record in a store.
 *
 * This is NOT the on-disk footprint. The browser adds B-tree page
 * allocation, index duplication, and write-journal overhead on top —
 * typically 1.5–3× the logical size for typical record shapes.
 *
 * @param {string} storeName
 * @returns {Promise<number>} estimated bytes
 */
async estimateStoreSize(storeName) {
  const db = await this.connect();
  const tx = db.transaction(storeName, 'readonly');
  const store = tx.objectStore(storeName);
  let total = 0;
  await new Promise((resolve, reject) => {
    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return resolve();
      total += approxValueBytes(cursor.key);
      total += approxValueBytes(cursor.value);
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
  return total;
}

    /* ---------------- reads ---------------- */
    async count(storeName, opts) {
      opts = opts || {};
      const db = await this.connect();
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const source = opts.index ? store.index(opts.index) : store;
      return reqProm(source.count(opts.range == null ? undefined : opts.range));
    }
    async get(storeName, key) {
      const db = await this.connect();
      const tx = db.transaction(storeName, 'readonly');
      return reqProm(tx.objectStore(storeName).get(key));
    }
    async getByIndex(storeName, indexName, key) {
      const db = await this.connect();
      const tx = db.transaction(storeName, 'readonly');
      return reqProm(tx.objectStore(storeName).index(indexName).get(key));
    }
    async getAllByIndex(storeName, indexName, key) {
      const db = await this.connect();
      const tx = db.transaction(storeName, 'readonly');
      return reqProm(tx.objectStore(storeName).index(indexName).getAll(key));
    }

    async scan(storeName, opts) {
      opts = opts || {};
      const { index = null, range = null, direction = 'next', limit = Infinity, offset = 0, filter = null } = opts;
      const db = await this.connect();
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const source = index ? store.index(index) : store;
      const results = [];
      await new Promise((resolve, reject) => {
        const req = source.openCursor(range || null, direction);
        let advanced = false;
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return resolve();
          if (!advanced && offset > 0) { advanced = true; try { cursor.advance(offset); } catch (e) { return reject(e); } return; }
          advanced = true;
          const rec = { key: cursor.key, primaryKey: cursor.primaryKey, value: cursor.value };
          if (filter && !filter(rec.value, rec.key, rec)) return cursor.continue();
          results.push(rec);
          if (results.length >= limit) return resolve();
          cursor.continue();
        };
        req.onerror = () => reject(req.error);
      });
      return results;
    }

    /* ---------------- writes ---------------- */
    async put(storeName, value, key) {
      const db = await this.connect();
      const tx = db.transaction(storeName, 'readwrite');
      const os = tx.objectStore(storeName);
      const req = key === undefined ? os.put(value) : os.put(value, key);
      const result = await reqProm(req);
      await txProm(tx);
      return result;
    }
    async add(storeName, value, key) {
      const db = await this.connect();
      const tx = db.transaction(storeName, 'readwrite');
      const os = tx.objectStore(storeName);
      const req = key === undefined ? os.add(value) : os.add(value, key);
      const result = await reqProm(req);
      await txProm(tx);
      return result;
    }
    async del(storeName, key) {
      const db = await this.connect();
      const tx = db.transaction(storeName, 'readwrite');
      await reqProm(tx.objectStore(storeName).delete(key));
      await txProm(tx);
    }
    async clear(storeName) {
      const db = await this.connect();
      const tx = db.transaction(storeName, 'readwrite');
      await reqProm(tx.objectStore(storeName).clear());
      await txProm(tx);
    }

    /* ---------------- schema mutations ---------------- */
    async upgrade(mutator) {
      let version = 0;
      try { const db0 = await this.connect(); version = db0.version; } catch (e) { version = 0; }
      this.close();
      const db = await openDB(this.dbName, version + 1, (d, tx, ev) => mutator(d, tx, ev));
      db.onversionchange = () => { try { db.close(); } catch (e) {} this.db = null; };
      this.db = db;
      return db;
    }
    async createStore(name, options) {
      options = options || {};
      return this.upgrade((db) => {
        if (db.objectStoreNames.contains(name)) throw new Error(`Store "${name}" already exists.`);
        db.createObjectStore(name, {
          keyPath: options.keyPath === undefined ? null : options.keyPath,
          autoIncrement: !!options.autoIncrement,
        });
      });
    }
    async deleteStore(name) {
      return this.upgrade((db) => {
        if (!db.objectStoreNames.contains(name)) throw new Error(`Store "${name}" does not exist.`);
        db.deleteObjectStore(name);
      });
    }
    async createIndex(storeName, indexName, keyPath, options) {
      options = options || {};
      return this.upgrade((db, tx) => {
        tx.objectStore(storeName).createIndex(indexName, keyPath, {
          unique: !!options.unique, multiEntry: !!options.multiEntry,
        });
      });
    }
    async deleteIndex(storeName, indexName) {
      return this.upgrade((db, tx) => { tx.objectStore(storeName).deleteIndex(indexName); });
    }

    async deleteDatabase() {
      const name = this.dbName;
      if (!name) throw new Error('No database selected.');
      this.close();
      return new Promise((resolve, reject) => {
        const req = indexedDB.deleteDatabase(name);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error(`Deleting "${name}" is blocked.`));
      });
    }

    /* ---------------- console helpers ---------------- */
    async printSchema() {
      const s = await this.schema();
      console.group(`%c📦 IndexedDB "${s.name}" — v${s.version} — ${s.stores.length} store(s)`, 'font-weight:bold;font-size:13px');
      const rows = s.stores.map((st) => ({
        store: st.name,
        keyPath: st.keyPath === null ? '(none)' : Array.isArray(st.keyPath) ? '[' + st.keyPath.join(', ') + ']' : st.keyPath,
        autoIncrement: st.autoIncrement,
        indexes: st.indexes.length ? st.indexes.map((i) => `${i.name}${i.unique ? '*' : ''}`).join(', ') : '—',
      }));
      if (rows.length) console.table(rows); else console.log('(no object stores)');
      for (const st of s.stores) {
        if (st.indexes.length) {
          console.log(`Indexes of "${st.name}":`);
          console.table(st.indexes.map((i) => ({
            index: i.name,
            keyPath: Array.isArray(i.keyPath) ? i.keyPath.join(',') : i.keyPath,
            unique: i.unique, multiEntry: i.multiEntry,
          })));
        }
      }
      console.groupEnd();
      return s;
    }
    async printStore(storeName, opts) {
      opts = opts || {};
      const { limit = 50, offset = 0, index = null, range = null, direction = 'next', filter = null, expand = false } = opts;
      const total = await this.count(storeName, { index, range });
      const recs = await this.scan(storeName, { limit, offset, index, range, direction, filter });
      console.group(`%c🗂 ${storeName} — showing ${recs.length} of ${total}` + (offset ? ` (offset ${offset})` : '') + (index ? ` via index "${index}"` : ''), 'font-weight:bold');
      if (!recs.length) console.log('(no records)');
      else {
        console.table(recs.map(toTableRow));
        if (expand) recs.forEach((r, i) => console.log(`#${offset + i} key=${formatValue(r.key)} →`, r.value));
      }
      console.groupEnd();
      return recs;
    }
    async printAll(opts) {
      opts = opts || {};
      const s = await this.schema();
      for (const st of s.stores) await this.printStore(st.name, { limit: opts.limit || 20 });
    }

    /* ---------------- UI ---------------- */
    ui(opts) {
      opts = opts || {};
      if (typeof document === 'undefined') throw new Error('UI requires a DOM.');
      if (this._ui) { this._ui.root.style.display = 'flex'; refreshIcons(); return this._ui; }

      const self = this;
      const container = opts.container || document.body;

      const root = document.createElement('div');
      root.className = 'idbx-root';
      root.innerHTML = `
        <div class="idbx-head">
          <select class="idbx-select idbx-db-select" title="Select database"></select>
          <input class="idbx-input idbx-db-input" placeholder="Database name…" />
          <span class="idbx-dbname"></span>
          <div class="idbx-spacer"></div>
          <button class="idbx-btn" data-act="new-db" title="New database"><i data-lucide="database"></i><i data-lucide="plus"></i></button>
          <button class="idbx-btn" data-act="refresh" title="Refresh"><i data-lucide="refresh-cw"></i></button>
          <button class="idbx-btn" data-act="export" title="Export DB"><i data-lucide="download"></i></button>
        </div>
        <div class="idbx-body">
          <aside class="idbx-side"></aside>
          <div class="idbx-main">
            <div class="idbx-tools">
              <input class="idbx-input idbx-search" placeholder="Filter records…" />
              <select class="idbx-select idbx-index"></select>
              <label class="idbx-chk"><input type="checkbox" class="idbx-rev" /> desc</label>
              <div class="idbx-spacer"></div>
              <button class="idbx-btn" data-act="add" title="Add record"><i data-lucide="plus"></i></button>
              <button class="idbx-btn idbx-danger" data-act="clear" title="Clear store"><i data-lucide="trash-2"></i></button>
            </div>
            <div class="idbx-tablewrap"></div>
            <div class="idbx-foot">
              <button class="idbx-btn" data-act="prev" title="Previous page"><i data-lucide="chevron-left"></i></button>
              <span class="idbx-pageinfo"></span>
              <button class="idbx-btn" data-act="next" title="Next page"><i data-lucide="chevron-right"></i></button>
              <div class="idbx-spacer"></div>
              <span class="idbx-status"></span>
            </div>
          </div>
        </div>
        <div class="idbx-modal" hidden>
          <div class="idbx-modal-box">
            <div class="idbx-modal-head">
              <span class="idbx-modal-title"></span>
              <div class="idbx-spacer"></div>
              <button class="idbx-btn" data-act="modal-close" title="Close"><i data-lucide="x"></i></button>
            </div>
            <div class="idbx-modal-body"></div>
          </div>
        </div>
      `;
      container.appendChild(root);
      refreshIcons();

      const state = {
        schema: null, store: null, page: 0, pageSize: opts.pageSize || 50,
        filter: '', index: null, desc: false, total: 0, filteredTotal: 0, rows: [],
        dbList: null,
      };
      // const countEls = new Map();
      const countEls = new Map();
      const sizeEls = new Map();
      const sizeCache = new Map();
      let dbEpoch = 0;
      let sidebarStagger = true;
      
      
      const $ = (sel) => root.querySelector(sel);
      const setStatus = (t) => { $('.idbx-status').textContent = t; };
      
      /* ---- modal open/close with enter+exit animation ---- */
let modalToken = 0;

function openModal() {
  modalToken++;
  const modal = $('.idbx-modal');
  modal.classList.remove('idbx-closing');
  modal.hidden = false;
}

function closeModal() {
  const modal = $('.idbx-modal');
  if (modal.hidden) return;
  const token = ++modalToken;
  modal.classList.add('idbx-closing');
  const finish = () => {
    if (token !== modalToken) return;
    modal.classList.remove('idbx-closing');
    modal.hidden = true;
  };
  const onEnd = (ev) => {
    if (ev.target !== modal) return;
    modal.removeEventListener('animationend', onEnd);
    finish();
  };
  modal.addEventListener('animationend', onEnd);
  setTimeout(finish, 300);
}

      /* ---- database discovery ---- */
      async function refreshDbList() {
        const dbs = await IDBExplorer.listDatabases();
        state.dbList = dbs;
        const sel = $('.idbx-db-select');
        const input = $('.idbx-db-input');

        if (dbs === null) {
          // Browser can't enumerate databases — fall back to manual entry.
          sel.style.display = 'none';
          input.style.display = '';
          input.value = self.dbName || '';
          return;
        }

        sel.style.display = '';
        input.style.display = 'none';
        sel.innerHTML = '';

        if (!dbs.length) {
          const o = document.createElement('option');
          o.value = '';
          o.textContent = '(no databases)';
          sel.appendChild(o);
          return;
        }

        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = 'Select database…';
        sel.appendChild(placeholder);

        for (const db of dbs) {
          const o = document.createElement('option');
          o.value = db.name;
          o.textContent = db.version ? `${db.name} (v${db.version})` : db.name;
          sel.appendChild(o);
        }

        if (self.dbName) sel.value = self.dbName;
      }

      /* ---- select a database ---- */
      async function selectDatabase(name) {
        if (!name) return;
        try {
          setStatus('Opening ' + name + '…');
          await self.connect(name);
          dbEpoch++;
          sizeCache.clear();
          
          state.store = null;
          state.page = 0;
          state.filter = '';
          state.index = null;
          state.desc = false;
          $('.idbx-search').value = '';
          $('.idbx-rev').checked = false;
          
          sidebarStagger = true;
          await refreshSchema();
          setStatus('');
        } catch (e) {
          setStatus('Error: ' + e.message);
          $('.idbx-tablewrap').innerHTML =
            `<div class="idbx-empty">${escapeHtml(e.message)}</div>`;
        }
      }

      /* ---- schema / sidebar / table ---- */
      async function refreshSchema() {
        if (!self.dbName) {
          state.schema = null;
          $('.idbx-dbname').textContent = '';
          $('.idbx-side').innerHTML = '<div class="idbx-empty">No database</div>';
          $('.idbx-tablewrap').innerHTML =
            state.dbList && state.dbList.length
              ? '<div class="idbx-empty">Select a database from the dropdown above.</div>'
              : '<div class="idbx-empty">No databases yet. Click the new-database button in the header.</div>';
          renderFooter();
          return;
        }
        try {
          state.schema = await self.schema();
          $('.idbx-dbname').textContent = `v${state.schema.version}`;
          renderSidebar();
          if (state.store && state.schema.stores.some((s) => s.name === state.store)) {
            renderIndexSelect();
            await loadPage();
          } else if (state.schema.stores.length) {
            await selectStore(state.schema.stores[0].name);
          } else {
            state.store = null;
            renderTable();
            renderFooter();
          }
        } catch (e) {
          $('.idbx-side').innerHTML = `<div class="idbx-empty">${escapeHtml(e.message)}</div>`;
          $('.idbx-tablewrap').innerHTML = `<div class="idbx-empty">${escapeHtml(e.message)}</div>`;
          setStatus('Error: ' + e.message);
        }
      }

      function renderSidebarOLD() {
        const side = $('.idbx-side');
        side.innerHTML = '';
        countEls.clear();
        if (!state.schema) return;
        for (const st of state.schema.stores) {
          const btn = document.createElement('button');
          btn.className = 'idbx-store' + (st.name === state.store ? ' active' : '');
          btn.dataset.store = st.name;
          const nameEl = document.createElement('span');
          nameEl.className = 'idbx-store-name';
          nameEl.textContent = st.name;
          const countEl = document.createElement('span');
          countEl.className = 'idbx-store-count';
          countEl.textContent = '…';
          btn.append(nameEl, countEl);
          btn.onclick = () => selectStore(st.name);
          side.appendChild(btn);
          countEls.set(st.name, countEl);
        }
        for (const [name, el] of countEls) {
          self.count(name).then((n) => { el.textContent = n; }).catch(() => { el.textContent = '?'; });
        }
      }
      
      function renderSidebar() {
  const side = $('.idbx-side');
  side.innerHTML = '';
  countEls.clear();
  sizeEls.clear();
  if (!state.schema) return;
  const stagger = sidebarStagger;
  sidebarStagger = false;

let idx = 0;

  for (const st of state.schema.stores) {
    const btn = document.createElement('button');
    btn.className = 'idbx-store' + (st.name === state.store ? ' active' : '');
    
    if (stagger) {
  btn.classList.add('idbx-enter');
  btn.style.animationDelay = `${Math.min(idx * 20, 200)}ms`;
}
idx++;
    
    btn.dataset.store = st.name;
    btn.title = st.name;

    
    
    
    const nameEl = document.createElement('span');
    nameEl.className = 'idbx-store-name';
    nameEl.textContent = st.name;
    
    const metaEl = document.createElement('span');
    metaEl.className = 'idbx-store-meta';
    
    const countEl = document.createElement('span');
    countEl.className = 'idbx-store-count';
    countEl.textContent = '…';
    
    const sizeEl = document.createElement('span');
    sizeEl.className = 'idbx-store-size';
    sizeEl.textContent = '';
    
    metaEl.append(countEl, sizeEl);
    btn.append(nameEl, metaEl);
    btn.onclick = () => selectStore(st.name);
    side.appendChild(btn);
    
    countEls.set(st.name, countEl);
    sizeEls.set(st.name, sizeEl);
  }
  
  for (const [name, el] of countEls) {
    self.count(name).then((n) => { el.textContent = n; }).catch(() => { el.textContent = '?'; });
  }
  for (const [name] of sizeEls) {
    loadSize(name);
  }
}

function loadSize(name) {
  const el = sizeEls.get(name);
  if (!el) return;
  
  if (sizeCache.has(name)) {
    el.textContent = formatBytes(sizeCache.get(name));
    return;
  }
  
  el.textContent = '…';
  const epoch = dbEpoch;
  
  self.estimateStoreSize(name).then((bytes) => {
    if (epoch !== dbEpoch) return; // DB changed while scanning
    sizeCache.set(name, bytes);
    const current = sizeEls.get(name);
    if (current) current.textContent = formatBytes(bytes);
  }).catch(() => {
    const current = sizeEls.get(name);
    if (current) current.textContent = '';
  });
}

      async function selectStore(name) {
        state.store = name;
        state.page = 0;
        state.filter = '';
        state.index = null;
        state.desc = false;
        $('.idbx-search').value = '';
        $('.idbx-rev').checked = false;
        renderSidebar();
        renderIndexSelect();
        await loadPage();
      }

      function renderIndexSelect() {
        const sel = $('.idbx-index');
        sel.innerHTML = '';
        const opt0 = document.createElement('option');
        opt0.value = '';
        opt0.textContent = '(primary key)';
        sel.appendChild(opt0);
        const st = state.schema && state.schema.stores.find((s) => s.name === state.store);
        if (st) {
          for (const i of st.indexes) {
            const o = document.createElement('option');
            o.value = i.name;
            o.textContent = `index: ${i.name}`;
            sel.appendChild(o);
          }
        }
        sel.value = state.index || '';
      }

      async function loadPage() {
        if (!state.store) return;
        setStatus('Loading…');
        const dir = state.desc ? 'prev' : 'next';
        try {
          state.total = await self.count(state.store, { index: state.index || null });
          if (state.filter) {
            const all = await self.scan(state.store, { index: state.index || null, direction: dir, limit: 20000 });
            const f = state.filter.toLowerCase();
            const matched = all.filter((r) =>
              (safeStringify(r.value) + ' ' + preview(r.key)).toLowerCase().includes(f)
            );
            state.filteredTotal = matched.length;
            const start = state.page * state.pageSize;
            state.rows = matched.slice(start, start + state.pageSize);
          } else {
            state.rows = await self.scan(state.store, {
              index: state.index || null, direction: dir,
              offset: state.page * state.pageSize, limit: state.pageSize,
            });
          }
          renderTable();
          renderFooter();
          setStatus('');
        } catch (e) {
          setStatus('Error: ' + e.message);
          console.error(e);
        }
      }

      function renderTableOLD() {
        const wrap = $('.idbx-tablewrap');
        wrap.innerHTML = '';
        if (!state.rows.length) {
          wrap.innerHTML = '<div class="idbx-empty">No records</div>';
          return;
        }
        
        const valueKeys = new Set();
        let hasNonObject = false;
        for (const r of state.rows) {
          if (isPlainObj(r.value)) { for (const k of Object.keys(r.value)) valueKeys.add(k); }
          else hasNonObject = true;
        }
        const cols = ['__key'];
        if (hasNonObject) cols.push('__value');
        for (const k of valueKeys) cols.push(k);

        const table = document.createElement('table');
        table.className = 'idbx-table';
        const thead = document.createElement('thead');
        const trh = document.createElement('tr');
        for (const c of cols) {
          const th = document.createElement('th');
          th.textContent = c === '__key' ? 'key' : c === '__value' ? 'value' : c;
          trh.appendChild(th);
        }
        trh.appendChild(document.createElement('th'));
        thead.appendChild(trh);
        table.appendChild(thead);

        const tbody = document.createElement('tbody');
        for (const rec of state.rows) {
          const tr = document.createElement('tr');
          tr.className = 'idbx-row';

          const tdKey = document.createElement('td');
          tdKey.className = 'idbx-k';
          tdKey.textContent = preview(rec.key, 60);
          tr.appendChild(tdKey);

          for (const c of cols.slice(1)) {
            const td = document.createElement('td');
            let v;
            if (c === '__value') v = rec.value;
            else if (isPlainObj(rec.value)) v = rec.value[c];
            td.textContent = v === undefined ? '' : preview(v, 80);
            tr.appendChild(td);
          }

          const tdAct = document.createElement('td');
          tdAct.className = 'idbx-actions';

          const bView = document.createElement('button');
          bView.title = 'View';
          bView.innerHTML = '<i data-lucide="eye"></i>';
          bView.onclick = (e) => { e.stopPropagation(); openDetail(rec); };

          const bEdit = document.createElement('button');
          bEdit.title = 'Edit';
          bEdit.innerHTML = '<i data-lucide="pencil"></i>';
          bEdit.onclick = (e) => { e.stopPropagation(); openEditor(rec); };

          const bDel = document.createElement('button');
          bDel.title = 'Delete';
          bDel.innerHTML = '<i data-lucide="trash-2"></i>';
          bDel.onclick = async (e) => {
            e.stopPropagation();
            if (!confirm(`Delete record with key ${preview(rec.primaryKey)}?`)) return;
            try { await self.del(state.store, rec.primaryKey);
            sizeCache.delete(state.store);
            await loadPage(); renderSidebar(); }
            catch (err) { alert('Delete failed: ' + err.message); }
          };

          tdAct.append(bView, bEdit, bDel);
          tr.appendChild(tdAct);
          tr.onclick = () => openDetail(rec);
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        wrap.appendChild(table);
        refreshIcons();
      }
      
      function renderTable() {
        const wrap = $('.idbx-tablewrap');
        wrap.innerHTML = '';
        if (!state.rows.length) {
          wrap.innerHTML = '<div class="idbx-empty">No records</div>';
          return;
        }
        
        const valueKeys = new Set();
let hasNonObject = false;
for (const r of state.rows) {
  if (isPlainObj(r.value)) { for (const k of Object.keys(r.value)) valueKeys.add(k); }
  else hasNonObject = true;
}
const allKeys = Array.from(valueKeys);

// Pick: first field + one random other field.
const picked = [];
if (allKeys.length > 0) {
  picked.push(allKeys[0]);
  if (allKeys.length > 1) {
    const rest = allKeys.slice(1);
    picked.push(rest[Math.floor(Math.random() * rest.length)]);
  }
}

const cols = ['__key'];
if (hasNonObject) cols.push('__value');
for (const k of picked) cols.push(k);

        const table = document.createElement('table');
        table.className = 'idbx-table';
        const thead = document.createElement('thead');
        const trh = document.createElement('tr');
        for (const c of cols) {
          const th = document.createElement('th');
          th.textContent = c === '__key' ? 'key' : c === '__value' ? 'value' : c;
          trh.appendChild(th);
        }
        trh.appendChild(document.createElement('th'));
        thead.appendChild(trh);
        table.appendChild(thead);

        const tbody = document.createElement('tbody');
        for (const rec of state.rows) {
          //const tr = document.createElement('tr');
          //tr.className = 'idbx-row';
          
          const tr = document.createElement('tr');
          tr.className = 'idbx-row idbx-enter';

          const tdKey = document.createElement('td');
          tdKey.className = 'idbx-k';
          tdKey.textContent = preview(rec.key, 60);
          tr.appendChild(tdKey);

          for (const c of cols.slice(1)) {
            const td = document.createElement('td');
            let v;
            if (c === '__value') v = rec.value;
            else if (isPlainObj(rec.value)) v = rec.value[c];
            td.textContent = v === undefined ? '' : preview(v, 80);
            tr.appendChild(td);
          }

          const tdAct = document.createElement('td');
          tdAct.className = 'idbx-actions';

          const bView = document.createElement('button');
bView.className = 'idbx-act idbx-act-view';
bView.title = 'View';
bView.innerHTML = '<i data-lucide="eye"></i>';
bView.onclick = (e) => { e.stopPropagation(); openDetail(rec); };

const bEdit = document.createElement('button');
bEdit.className = 'idbx-act idbx-act-edit';
bEdit.title = 'Edit';
bEdit.innerHTML = '<i data-lucide="pencil"></i>';
bEdit.onclick = (e) => { e.stopPropagation(); openEditor(rec); };

const bDel = document.createElement('button');
bDel.className = 'idbx-act idbx-act-del';
bDel.title = 'Delete';
bDel.innerHTML = '<i data-lucide="trash-2"></i>';
bDel.onclick = async (e) => {
            e.stopPropagation();
            if (!confirm(`Delete record with key ${preview(rec.primaryKey)}?`)) return;
            try { await self.del(state.store, rec.primaryKey);
            sizeCache.delete(state.store);
            await loadPage(); renderSidebar(); }
            catch (err) { alert('Delete failed: ' + err.message); }
          };


          

          tdAct.append(bView, bEdit, bDel);
          tr.appendChild(tdAct);
          tr.onclick = () => openDetail(rec);
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        wrap.appendChild(table);
        refreshIcons();
      }

      function renderFooter() {
        const total = state.filter ? state.filteredTotal : state.total;
        const pages = Math.max(1, Math.ceil(total / state.pageSize));
        $('.idbx-pageinfo').textContent = state.store
          ? `${state.page + 1} / ${pages} · ${total}`
          : '';
        $('[data-act="prev"]').disabled = !state.store || state.page <= 0;
        $('[data-act="next"]').disabled = !state.store || state.page >= pages - 1;
      }

      /* ---- modals ---- */
      function openDetail(rec) {
        const modal = $('.idbx-modal');
        openModal();
        $('.idbx-modal-title').textContent = `Record @ ${preview(rec.primaryKey, 40)}`;
        const body = $('.idbx-modal-body');
        body.innerHTML = '';

        const pre = document.createElement('pre');
        pre.className = 'idbx-pre';
        pre.textContent =
          `key:        ${formatValue(rec.key)}\n` +
          `primaryKey: ${formatValue(rec.primaryKey)}\n\n` +
          formatValue(rec.value, 0, new WeakSet(), 10);
        body.appendChild(pre);

        const preJson = document.createElement('pre');
        preJson.className = 'idbx-pre';
        preJson.textContent = JSON.stringify(toPlain(rec.value), null, 2);
        body.appendChild(preJson);

        const actions = document.createElement('div');
        actions.className = 'idbx-modal-actions';

        const copyBtn = document.createElement('button');
        copyBtn.className = 'idbx-btn';
        copyBtn.innerHTML = '<i data-lucide="copy"></i> Copy JSON';
        copyBtn.onclick = async () => {
          try {
            await navigator.clipboard.writeText(preJson.textContent);
            copyBtn.innerHTML = '<i data-lucide="check"></i> Copied';
            refreshIcons();
            setTimeout(() => { copyBtn.innerHTML = '<i data-lucide="copy"></i> Copy JSON'; refreshIcons(); }, 1500);
          } catch (e) { copyBtn.textContent = 'Copy failed'; }
        };

        const editBtn = document.createElement('button');
        editBtn.className = 'idbx-btn idbx-primary';
        editBtn.innerHTML = '<i data-lucide="pencil"></i> Edit';
        editBtn.onclick = () => openEditor(rec);

        actions.append(copyBtn, editBtn);
        body.appendChild(actions);
        refreshIcons();
      }

      function openEditor(rec) {
        const st = state.schema && state.schema.stores.find((s) => s.name === state.store);
        const modal = $('.idbx-modal');
        openModal();
        $('.idbx-modal-title').textContent = rec ? 'Edit record' : 'Add record';
        const body = $('.idbx-modal-body');
        body.innerHTML = '';

        const ta = document.createElement('textarea');
        ta.className = 'idbx-ta';
        ta.spellcheck = false;
        ta.value = rec ? JSON.stringify(toPlain(rec.value), null, 2) : '{\n  \n}';
        body.appendChild(ta);

        const note = document.createElement('div');
        note.className = 'idbx-note';
        note.textContent = st && st.keyPath !== null
          ? `keyPath: ${Array.isArray(st.keyPath) ? st.keyPath.join('.') : st.keyPath} · autoIncrement: ${st.autoIncrement}`
          : `No keyPath · autoIncrement: ${st ? st.autoIncrement : '?'} — provide a key below if needed`;
        body.appendChild(note);

        let keyInput = null;
        if (!st || st.keyPath === null) {
          keyInput = document.createElement('input');
          keyInput.className = 'idbx-input';
          keyInput.style.width = '100%';
          keyInput.placeholder = 'key (plain text or JSON, e.g. 42 or "abc")';
          if (rec) keyInput.value = preview(rec.primaryKey, 300);
          body.appendChild(keyInput);
        }

        const actions = document.createElement('div');
        actions.className = 'idbx-modal-actions';

        const saveBtn = document.createElement('button');
        saveBtn.className = 'idbx-btn idbx-primary';
        saveBtn.innerHTML = '<i data-lucide="save"></i> Save';
        saveBtn.onclick = async () => {
          try {
            const value = JSON.parse(ta.value);
            let key;
            if (keyInput && keyInput.value.trim() !== '') {
              const raw = keyInput.value.trim();
              try { key = JSON.parse(raw); } catch (e) { key = raw; }
            }
            if (rec) await self.put(state.store, value, key);
            else await self.add(state.store, value, key);
            sizeCache.delete(state.store);
            
            closeModal();;
            await loadPage();
            renderSidebar();
          } catch (e) {
            alert('Save failed: ' + e.message);
          }
        };

        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'idbx-btn';
        cancelBtn.innerHTML = '<i data-lucide="x"></i> Cancel';
        cancelBtn.onclick = () => { closeModal();; };

        actions.append(saveBtn, cancelBtn);
        body.appendChild(actions);
        refreshIcons();
      }

      function openNewDbModal() {
        const modal = $('.idbx-modal');
        openModal();
        $('.idbx-modal-title').textContent = 'New database';
        const body = $('.idbx-modal-body');
        body.innerHTML = '';

        const nameInput = document.createElement('input');
        nameInput.className = 'idbx-input';
        nameInput.style.width = '100%';
        nameInput.style.marginBottom = '6px';
        nameInput.placeholder = 'Database name (e.g. myApp)';
        body.appendChild(nameInput);

        const storeInput = document.createElement('input');
        storeInput.className = 'idbx-input';
        storeInput.style.width = '100%';
        storeInput.style.marginBottom = '6px';
        storeInput.placeholder = 'Initial store name (default: main)';
        body.appendChild(storeInput);

        const note = document.createElement('div');
        note.className = 'idbx-note';
        note.textContent = 'A single object store will be created with an autoIncrement key. You can add more stores/indexes after via the console API.';
        body.appendChild(note);

        const actions = document.createElement('div');
        actions.className = 'idbx-modal-actions';

        const saveBtn = document.createElement('button');
        saveBtn.className = 'idbx-btn idbx-primary';
        saveBtn.innerHTML = '<i data-lucide="save"></i> Create';
        saveBtn.onclick = async () => {
          const name = nameInput.value.trim();
          const storeName = storeInput.value.trim() || 'main';
          if (!name) { alert('Name required'); return; }
          try {
            await self.createDatabase(name, {
              stores: [{ name: storeName, keyPath: null, autoIncrement: true }],
            });
            closeModal();;
            await refreshDbList();
            await refreshSchema();
          } catch (e) {
            alert('Create failed: ' + e.message);
          }
        };

        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'idbx-btn';
        cancelBtn.innerHTML = '<i data-lucide="x"></i> Cancel';
        cancelBtn.onclick = () => { closeModal();; };

        actions.append(saveBtn, cancelBtn);
        body.appendChild(actions);
        refreshIcons();
        nameInput.focus();
      }

      /* ---- export ---- */
      async function exportAll() {
        if (!self.dbName) return;
        setStatus('Exporting…');
        try {
          const s = await self.schema();
          const out = {
            name: s.name, version: s.version,
            exportedAt: new Date().toISOString(),
            stores: {},
          };
          for (const st of s.stores) {
            const recs = await self.scan(st.name, { limit: Infinity });
            out.stores[st.name] = recs.map((r) => ({ key: toPlain(r.key), value: toPlain(r.value) }));
          }
          const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = `${s.name}-${Date.now()}.json`;
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 2000);
          setStatus('Exported ✓');
        } catch (e) {
          setStatus('Export failed: ' + e.message);
        }
      }

      /* ---- events ---- */
      root.addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-act]');
        if (!btn) return;
        const act = btn.dataset.act;

        if (act === 'modal-close') { closeModal(); }
        else if (act === 'refresh') {
          self.close();
          dbEpoch++;
          sizeCache.clear();
          await refreshDbList();
          await refreshSchema();
        }
        else if (act === 'new-db') { openNewDbModal(); }
        else if (act === 'prev') { if (state.page > 0) { state.page--; await loadPage(); } }
        else if (act === 'next') { state.page++; await loadPage(); }
        else if (act === 'add') { if (state.store) openEditor(null); }
        else if (act === 'clear') {
          if (!state.store) return;
          if (!confirm(`Delete ALL records in "${state.store}"?`)) return;
          try {
            await self.clear(state.store);
            sizeCache.delete(state.store);
            await loadPage();
            renderSidebar();
          } catch (err) { alert('Clear failed: ' + err.message); }
        }
        else if (act === 'export') { await exportAll(); }
      });

      $('.idbx-db-select').addEventListener('change', async (e) => {
        const name = e.target.value;
        if (name) await selectDatabase(name);
      });

      $('.idbx-db-input').addEventListener('keydown', async (e) => {
        if (e.key === 'Enter') {
          const name = e.target.value.trim();
          if (name) await selectDatabase(name);
        }
      });

      $('.idbx-search').addEventListener('input', debounce((e) => {
        state.filter = e.target.value.trim();
        state.page = 0;
        loadPage();
      }, 250));

      $('.idbx-index').addEventListener('change', (e) => {
        state.index = e.target.value || null;
        state.page = 0;
        loadPage();
      });

      $('.idbx-rev').addEventListener('change', (e) => {
        state.desc = e.target.checked;
        state.page = 0;
        loadPage();
      });

      // Click on the overlay (outside the box) closes the modal.
      $('.idbx-modal').addEventListener('click', (e) => {
        if (e.target === $('.idbx-modal')) closeModal();
      });

      /* ---- API ---- */
      const api = {
        root,
        state,
        async refresh() {
          sidebarStagger = true;
          await refreshDbList();
          await refreshSchema();
        },
        selectDatabase,
        selectStore,
        close: () => { root.style.display = 'none'; },
        destroy: () => { self.close(); root.remove(); self._ui = null; },
      };
      this._ui = api;

      /* ---- boot ---- */
      (async () => {
        await refreshDbList();
        if (self.dbName) {
          // client pre-set a name — sync the selector and load it
          const sel = $('.idbx-db-select');
          if (sel.style.display !== 'none') sel.value = self.dbName;
          await refreshSchema();
        } else if (state.dbList && state.dbList.length === 1) {
          // auto-select the only database
          const only = state.dbList[0].name;
          const sel = $('.idbx-db-select');
          if (sel.style.display !== 'none') sel.value = only;
          await selectDatabase(only);
        } else {
          await refreshSchema(); // shows "select a database" empty state
        }
      })();

      return api;
    }

    /* ---------------- help ---------------- */
    help() {
      const lines = [
        'IDBExplorer — generic IndexedDB client',
        '',
        'Discovery:',
        '  await IDBExplorer.listDatabases()   [{name, version}, …] or null',
        '',
        'Connecting:',
        '  await idb.connect("dbName")         open a specific database',
        '  await idb.connect()                 reopen this.dbName',
        '  await idb.switchTo("dbName")        close current, open another',
        '  await idb.createDatabase("dbName", { stores: [{name, keyPath, autoIncrement, indexes}] })',
        '  idb.close()                         close the current connection',
        '',
        'Schema:',
        '  await idb.schema()                  full schema object',
        '  await idb.printSchema()             pretty console output',
        '  await idb.createStore(name, {keyPath, autoIncrement})',
        '  await idb.deleteStore(name)',
        '  await idb.createIndex(store, index, keyPath, {unique, multiEntry})',
        '  await idb.deleteIndex(store, index)',
        '',
        'Read:',
        '  await idb.count(store, {index, range})',
        '  await idb.get(store, key)',
        '  await idb.getByIndex(store, index, key)',
        '  await idb.scan(store, {index, range, direction, limit, offset, filter})',
        '  await idb.printStore(store, {limit, offset, index, direction, expand})',
        '  await idb.printAll()',
        '',
        'Write:',
        '  await idb.put(store, value[, key])',
        '  await idb.add(store, value[, key])',
        '  await idb.del(store, key)',
        '  await idb.clear(store)',
        '',
        'Database:',
        '  await idb.deleteDatabase()          delete this.dbName',
        '',
        'UI:',
        '  idb.ui({ container, pageSize })     open the visual explorer',
        '  idb.ui().refresh()                  reload DB list + schema',
        '  idb.ui().selectDatabase("name")     switch via API',
        '  idb.ui().destroy()                  remove the UI + close DB',
      ];
      console.log(lines.join('\n'));
      return lines.join('\n');
    }
  }

  /* ============ Export ============ */
  global.IDBExplorer = IDBExplorer;
  global.idb = new IDBExplorer();          // no name — client provides it
 // global.IDBExplorer.util = { formatValue, toPlain, safeStringify, preview, refreshIcons };
  
  global.IDBExplorer.util = { formatValue, toPlain, safeStringify, preview, refreshIcons, formatBytes, approxValueBytes };

})(typeof window !== 'undefined' ? window : globalThis);
