/* I Spent the Night: backend adapter.
   Gives the page the same window.claude.use("db" | "user" | "assets") calls it had on claude.ai,
   backed by Supabase (Postgres table `docs`, Storage bucket `media`, email magic-link login for the crew). */
(() => {
  const SB_URL = "https://zppwfpgsqwwljvgvtnri.supabase.co";
  const SB_KEY = "sb_publishable_sOtBdkzyH6yjLMMuHpB3Bg_ef2iQzLE";
  const BUCKET = "media", DIR = "_blob";
  const MAX_BYTES = 1024 * 1024 * 1024;   // Supabase free plan storage

  const sb = window.supabase.createClient(SB_URL, SB_KEY, { auth: { flowType: "pkce", detectSessionInUrl: true, persistSession: true } });
  let session = null, role = { crew: false, owner: false, name: null };

  const ready = (async () => {
    try {
      const { data } = await sb.auth.getSession();
      session = data.session;
      // clean the ?code= left by the login link
      if (/[?&]code=/.test(location.search)) history.replaceState(null, "", location.pathname + (location.hash || ""));
      if (session) {
        const r = await sb.rpc("my_role");
        if (!r.error && r.data) role = r.data;
        if (role.crew) sb.from("profiles").upsert({ id: session.user.id, name: role.name || (session.user.email || "").split("@")[0] }).then(() => {}, () => {});
        // came from a crew page's Sign in button (within the last hour): go back there
        try { const back = JSON.parse(localStorage.getItem("isptn-after-login") || "null"); localStorage.removeItem("isptn-after-login");
          if (role.crew && back && Date.now() - back.at < 36e5 && /^#[a-z0-9-]+$/.test(back.h) && (!location.hash || location.hash === "#all" || location.hash === "#login")) location.hash = back.h; } catch {}
      }
    } catch (e) { console.warn("login check failed", e); }
  })();

  /* ---------------- db ---------------- */
  const rid = (n) => { const a = new Uint8Array(n); crypto.getRandomValues(a); return Array.from(a, b => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join(""); };
  const fail = (error) => { const e = new Error(error.message || "db error"); e.code = error.code === "42501" ? "permission_denied" : (error.code || "db_error"); return e; };
  const snapDoc = (id, data) => ({ id, exists: data != null, data: () => (data == null ? undefined : JSON.parse(JSON.stringify(data))) });

  // startup: fetch every public doc in ONE request (instead of 7 separate ones, each with its own CORS preflight).
  // The first reads on page load are answered from it; any realtime change or write, or 5 s passing, switches back to live reads.
  const BOOT_COLS = ["posts", "site", "secret"];
  let bootP = null, bootAt = 0, bootOff = false;
  const bootRows = () => (bootP || (bootAt = Date.now(), bootP = sb.from("docs").select("col,id,data").in("col", BOOT_COLS).limit(5000)
    .then(({ data, error }) => (error ? null : data), () => null)));
  const bootLive = (col) => !bootOff && BOOT_COLS.includes(col) && (!bootAt || Date.now() - bootAt < 5000);
  const bootDone = () => { bootOff = true; };
  bootRows();

  // saved copy: the last posts and site settings this browser loaded, kept in localStorage.
  // If the database API is down or stuck (as on Dec 14-17), reads fall back to it instead of showing an error,
  // and a small notice says the page is a saved copy. The 30 s poll keeps trying and swaps live data back in.
  const CACHE_KEY = "istn-saved-v1", CACHE_COLS = ["posts", "site"], SLOW_MS = 4000;
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(CACHE_KEY) || "null"); } catch {}
  if (!saved || typeof saved !== "object" || !saved.rows) saved = { at: 0, rows: {} };
  let saveT = null;
  const persist = () => { clearTimeout(saveT); saveT = setTimeout(() => { try { saved.at = Date.now(); localStorage.setItem(CACHE_KEY, JSON.stringify(saved)); } catch {} }, 300); };
  const keepCol = (col, rows) => { if (!CACHE_COLS.includes(col)) return; const m = {}; rows.forEach(r => { m[r.id] = r.data; }); saved.rows[col] = m; persist(); };
  const keepDoc = (col, id, data) => { if (!CACHE_COLS.includes(col)) return; const m = saved.rows[col] || (saved.rows[col] = {}); if (data == null) delete m[id]; else m[id] = data; persist(); };
  const hasCol = (col) => CACHE_COLS.includes(col) && !!saved.rows[col];
  bootRows().then(rows => { if (!rows) return; CACHE_COLS.forEach(c => keepCol(c, rows.filter(r => r.col === c)));
    if (offline) pollers.forEach(f => f()); });   // it answered late: swap the saved copy for live data now

  // the notice
  let offline = false, note = null;
  const setOffline = (on) => {
    if (on === offline) return; offline = on;
    try { window.dispatchEvent(new CustomEvent("istn-offline", { detail: { offline: on, savedAt: saved.at } })); } catch {}
    if (!document.body) return;
    if (on && !note) {
      note = document.createElement("div");
      note.setAttribute("role", "status");
      note.style.cssText = "position:fixed;left:50%;bottom:12px;transform:translateX(-50%);z-index:99999;max-width:calc(100vw - 24px);box-sizing:border-box;" +
        "background:#ddd;color:#000;border:1px solid #000;box-shadow:2px 2px 0 #000;padding:6px 10px;font-family:var(--f-sys, inherit);font-size:12px;line-height:1.35;text-align:center;pointer-events:none";
      const when = saved.at ? new Date(saved.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
      note.textContent = "The tour files are slow to answer. Showing the copy saved " + (when ? "on " + when : "earlier") + " while we reconnect…";
      document.body.append(note);
    } else if (!on && note) { note.remove(); note = null; }
  };
  // the startup request, but if it hasn't answered within SLOW_MS and there's a saved copy, say so ("slow")
  const bootOrSlow = (col) => !hasCol(col) ? bootRows() :
    Promise.race([bootRows(), new Promise(r => setTimeout(() => r("slow"), SLOW_MS))]);
  // live read first; if it fails, or takes longer than SLOW_MS, answer from the saved copy (when there is one)
  const orSaved = (col, live, fromSaved) => {
    const p = live.then(v => { setOffline(false); return v; });
    if (!hasCol(col)) return p;
    return new Promise((res, rej) => {
      let done = false;
      const fall = () => { if (done) return; done = true; setOffline(true); res(fromSaved()); };
      const t = setTimeout(fall, SLOW_MS);
      p.then(v => { clearTimeout(t); if (!done) { done = true; res(v); } }, (e) => { clearTimeout(t); if (!done) { fall(); } else rej(e); });
    });
  };
  // the same read asked twice at once shares one request
  const inflight = new Map();
  const shared = (key, fn) => { if (inflight.has(key)) return inflight.get(key); const p = fn().finally(() => inflight.delete(key)); inflight.set(key, p); return p; };

  // one realtime channel per collection; listeners refetch on any change
  const chans = new Map();
  function watch(col, fn) {
    let c = chans.get(col);
    if (!c) {
      c = { fns: new Set(), ch: null };
      c.ch = sb.channel("docs-" + col)
        .on("postgres_changes", { event: "*", schema: "public", table: "docs", filter: "col=eq." + col }, (p) => { bootDone(); c.fns.forEach(f => f(p)); })
        .subscribe();
      chans.set(col, c);
    }
    c.fns.add(fn);
    return () => c.fns.delete(fn);
  }
  const debounce = (fn, ms) => { let t = null; return () => { clearTimeout(t); t = setTimeout(fn, ms); }; };
  // safety net in case a realtime message is missed (phone sleeping, flaky venue wifi)
  const pollers = new Set();
  setInterval(() => { if (!document.hidden) pollers.forEach(f => f()); }, 30000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) pollers.forEach(f => f()); });

  function docRef(col, id) {
    return {
      id,
      async get() {
        if (bootLive(col)) { const rows = await bootOrSlow(col); if (rows === "slow") { setOffline(true); return snapDoc(id, (saved.rows[col] || {})[id]); } if (rows && bootLive(col)) { const r = rows.find(x => x.col === col && x.id === id); return snapDoc(id, r ? r.data : null); } }
        const live = shared("d:" + col + "/" + id, async () => { const { data, error } = await sb.from("docs").select("data").eq("col", col).eq("id", id).maybeSingle(); if (error) throw fail(error); keepDoc(col, id, data ? data.data : null); return snapDoc(id, data ? data.data : null); });
        return orSaved(col, live, () => snapDoc(id, (saved.rows[col] || {})[id]));
      },
      async set(v) { bootDone(); const { error } = await sb.from("docs").upsert({ col, id, data: v, updated_at: new Date().toISOString() }); if (error) throw fail(error); },
      async update(patch) {
        bootDone();
        const { data, error } = await sb.rpc("doc_update", { p_col: col, p_id: id, p_patch: patch });
        if (error) throw fail(error);
        if (!data) { const e = new Error("no such document"); e.code = "not_found"; throw e; }
      },
      async delete() { bootDone(); const { error } = await sb.from("docs").delete().eq("col", col).eq("id", id); if (error) throw fail(error); },
      onSnapshot(cb, onErr) {
        let alive = true;
        const load = async () => { try { const s = await this.get(); if (alive) cb(s); } catch (e) { if (alive && onErr) onErr(e); } };
        const again = debounce(load, 150);
        const un = watch(col, (p) => { const row = p.new && p.new.id ? p.new : p.old; if (!row || !row.id || row.id === id) again(); });
        pollers.add(load); load();
        return () => { alive = false; un(); pollers.delete(load); };
      }
    };
  }

  function query(col, ord, lim) {
    const run = async () => {
      // ordering happens here so it works on any field inside the JSON data
      let data = null;
      if (bootLive(col)) { const all = await bootOrSlow(col); if (all === "slow") { setOffline(true); data = Object.entries(saved.rows[col] || {}).map(([id, d]) => ({ id, data: d })); } else if (all && bootLive(col)) data = all.filter(r => r.col === col); }
      if (!data) data = await orSaved(col,
        shared("q:" + col, async () => { const { data, error } = await sb.from("docs").select("id,data").eq("col", col).limit(5000); if (error) throw fail(error); keepCol(col, data || []); return data; }),
        () => Object.entries(saved.rows[col] || {}).map(([id, d]) => ({ id, data: d })));
      let rows = (data || []).map(r => ({ id: r.id, d: r.data || {} }));
      if (ord) {
        const [f, dir] = ord, k = dir === "desc" ? -1 : 1;
        rows.sort((a, b) => { const x = a.d[f], y = b.d[f]; return (x == null) - (y == null) || (x < y ? -k : x > y ? k : 0); });
      }
      if (lim) rows = rows.slice(0, lim);
      return { docs: rows.map(r => snapDoc(r.id, r.d)), size: rows.length, empty: !rows.length };
    };
    return {
      orderBy(f, dir) { return query(col, [f, dir || "asc"], lim); },
      limit(n) { return query(col, ord, n); },
      get: run,
      onSnapshot(cb, onErr) {
        let alive = true;
        const load = async () => { try { const s = await run(); if (alive) cb(s); } catch (e) { if (alive && onErr) onErr(e); } };
        const again = debounce(load, 150);
        const un = watch(col, again);
        pollers.add(load); load();
        return () => { alive = false; un(); pollers.delete(load); };
      }
    };
  }

  const db = {
    collection(col) {
      const q = query(col);
      return {
        ...q,
        doc(id) { return docRef(col, id || rid(20)); },
        async add(v) { const id = rid(20); const { error } = await sb.from("docs").insert({ col, id, data: v }); if (error) throw fail(error); return { id }; }
      };
    },
    doc(path) { const [col, id] = String(path).split("/"); return docRef(col, id); }
  };

  /* ---------------- user ---------------- */
  const user = {
    async canEdit() { return !!role.crew; },
    async can() { return !!role.crew; },
    async isOwner() { return !!role.owner; },
    async id() { return session ? session.user.id : null; },
    async profiles(ids) {
      const out = {};
      if (!role.crew || !ids || !ids.length) return out;
      const { data } = await sb.from("profiles").select("id,name").in("id", ids);
      (data || []).forEach(p => { out[p.id] = { name: p.name || "crew" }; });
      return out;
    }
  };

  /* ---------------- assets ---------------- */
  const hex = () => { const a = new Uint8Array(16); crypto.getRandomValues(a); return Array.from(a, b => b.toString(16).padStart(2, "0")).join(""); };
  const pubUrl = (id) => "/" + DIR + "/" + id;   // served by the site (vercel.json rewrites to storage)
  const MAX_UPLOAD = 5 * 1024 * 1024 * 1024;   // 5 GB
  const CHUNK = 6 * 1024 * 1024;             // Supabase resumable uploads need exactly 6 MB pieces
  const b64 = (v) => btoa(unescape(encodeURIComponent(v)));
  // resumable (TUS) upload: sends the file in 6 MB pieces, retries a piece if the connection drops
  // resumable (TUS) upload: sends the file in 6 MB pieces. Built for long phone uploads:
  //  - a fresh login token for every piece (a 3 GB upload can outlast the 1-hour token)
  //  - rides out a few minutes of lost signal, retrying the piece where it stopped
  //  - tapping Post again after a failure picks up where it left off instead of starting over
  const pending = new Map();   // file -> {path, loc}
  const fileKey = (f) => [f.name, f.size, f.lastModified, f.type].join("|");
  async function tusHeaders() {
    const { data } = await sb.auth.getSession();
    const token = data && data.session && data.session.access_token;
    if (!token) throw { code: "not_granted" };
    return { authorization: "Bearer " + token, apikey: SB_KEY, "tus-resumable": "1.0.0" };
  }
  async function bigUpload(path, file, type, onProgress) {
    const key = fileKey(file);
    let job = pending.get(key), off = 0;
    if (job) {   // resume an earlier try of this same file
      try { const h = await fetch(job.loc, { method: "HEAD", headers: await tusHeaders() }); const o = Number(h.headers.get("upload-offset")); if (h.ok && o >= 0) off = o; else job = null; } catch { job = null; }
    }
    if (!job) {
      const made = await fetch(SB_URL + "/storage/v1/upload/resumable", { method: "POST", headers: Object.assign(await tusHeaders(), {
        "upload-length": String(file.size), "x-upsert": "false",
        "upload-metadata": ["bucketName " + b64(BUCKET), "objectName " + b64(path), "contentType " + b64(type), "cacheControl " + b64("31536000")].join(",") }) });
      if (!made.ok) { const t = (await made.text().catch(() => "")).toLowerCase(); throw { code: made.status === 413 || /size|large|exceed/.test(t) ? "too_large" : /quota/.test(t) ? "quota_exceeded" : "upload_failed", message: t }; }
      let loc = made.headers.get("location"); if (!loc) throw { code: "upload_failed" };
      if (!/^https?:/.test(loc)) loc = new URL(loc, SB_URL).href;
      job = { path, loc }; pending.set(key, job); off = 0;
    }
    if (onProgress) onProgress(off / file.size);
    let tries = 0;
    while (off < file.size) {
      try {
        const r = await fetch(job.loc, { method: "PATCH", headers: Object.assign(await tusHeaders(), { "upload-offset": String(off), "content-type": "application/offset+octet-stream" }), body: file.slice(off, Math.min(off + CHUNK, file.size)) });
        if (!r.ok) throw { status: r.status };
        off = Number(r.headers.get("upload-offset")) || Math.min(off + CHUNK, file.size); tries = 0;
        if (onProgress) onProgress(off / file.size);
      } catch (e) {
        if (e && e.code === "not_granted") throw e;
        if (++tries > 30) throw { code: "upload_failed", message: "connection lost" };   // about 4 minutes without signal
        await new Promise(res => setTimeout(res, Math.min(10000, 1500 * tries)));
        try { const h = await fetch(job.loc, { method: "HEAD", headers: await tusHeaders() }); const o = Number(h.headers.get("upload-offset")); if (h.ok && o >= 0) off = o; } catch {}
      }
    }
    pending.delete(key);
    return job.path;
  }
  const assets = {
    maxBytes: MAX_UPLOAD,
    async upload(file, opts) {
      if (!role.crew) throw { code: "not_granted" };
      if (file.size > MAX_UPLOAD) throw { code: "too_large" };
      const id = hex(), type = file.type || "application/octet-stream";
      const onProgress = opts && opts.onProgress;
      if (file.size > CHUNK) { const done = await bigUpload(DIR + "/" + id, file, type, onProgress); const rid = done.slice(DIR.length + 1); return { id: rid, contentType: type, url: pubUrl(rid), sizeBytes: file.size }; }
      const { error } = await sb.storage.from(BUCKET).upload(DIR + "/" + id, file, { contentType: type, cacheControl: "31536000", upsert: false });
      if (onProgress) onProgress(1);
      if (error) {
        const m = String(error.message || "").toLowerCase();
        throw { code: /size|large|exceed/.test(m) ? "too_large" : /quota|storage limit/.test(m) ? "quota_exceeded" : /mime|type/.test(m) ? "invalid_request" : "upload_failed", message: error.message };
      }
      return { id, contentType: type, url: pubUrl(id), sizeBytes: file.size };
    },
    async delete(id) { const { error } = await sb.storage.from(BUCKET).remove([DIR + "/" + id]); if (error) throw error; },
    async list() {
      let all = [], off = 0;
      for (;;) {
        const { data, error } = await sb.storage.from(BUCKET).list(DIR, { limit: 1000, offset: off });
        if (error) throw error;
        all = all.concat((data || []).filter(o => o.id));
        if (!data || data.length < 1000) break;
        off += 1000;
      }
      const files = all.map(o => ({ id: o.name, contentType: (o.metadata && o.metadata.mimetype) || "", sizeBytes: (o.metadata && o.metadata.size) || 0, url: pubUrl(o.name) }));
      return { assets: files, usage: { bytes: files.reduce((n, f) => n + f.sizeBytes, 0), maxBytes: MAX_BYTES, files: files.length, maxFiles: 5000 } };
    }
  };

  window.claude = {
    async use(name) {
      await ready;
      if (name === "db") return db;
      if (name === "user") return user;
      if (name === "assets") return role.crew ? assets : null;
      return null;
    }
  };

  /* ---------------- crew login: open the site with #login ---------------- */
  const css = `
  .istn-login{position:fixed;inset:0;z-index:99999;display:grid;place-items:center;background:rgba(40,40,90,.55);padding:16px}
  .istn-login .w{width:min(360px,100%);background:#ddd;border:1px solid #000;box-shadow:3px 3px 0 rgba(0,0,0,.55);font:14px/1.4 Geneva,Verdana,sans-serif;color:#000}
  .istn-login .tb{display:flex;align-items:center;gap:8px;height:22px;padding:0 6px;border-bottom:1px solid #000;background:repeating-linear-gradient(#ddd 0 1px,#888 1px 2px,#ddd 2px 3px)}
  .istn-login .tb i{width:11px;height:11px;border:1px solid #000;background:linear-gradient(135deg,#fff,#888);cursor:pointer}
  .istn-login .tb b{flex:1;text-align:center}.istn-login .tb b span{background:#ddd;padding:0 8px;font:700 13px "Pixelify Sans",monospace}
  .istn-login .bd{margin:8px;background:#fff;border:1px solid #888;padding:14px}
  .istn-login label{display:block;margin-top:0;font:12px "Pixelify Sans",monospace;margin-bottom:4px}
  .istn-login input{width:100%;box-sizing:border-box;font:16px Geneva,Verdana,sans-serif;padding:6px;border:1px solid #000}
  .istn-login .row{display:flex;gap:8px;justify-content:flex-end;margin-top:12px}
  .istn-login button{font:13px "Pixelify Sans",monospace;padding:4px 14px;border:1px solid #000;border-radius:4px;background:linear-gradient(#fff,#ccc);cursor:pointer}
  .istn-login button.def{box-shadow:0 0 0 2px #000}
  .istn-login .msg{margin-top:10px;font:12px "Pixelify Sans",monospace;min-height:1.4em}`;
  function loginBox() {
    if (document.querySelector(".istn-login")) return;
    const st = document.createElement("style"); st.textContent = css; document.head.append(st);
    const o = document.createElement("div"); o.className = "istn-login";
    const signedIn = !!session;
    o.innerHTML = `<div class="w" role="dialog" aria-modal="true" aria-labelledby="istnLT"><div class="tb"><i title="Close"></i><b><span id="istnLT">Crew Login</span></b></div><div class="bd"></div></div>`;
    const bd = o.querySelector(".bd");
    const close = () => { o.remove(); if (location.hash === "#login") location.hash = "#all"; };
    o.querySelector(".tb i").onclick = close;
    o.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
    if (signedIn) {
      bd.innerHTML = `<p style="margin:0">Signed in as <b></b>.${role.crew ? "" : "<br>This email isn't on the crew list yet."}</p><form class="pw" style="margin-top:12px"><label for="istnPw">Set a password (so you can sign in without an email next time)</label><input id="istnPw" type="password" autocomplete="new-password" minlength="8" placeholder="at least 8 characters"><div class="row"><button type="submit">Save Password</button></div><div class="msg" role="status"></div></form><div class="row"><button type="button" class="out">Log Out</button><button type="button" class="def ok">OK</button></div>`;
      bd.querySelector("b").textContent = session.user.email || "";
      bd.querySelector(".ok").onclick = close;
      bd.querySelector(".out").onclick = async () => { await sb.auth.signOut(); location.replace(location.pathname + "#all"); location.reload(); };
      const pf = bd.querySelector("form.pw"), pmsg = pf.querySelector(".msg");
      pf.onsubmit = async (e) => {
        e.preventDefault();
        const pw = pf.querySelector("input").value;
        if (pw.length < 8) { pmsg.textContent = "Use at least 8 characters."; return; }
        const b = pf.querySelector("button"); b.disabled = true; pmsg.textContent = "Saving…";
        const { error } = await sb.auth.updateUser({ password: pw });
        b.disabled = false;
        if (error) pmsg.textContent = "Couldn't save: " + error.message;
        else { pmsg.textContent = "Saved. Next time, sign in with your email and this password."; pf.querySelector("input").value = ""; }
      };
    } else {
      bd.innerHTML = `<form><label for="istnEm">Crew email</label><input id="istnEm" type="email" autocomplete="email" required><label for="istnPw" style="margin-top:10px">Password (if you've set one)</label><input id="istnPw" type="password" autocomplete="current-password"><div class="row"><button type="button" class="cn">Cancel</button><button type="button" class="lk">Email Link</button><button type="submit" class="def">Sign In</button></div><div class="msg" role="status"></div></form>`;
      const f = bd.querySelector("form"), msg = bd.querySelector(".msg");
      const em = () => f.querySelector("#istnEm").value.trim();
      const lk = bd.querySelector(".lk"), go = f.querySelector("button[type=submit]");
      bd.querySelector(".cn").onclick = close;
      // email link: one tap only (a second tap within a minute is refused by the server)
      lk.onclick = async () => {
        if (!f.querySelector("#istnEm").reportValidity()) return;
        lk.disabled = true; msg.textContent = "Sending…";
        const { error } = await sb.auth.signInWithOtp({ email: em(), options: { emailRedirectTo: location.origin + "/", shouldCreateUser: true } });
        msg.textContent = error ? ("Couldn't send: " + error.message) : "Check your email and open the link in this same browser.";
        setTimeout(() => { lk.disabled = false; }, error ? 5000 : 60000);
      };
      f.onsubmit = async (e) => {
        e.preventDefault();
        const pw = f.querySelector("#istnPw").value;
        if (!pw) { lk.click(); return; }   // no password: fall back to the email link
        go.disabled = true; msg.textContent = "Signing in…";
        const { error } = await sb.auth.signInWithPassword({ email: em(), password: pw });
        if (error) { go.disabled = false; msg.textContent = /invalid/i.test(error.message) ? "Wrong email or password. No password yet? Tap Email Link." : "Couldn't sign in: " + error.message; return; }
        let back = "#all"; try { const b = JSON.parse(localStorage.getItem("isptn-after-login") || "null"); if (b && Date.now() - b.at < 36e5 && /^#[a-z0-9-]+$/.test(b.h)) back = b.h; } catch {}
        location.replace(location.pathname + back); location.reload();
      };
    }
    document.body.append(o);
    const inp = o.querySelector("input, .ok"); if (inp) inp.focus();
  }
  const check = () => { if (location.hash === "#login") ready.then(loginBox); };
  window.addEventListener("hashchange", check);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", check); else check();
})();
