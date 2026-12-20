// Đồng bộ dữ liệu lên Google Drive (appDataFolder - chỉ app này thấy được)
// File JSON duy nhất tên QLT_CONFIG.DRIVE_FILENAME
//
// CÁCH ĐỒNG BỘ (từ bản này): GỘP THEO TỪNG BẢN GHI, không ghi đè cả bộ dữ liệu.
//   1. Tải bản trên Drive về (chỉ khi Drive có thay đổi so với lần đồng bộ trước).
//   2. Gộp với dữ liệu trên máy: mỗi bản ghi giữ phiên bản sửa sau cùng (_updatedAt);
//      bản ghi đã xoá ở 1 bên (có dấu xoá) thì xoá ở cả 2 bên.
//   3. Đẩy kết quả gộp lên Drive.
// Trước khi nhận thay đổi từ Drive, app chụp lại dữ liệu trên máy (snapshot) để có thể khôi phục.
// Mỗi ngày giữ 1 bản cố định trên Drive (keepRevisionForever) để khôi phục khi cần.

(function () {
  // Wrapper fetch tự động retry 1 lần khi gặp 401 (token Google hết hạn / bị thu hồi)
  async function authFetch(url, init = {}) {
    let token = await window.QLT_Auth.ensureToken();
    const doFetch = (t) => fetch(url, {
      ...init,
      headers: { ...(init.headers || {}), Authorization: 'Bearer ' + t }
    });
    let r = await doFetch(token);
    if (r.status === 401) {
      // Token cũ hết hiệu lực dù chưa đến tokenExpiry — buộc refresh
      window.QLT_Auth.invalidateToken();
      token = await window.QLT_Auth.ensureToken();
      r = await doFetch(token);
    }
    return r;
  }

  const API = 'https://www.googleapis.com/drive/v3';
  const UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
  const SNAPSHOT_MIN_INTERVAL = 6 * 3600 * 1000;   // chụp tối đa 6h/lần khi nhận thay đổi từ Drive
  const KEEP_FOREVER_INTERVAL = 20 * 3600 * 1000;  // ~1 bản cố định / ngày trên Drive

  function countRecords(map) {
    return Object.values(map || {}).reduce((s, n) => s + (Array.isArray(n) ? n.length : (Number(n) || 0)), 0);
  }

  const Sync = {
    fileId: null,
    _user: null,
    _running: null,
    _again: false,

    _checkUser() {
      const u = window.QLT_Store.currentUser;
      if (this._user !== u) { this._user = u; this.fileId = null; }
    },

    async findFile() {
      this._checkUser();
      this.fileId = null;
      const cfg = window.QLT_CONFIG;
      const q = encodeURIComponent(`name='${cfg.DRIVE_FILENAME}' and trashed=false`);
      const r = await authFetch(
        `${API}/files?spaces=appDataFolder&q=${q}&orderBy=modifiedTime%20desc&fields=files(id,modifiedTime,headRevisionId)`
      );
      if (!r.ok) throw new Error('Drive list lỗi: ' + r.status);
      const data = await r.json();
      if (data.files && data.files.length > 0) {
        const f = data.files[0];
        this.fileId = f.id;
        return { id: f.id, modifiedTime: f.modifiedTime, headRevisionId: f.headRevisionId || null };
      }
      return null;
    },

    async download() {
      if (!this.fileId) {
        const f = await this.findFile();
        if (!f) return null;
      }
      const r = await authFetch(`${API}/files/${this.fileId}?alt=media`);
      if (!r.ok) throw new Error('Drive download lỗi: ' + r.status);
      return await r.json();
    },

    async upload(data) {
      const cfg = window.QLT_CONFIG;
      const user = window.QLT_Store.currentUser;
      const keepKey = 'qlt_keep_rev_' + user;
      const lastKeep = parseInt(localStorage.getItem(keepKey) || '0', 10);
      const wantKeep = Date.now() - lastKeep > KEEP_FOREVER_INTERVAL;

      const send = async (keep) => {
        const meta = {
          name: cfg.DRIVE_FILENAME,
          mimeType: 'application/json',
          parents: this.fileId ? undefined : ['appDataFolder']
        };
        const boundary = 'qlt_' + Date.now();
        const body =
          `--${boundary}\r\n` +
          `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
          JSON.stringify(meta) + '\r\n' +
          `--${boundary}\r\n` +
          `Content-Type: application/json\r\n\r\n` +
          JSON.stringify(data) + '\r\n' +
          `--${boundary}--`;
        const params = 'uploadType=multipart&fields=id,headRevisionId' + (keep ? '&keepRevisionForever=true' : '');
        const url = this.fileId
          ? `${UPLOAD_API}/files/${this.fileId}?${params}`
          : `${UPLOAD_API}/files?${params}`;
        return authFetch(url, {
          method: this.fileId ? 'PATCH' : 'POST',
          headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
          body
        });
      };

      let r = await send(wantKeep);
      // Drive giới hạn số bản giữ vĩnh viễn — nếu bị từ chối thì đẩy bản thường
      if (!r.ok && wantKeep && (r.status === 400 || r.status === 403)) r = await send(false);
      else if (r.ok && wantKeep) localStorage.setItem(keepKey, String(Date.now()));
      if (!r.ok) throw new Error('Drive upload lỗi: ' + r.status);
      const res = await r.json();
      this.fileId = res.id;
      return res;
    },

    async _maybeSnapshot(reason, force) {
      const S = window.QLT_Store;
      try {
        const list = await S.listSnapshots();
        if (force || !list.length || Date.now() - list[0].createdAt > SNAPSHOT_MIN_INTERVAL) {
          await S.saveSnapshot(reason);
        }
      } catch (e) { console.warn('[Sync] snapshot lỗi:', e); }
    },

    async _syncOnce() {
      const S = window.QLT_Store;
      this._checkUser();
      const dirtyAt = S.getDirty();
      const f = await this.findFile();
      const lastSync = await S.getMeta('lastSync');
      const knownRev = await S.getMeta('_syncRemoteRev');
      let pulled = 0, uploaded = null, remoteRev = f ? f.headRevisionId : null;

      if (!f) {
        // Drive chưa có file → đẩy lên lần đầu
        uploaded = await this.upload(await S.exportAll());
      } else if (knownRev && f.headRevisionId && f.headRevisionId === knownRev) {
        // Drive không đổi từ lần đồng bộ trước → chỉ cần đẩy nếu máy có thay đổi
        if (dirtyAt) uploaded = await this.upload(await S.exportAll());
      } else {
        const remote = await this.download();
        const local = await S.exportAll();
        if (!lastSync && !knownRev && S.isPristine(local)) {
          // Máy mới, chưa nhập gì (chỉ có danh mục/ví mặc định) → lấy nguyên bản trên Drive,
          // tránh nhân đôi danh mục/ví mặc định.
          await S.restoreAll(remote || {}, { authoritative: false });
          pulled = S.STORES.reduce((s, k) => s + (k === 'meta' ? 0 : (remote?.[k] || []).length), 0);
        } else {
          const m = S.computeMerge(local, remote || {});
          if (m.localChanged) {
            await this._maybeSnapshot('Trước khi nhận dữ liệu từ Drive', false);
            await S.applyMerge(m);
            pulled = countRecords(m.pulled);
          }
          if (m.remoteChanged) uploaded = await this.upload(await S.exportAll());
        }
      }

      if (uploaded && uploaded.headRevisionId) remoteRev = uploaded.headRevisionId;
      if (remoteRev) await S.setMeta('_syncRemoteRev', remoteRev);
      await S.setMeta('lastSync', Date.now());
      S.clearDirty(dirtyAt);
      return { pulled, uploaded: !!uploaded };
    },

    /**
     * Đồng bộ 2 chiều (gộp). Gọi chồng nhau → chạy nối tiếp, không song song.
     * Trả về { pulled: số bản ghi nhận/xoá theo Drive, uploaded: có đẩy lên không }.
     */
    syncNow() {
      if (this._running) { this._again = true; return this._running; }
      this._running = (async () => {
        let total = { pulled: 0, uploaded: false };
        do {
          this._again = false;
          const r = await this._syncOnce();
          total.pulled += r.pulled;
          total.uploaded = total.uploaded || r.uploaded;
        } while (this._again);
        return total;
      })().finally(() => { this._running = null; });
      return this._running;
    },

    // Tên cũ — giữ để tương thích, tất cả đều là đồng bộ gộp
    pushNow() { return this.syncNow(); },
    pullNow() { return this.syncNow(); },
    smartSync() { return this.syncNow(); },

    // ---- Bản cũ trên Drive (để khôi phục dữ liệu bị mất) ----
    async listRevisions() {
      const f = await this.findFile();
      if (!f) return [];
      const r = await authFetch(`${API}/files/${f.id}/revisions?pageSize=1000&fields=revisions(id,modifiedTime,size,keepForever)`);
      if (!r.ok) throw new Error('Drive revisions lỗi: ' + r.status);
      const data = await r.json();
      return (data.revisions || [])
        .map(x => ({ id: x.id, modifiedTime: x.modifiedTime, size: Number(x.size) || 0, keepForever: !!x.keepForever }))
        .sort((a, b) => (b.modifiedTime || '').localeCompare(a.modifiedTime || ''));
    },

    async downloadRevision(revId) {
      if (!this.fileId) await this.findFile();
      if (!this.fileId) throw new Error('Không tìm thấy file trên Drive');
      const r = await authFetch(`${API}/files/${this.fileId}/revisions/${encodeURIComponent(revId)}?alt=media`);
      if (!r.ok) throw new Error('Tải bản cũ lỗi: ' + r.status);
      return await r.json();
    }
  };

  window.QLT_Sync = Sync;
})();
