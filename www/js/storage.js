// Lưu trữ local: IndexedDB cho dữ liệu chính, localStorage cho trạng thái nhỏ
// Mỗi user (Google email hoặc 'guest') có namespace riêng, mỗi user có thể có nhiều SỔ.

(function () {
  const DB_VERSION = 8;
  // STORES = dữ liệu được đồng bộ / xuất file. 'snapshots' (bản chụp trên máy) KHÔNG nằm trong đây.
  const STORES = ['accounts', 'categories', 'transactions', 'reminders', 'meta', 'books', 'loans', 'budgets', 'goals', 'fuelLogs', 'maintenanceLogs', 'recurringRules'];
  const SNAP_STORE = 'snapshots';
  const MAX_SNAPSHOTS = 5;

  // Meta key chỉ thuộc riêng thiết bị này — không gộp/ghi đè từ Drive.
  const LOCAL_META_KEYS = ['lastSync', '_tombstones', '_syncRemoteRev'];
  // Dấu xoá (tombstone) giữ 180 ngày rồi dọn.
  const TOMBSTONE_TTL = 180 * 86400 * 1000;

  function dbName(userKey) {
    return 'qltien_' + (userKey || 'guest').replace(/[^a-zA-Z0-9_]/g, '_');
  }

  // Gộp keywords {brand, strong, weak} thành flat array để lưu DB
  // Tier info được giữ nguyên qua _tieredKeywords (matcher đọc field này)
  function collectKw(kw) {
    if (!kw) return [];
    return [...(kw.brand || []), ...(kw.strong || []), ...(kw.weak || [])];
  }

  // Giữ 1 kết nối IndexedDB cho mỗi user (trước đây mở kết nối mới mỗi lần đọc/ghi).
  const dbCache = {};
  function open(userKey) {
    const name = dbName(userKey);
    if (dbCache[name]) return dbCache[name];
    const p = new Promise((resolve, reject) => {
      const req = indexedDB.open(name, DB_VERSION);
      req.onupgradeneeded = e => {
        const db = e.target.result;
        [...STORES, SNAP_STORE].forEach(s => {
          if (!db.objectStoreNames.contains(s)) {
            db.createObjectStore(s, { keyPath: 'id' });
          }
        });
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { db.close(); delete dbCache[name]; };
        db.onclose = () => { delete dbCache[name]; };
        resolve(db);
      };
      req.onerror = () => { delete dbCache[name]; reject(req.error); };
    });
    dbCache[name] = p;
    return p;
  }

  async function tx(userKey, store, mode, fn) {
    const db = await open(userKey);
    return new Promise((resolve, reject) => {
      const t = db.transaction(store, mode);
      const s = t.objectStore(store);
      const result = fn(s);
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('IndexedDB transaction aborted'));
    });
  }

  function reqP(r) {
    return new Promise((resolve, reject) => {
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }

  function ts(x) {
    const v = x && x._updatedAt;
    if (!v) return 0;
    return typeof v === 'number' ? v : (Number(v) || Date.parse(v) || 0);
  }

  // Gộp 2 bộ dấu xoá: giữ thời điểm xoá muộn nhất, bỏ dấu quá hạn.
  function mergeTombstones(a, b) {
    const out = {};
    const cutoff = Date.now() - TOMBSTONE_TTL;
    for (const src of [a || {}, b || {}]) {
      for (const s of Object.keys(src)) {
        for (const id of Object.keys(src[s] || {})) {
          const t = Number(src[s][id]) || 0;
          if (t < cutoff) continue;
          out[s] = out[s] || {};
          if (!out[s][id] || out[s][id] < t) out[s][id] = t;
        }
      }
    }
    return out;
  }

  function tombstonesOf(data) {
    const rec = (data?.meta || []).find(m => m && m.id === '_tombstones');
    return (rec && rec.value) || {};
  }

  /**
   * Gộp dữ liệu trên máy (local) với bản trên Drive (remote) theo từng bản ghi.
   * - Bản ghi chỉ có 1 bên → giữ lại.
   * - Có cả 2 bên → giữ bản có _updatedAt mới hơn (bằng nhau → giữ local).
   * - Bản ghi có dấu xoá muộn hơn (hoặc bằng) lần sửa cuối → bị xoá.
   * Hàm thuần (không đụng DB) — trả về các thay đổi cần ghi xuống máy.
   */
  function computeMerge(local, remote) {
    const tomb = mergeTombstones(tombstonesOf(local), tombstonesOf(remote));
    const toWrite = {};      // store → [record từ remote cần ghi vào máy]
    const toDelete = {};     // store → [{id, at}] cần xoá khỏi máy
    let remoteChanged = false; // Drive thiếu/ cũ hơn so với kết quả gộp
    let localChanged = false;  // máy nhận thay đổi từ Drive
    const pulled = {};       // store → số bản ghi lấy về / xoá theo Drive

    for (const s of STORES) {
      const L = new Map(), R = new Map();
      for (const r of (local?.[s] || [])) if (r && r.id != null) L.set(r.id, r);
      for (const r of (remote?.[s] || [])) if (r && r.id != null) R.set(r.id, r);
      const ids = new Set([...L.keys(), ...R.keys()]);
      for (const id of ids) {
        if (s === 'meta' && LOCAL_META_KEYS.includes(id)) continue;
        const l = L.get(id), r = R.get(id);
        const winner = !l ? r : !r ? l : (ts(r) > ts(l) ? r : l);
        const deletedAt = tomb[s]?.[id] || 0;
        if (deletedAt && deletedAt >= ts(winner)) {
          if (l) { (toDelete[s] = toDelete[s] || []).push({ id, at: deletedAt }); localChanged = true; pulled[s] = (pulled[s] || 0) + 1; }
          if (r) remoteChanged = true;
          continue;
        }
        if (winner === r && (!l || ts(r) > ts(l))) {
          (toWrite[s] = toWrite[s] || []).push(r);
          localChanged = true;
          pulled[s] = (pulled[s] || 0) + 1;
        } else if (!r || ts(l) > ts(r)) {
          remoteChanged = true;
        }
      }
    }
    // Drive chưa có đủ dấu xoá của máy → cần cập nhật Drive
    const remoteTomb = tombstonesOf(remote);
    for (const s of Object.keys(tomb)) {
      for (const id of Object.keys(tomb[s])) {
        if ((remoteTomb[s]?.[id] || 0) < tomb[s][id]) { remoteChanged = true; break; }
      }
      if (remoteChanged) break;
    }
    return { toWrite, toDelete, tombstones: tomb, remoteChanged, localChanged, pulled };
  }

  // Chỉ có danh mục/ví mặc định, chưa có dữ liệu người dùng nhập?
  function isPristine(data) {
    const userStores = ['transactions', 'loans', 'goals', 'budgets', 'recurringRules', 'fuelLogs', 'maintenanceLogs', 'reminders'];
    if (userStores.some(s => (data?.[s] || []).length > 0)) return false;
    if ((data?.books || []).length > 1) return false;
    if ((data?.accounts || []).some(a => Number(a.balance) !== 0)) return false;
    return true;
  }

  function dirtyKey(user) { return 'qlt_dirty_' + user; }

  const Store = {
    currentUser: 'guest',

    setUser(key) {
      this.currentUser = key || 'guest';
      localStorage.setItem('qlt_user', this.currentUser);
    },

    loadUser() {
      this.currentUser = localStorage.getItem('qlt_user') || 'guest';
      return this.currentUser;
    },

    getCurrentBookId() {
      return localStorage.getItem('qlt_book_' + this.currentUser) || 'b_personal';
    },

    setCurrentBookId(id) {
      localStorage.setItem('qlt_book_' + this.currentUser, id);
    },

    async getAll(store) {
      return tx(this.currentUser, store, 'readonly', s => {
        return new Promise(resolve => {
          const out = [];
          s.openCursor().onsuccess = e => {
            const c = e.target.result;
            if (c) { out.push(c.value); c.continue(); } else resolve(out);
          };
        });
      }).then(p => p);
    },

    async get(store, id) {
      return tx(this.currentUser, store, 'readonly', s => {
        return new Promise(resolve => {
          const r = s.get(id);
          r.onsuccess = () => resolve(r.result);
        });
      }).then(p => p);
    },

    async put(store, obj) {
      if (!obj.id) obj.id = 'i_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
      obj._updatedAt = Date.now();
      if (store === 'accounts' && typeof obj.openingBalance !== 'number') {
        // Nhiều chỗ lưu lại ví từ bản sao cũ trong bộ nhớ (chưa có số dư mốc) → giữ mốc đang lưu,
        // nếu không "Kiểm tra số dư" mất mốc và không phát hiện được lệch.
        await tx(this.currentUser, store, 'readwrite', s => {
          const r = s.get(obj.id);
          r.onsuccess = () => {
            const cur = r.result;
            if (cur && typeof cur.openingBalance === 'number') {
              obj.openingBalance = cur.openingBalance;
              if (cur._openingSetAt) obj._openingSetAt = cur._openingSetAt;
            }
            s.put(obj);
          };
        });
      } else {
        await tx(this.currentUser, store, 'readwrite', s => s.put(obj));
      }
      if (!(store === 'meta' && LOCAL_META_KEYS.includes(obj.id))) this.markDirty();
      return obj;
    },

    // Xoá + ghi dấu xoá (tombstone) trong CÙNG 1 transaction, để khi đồng bộ
    // máy khác biết bản ghi này đã bị xoá (không "sống lại" từ Drive).
    async del(store, id) {
      if (store === 'meta') {
        await tx(this.currentUser, store, 'readwrite', s => s.delete(id));
        return;
      }
      const db = await open(this.currentUser);
      await new Promise((resolve, reject) => {
        const t = db.transaction([store, 'meta'], 'readwrite');
        t.objectStore(store).delete(id);
        const meta = t.objectStore('meta');
        const r = meta.get('_tombstones');
        r.onsuccess = () => {
          const rec = r.result || { id: '_tombstones', value: {} };
          rec.value = rec.value || {};
          rec.value[store] = rec.value[store] || {};
          rec.value[store][id] = Date.now();
          meta.put(rec);
        };
        t.oncomplete = () => resolve();
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error || new Error('aborted'));
      });
      this.markDirty();
    },

    async clear(store) {
      await tx(this.currentUser, store, 'readwrite', s => s.clear());
    },

    // ---- Đánh dấu "máy có thay đổi chưa đẩy lên Drive" ----
    markDirty() {
      try { localStorage.setItem(dirtyKey(this.currentUser), String(Date.now())); } catch (_) {}
    },
    getDirty() {
      return parseInt(localStorage.getItem(dirtyKey(this.currentUser)) || '0', 10);
    },
    // Chỉ xoá cờ nếu không có thay đổi mới kể từ mốc `since`
    clearDirty(since) {
      if (this.getDirty() <= since) localStorage.removeItem(dirtyKey(this.currentUser));
    },

    async exportAll() {
      const data = {};
      for (const s of STORES) data[s] = await this.getAll(s);
      data._exportedAt = Date.now();
      data._user = this.currentUser;
      return data;
    },

    async importAll(data, mode = 'replace') {
      for (const s of STORES) {
        if (!data[s]) continue;
        if (mode === 'replace') await this.clear(s);
        for (const obj of data[s]) {
          await tx(this.currentUser, s, 'readwrite', store => store.put(obj));
        }
      }
    },

    // Ghi kết quả gộp xuống máy trong MỘT transaction (all-or-nothing).
    // Trong lúc gộp, nếu người dùng vừa sửa bản ghi (local mới hơn) → giữ bản local.
    async applyMerge(merge) {
      const db = await open(this.currentUser);
      const stores = STORES;
      await new Promise((resolve, reject) => {
        const t = db.transaction(stores, 'readwrite');
        for (const s of Object.keys(merge.toWrite)) {
          const os = t.objectStore(s);
          for (const rec of merge.toWrite[s]) {
            const g = os.get(rec.id);
            g.onsuccess = () => {
              if (g.result && ts(g.result) >= ts(rec)) return;
              os.put(rec);
            };
          }
        }
        for (const s of Object.keys(merge.toDelete)) {
          const os = t.objectStore(s);
          for (const d of merge.toDelete[s]) {
            const g = os.get(d.id);
            g.onsuccess = () => {
              if (g.result && ts(g.result) > d.at) return;
              os.delete(d.id);
            };
          }
        }
        const meta = t.objectStore('meta');
        const g = meta.get('_tombstones');
        g.onsuccess = () => {
          const cur = (g.result && g.result.value) || {};
          meta.put({ id: '_tombstones', value: mergeTombstones(cur, merge.tombstones) });
        };
        t.oncomplete = () => resolve();
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error || new Error('aborted'));
      });
    },

    // Thay toàn bộ dữ liệu bằng `data` và để thay đổi này "thắng" khi đồng bộ:
    // mọi bản ghi được đóng dấu thời gian mới, bản ghi không có trong `data` bị ghi dấu xoá.
    // Dùng cho "Nhập từ file JSON" và lần đồng bộ đầu tiên trên máy mới.
    async restoreAll(data, { authoritative = true } = {}) {
      const db = await open(this.currentUser);
      const now = Date.now();
      await new Promise((resolve, reject) => {
        const t = db.transaction(STORES, 'readwrite');
        const meta = t.objectStore('meta');
        const tombReq = meta.get('_tombstones');
        tombReq.onsuccess = () => {
          const tomb = (tombReq.result && tombReq.result.value) || {};
          const keepMeta = {};
          let pending = STORES.length;
          const finish = () => {
            if (--pending > 0) return;
            // khôi phục meta riêng của máy + dấu xoá
            for (const k of Object.keys(keepMeta)) meta.put(keepMeta[k]);
            const incoming = tombstonesOf(data);
            meta.put({ id: '_tombstones', value: mergeTombstones(tomb, incoming) });
          };
          for (const s of STORES) {
            const os = t.objectStore(s);
            const all = os.getAll();
            all.onsuccess = () => {
              const newIds = new Set((data[s] || []).map(r => r && r.id));
              for (const r of all.result) {
                if (s === 'meta' && LOCAL_META_KEYS.includes(r.id)) { keepMeta[r.id] = r; continue; }
                if (authoritative && !newIds.has(r.id) && s !== 'meta') {
                  tomb[s] = tomb[s] || {};
                  tomb[s][r.id] = now;
                }
              }
              os.clear();
              for (const r of (data[s] || [])) {
                if (!r || r.id == null) continue;
                if (s === 'meta' && LOCAL_META_KEYS.includes(r.id)) continue;
                const copy = { ...r };
                if (authoritative) {
                  copy._updatedAt = now;
                  if (tomb[s]) delete tomb[s][r.id];
                }
                os.put(copy);
              }
              finish();
            };
          }
        };
        t.oncomplete = () => resolve();
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error || new Error('aborted'));
      });
      if (authoritative) this.markDirty();
    },

    // ---- Bản chụp dữ liệu trên máy (để khôi phục khi đồng bộ làm mất dữ liệu) ----
    async saveSnapshot(reason) {
      const data = await this.exportAll();
      const snap = { id: 's_' + Date.now(), createdAt: Date.now(), reason: reason || '', data };
      await tx(this.currentUser, SNAP_STORE, 'readwrite', s => s.put(snap));
      // Giữ tối đa MAX_SNAPSHOTS bản mới nhất
      const all = await this.listSnapshots();
      for (const old of all.slice(MAX_SNAPSHOTS)) {
        await tx(this.currentUser, SNAP_STORE, 'readwrite', s => s.delete(old.id));
      }
      return snap.id;
    },

    // Danh sách bản chụp (không kèm data), mới nhất trước
    async listSnapshots() {
      const all = await tx(this.currentUser, SNAP_STORE, 'readonly', s => reqP(s.getAll())).then(p => p);
      return all
        .map(x => ({ id: x.id, createdAt: x.createdAt, reason: x.reason }))
        .sort((a, b) => b.createdAt - a.createdAt);
    },

    async getSnapshot(id) {
      const r = await tx(this.currentUser, SNAP_STORE, 'readonly', s => reqP(s.get(id))).then(p => p);
      return r ? r.data : null;
    },

    async getTombstones() {
      return (await this.getMeta('_tombstones')) || {};
    },

    async setMeta(key, value) {
      await this.put('meta', { id: key, value });
    },

    async getMeta(key) {
      const r = await this.get('meta', key);
      return r ? r.value : null;
    },

    // Lấy tất cả records thuộc 1 sổ
    async getAllInBook(store, bookId) {
      const all = await this.getAll(store);
      return all.filter(x => x.bookId === bookId);
    },

    // Xoá sổ + toàn bộ dữ liệu trong sổ đó
    async deleteBook(bookId) {
      for (const s of ['accounts', 'categories', 'transactions', 'reminders', 'loans', 'budgets', 'goals', 'fuelLogs', 'maintenanceLogs', 'recurringRules']) {
        const all = await this.getAll(s);
        for (const r of all) {
          if (r.bookId === bookId) await this.del(s, r.id);
        }
      }
      await this.del('books', bookId);
    },

    // Khởi tạo: đảm bảo có ít nhất 1 sổ mặc định, migrate dữ liệu cũ vào sổ này
    async initDefaults() {
      const books = await this.getAll('books');
      if (books.length === 0) {
        // User mới hoặc user cũ trước khi có "sổ" → tạo sổ Cá nhân, gán dữ liệu cũ vào
        const defaultBook = {
          id: 'b_personal',
          name: 'Cá nhân',
          icon: 'wallet',
          color: '#2d6a4f',
          createdAt: Date.now(),
          _updatedAt: Date.now()
        };
        await tx(this.currentUser, 'books', 'readwrite', s => s.put(defaultBook));

        // Migrate dữ liệu cũ
        for (const s of ['accounts', 'categories', 'transactions', 'reminders']) {
          const all = await this.getAll(s);
          for (const r of all) {
            if (!r.bookId) {
              r.bookId = 'b_personal';
              await tx(this.currentUser, s, 'readwrite', store => store.put(r));
            }
          }
        }
        this.setCurrentBookId('b_personal');
      }

      // Đảm bảo currentBookId trỏ đến sổ tồn tại
      const all = await this.getAll('books');
      const cur = this.getCurrentBookId();
      if (!all.find(b => b.id === cur)) {
        if (all.length > 0) this.setCurrentBookId(all[0].id);
      }

      // Nạp default categories nếu sổ hiện tại trống
      await this.populateBookDefaults(this.getCurrentBookId());
    },

    // Nạp danh mục + tài khoản mặc định cho 1 sổ MỚI (nếu chưa có)
    async populateBookDefaults(bookId) {
      const cats = (await this.getAll('categories')).filter(c => c.bookId === bookId);
      if (cats.length > 0) return;

      // Bộ danh mục chuẩn V2 — load từ categories-default.js
      // Cha trước, con sau — để parentSlug → parentId resolve đúng
      const def = window.QLT_CategoriesDefault;
      if (!def) {
        console.error('[storage] QLT_CategoriesDefault not loaded — fallback empty');
        return;
      }
      const slugToId = {};
      let order = 0;
      // Pass 1: tạo cha (parentSlug = null)
      for (const c of def.ALL.filter(x => !x.parentSlug)) {
        const obj = await this.put('categories', {
          slug: c.slug, type: c.type, name: c.name, icon: c.icon, color: c.color,
          parentId: null, keywords: collectKw(c.keywords),
          antiKeywords: c.antiKeywords || {},
          archived: false, order: order++, bookId
        });
        slugToId[c.slug] = obj.id;
      }
      // Pass 2: tạo con (parentSlug → parentId)
      for (const c of def.ALL.filter(x => x.parentSlug)) {
        await this.put('categories', {
          slug: c.slug, type: c.type, name: c.name, icon: c.icon, color: c.color,
          parentId: slugToId[c.parentSlug] || null,
          keywords: collectKw(c.keywords),
          antiKeywords: c.antiKeywords || {},
          archived: false, order: order++, bookId
        });
      }

      await this.put('accounts', {
        name: 'Tiền mặt',
        icon: 'cash',
        balance: 0,
        currency: 'VND',
        bookId
      });
      await this.put('accounts', {
        name: 'Ngân hàng',
        icon: 'bank',
        balance: 0,
        currency: 'VND',
        bookId
      });
    }
  };

  // Hàm thuần — dùng cho đồng bộ & khôi phục (và test)
  Store.STORES = STORES;
  Store.computeMerge = computeMerge;
  Store.mergeTombstones = mergeTombstones;
  Store.tombstonesOf = tombstonesOf;
  Store.isPristine = isPristine;

  Store.loadUser();
  window.QLT_Store = Store;
})();
