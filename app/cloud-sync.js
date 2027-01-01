/* Kitchen Ledger: online copy (Supabase).
 *
 * Built into the end of the app's main script (see scripts/build.js), so it
 * can use the app's own state, persist(), renderAll() and helpers.
 * It keeps items, suppliers, recipes and saved orders in step with an online
 * table, so iPads and iPhones (which can't reach the network-drive files) see
 * the same data. The desktop app's Excel files are not touched by this file.
 *
 * How it decides what to do, per record:
 *   changed only online          -> taken in
 *   changed only here            -> sent up
 *   changed in both              -> this device's version is kept and sent up
 *   deleted on either side       -> deleted everywhere, even if edited elsewhere
 *                                   (a deleted row stays online)
 * "Changed" means its fingerprint differs from the last one both sides agreed
 * on (state.meta.cloud.base). That base lives inside the app's own state, so a
 * "Restore everything" brings back a base that matches the restored data and
 * never turns the restore into deletions.
 *
 * Every record has a cloudId. Records without one take the id of an online
 * record with the same name. On a device's first sync, an unchanged old copy
 * of something deleted elsewhere takes the deleted record's id, so it is
 * deleted here too instead of coming back.
 *
 * A device's ledger belongs to the first account it syncs with; signing in
 * with another account never sends this ledger there.
 */
(function () {
  "use strict";

  var cfg = (window.klBrand && window.klBrand.cloud) || (window.LEDGER_CLIENT && window.LEDGER_CLIENT.cloud) || null;
  if (!cfg || !cfg.url || !cfg.key || typeof state === "undefined" || typeof persist !== "function") return;

  var URL_BASE = String(cfg.url).replace(/\/+$/, "");
  var KEY = String(cfg.key);
  var TABLE = URL_BASE + "/rest/v1/ledger_records";
  var SESSION_KEY = "kl-cloud-session:" + URL_BASE;
  var EVERY_MS = 30000;
  var KINDS = ["item", "supplier", "recipe", "order"];

  // ---------- small helpers ----------
  function stable(v) { // JSON with sorted keys, so the same record always gives the same text
    if (v === undefined) return undefined;
    if (v === null || typeof v !== "object") return JSON.stringify(v);
    if (Array.isArray(v)) return "[" + v.map(function (x) { var s = stable(x); return s === undefined ? "null" : s; }).join(",") + "]";
    return "{" + Object.keys(v).sort().filter(function (k) { return v[k] !== undefined; })
      .map(function (k) { return JSON.stringify(k) + ":" + stable(v[k]); }).join(",") + "}";
  }
  function fpOf(data) { return sharedFingerprint(stable(data)); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function newId(kind) { return kind + "_" + (window.crypto && crypto.randomUUID ? crypto.randomUUID() : uid("c")); }
  function computer() { try { return String((typeof computerName === "function" && computerName()) || (state.meta && state.meta.computerName) || "") || "This device"; } catch (e) { return "This device"; } } // 1.2.9 — the device's own name
  function cloudMeta() {
    state.meta = state.meta || {};
    var m = state.meta.cloud = state.meta.cloud || {};
    // "kind:id" -> { fp, nk, mine, here }: fp = the agreed version, nk = name key (for first meetings),
    // mine = the last version this device sent, here = see settleTaken
    m.base = m.base || {};
    m.lastRev = m.lastRev || 0; // highest server rev taken in
    return m;
  }

  // ---------- records in this device's state ----------
  function itemData(it) { var d = clone(it); delete d.id; delete d.cloudId; delete d.ledgerPrevName; return d; }
  function supplierData(s) { var d = clone(s); delete d.id; delete d.cloudId; return d; }
  // 1.3.1 — a Menu Item Recipe's place in the ledger isn't part of it here: adding it would make every one of them look changed
  function recipeData(r) { var d = recipeToShared(r), b = d.type === "menuitem"; delete d.sid; d.sharedId = b && r.sharedId || null; if (!b) d.aka = []; return JSON.parse(JSON.stringify(d)); }
  function orderData(o) { return orderToShared(o).order; }

  var LIST = {
    item: function () { return state.items; },
    supplier: function () { return state.suppliers; },
    recipe: function () { return state.recipes; },
    order: function () { return state.orders; }
  };
  var DATA = { item: itemData, supplier: supplierData, recipe: recipeData, order: orderData };
  var NAMEKEY = {
    item: function (d) { return keyOf(d.supplier, d.name); },
    supplier: function (d) { return String(d.name || "").trim().toLowerCase(); },
    recipe: function (d) { return (d.type === "menuitem" ? "b:" : "m:") + recipeKeyOf(d.name); },
    order: function () { return null; } // orders already share one id everywhere
  };
  function idOf(kind, obj) { return kind === "order" ? obj.id : obj.cloudId; }

  function snapshot() { // "kind:id" -> { obj, data, fp, nk }
    var out = {};
    KINDS.forEach(function (kind) {
      (LIST[kind]() || []).forEach(function (obj) {
        var id = idOf(kind, obj); if (!id) return;
        var data = DATA[kind](obj);
        out[kind + ":" + id] = { kind: kind, id: id, obj: obj, data: data, fp: fpOf(data), nk: NAMEKEY[kind](data) };
        if (kind === "recipe" && data.incVat !== undefined) out[kind + ":" + id].fp130 = fpOf(Object.assign({}, data, { incVat: undefined })); // 1.3.1 — the same recipe as 1.3.0 sent it
      });
    });
    return out;
  }

  // 1.3.1 — the online copy's side of vatTickBaseline
  function vatBase() {
    var m = state.meta && state.meta.cloud; if (!m || m.vatBase) return;
    var now = snapshot(), base = m.base || {};
    Object.keys(now).forEach(function (k) { var b = base[k], f = now[k].fp130; if (b && !b.deleted && f && (f === b.fp || f === b.here)) b.v = now[k].fp; });
    m.vatBase = true;
  }

  // Records made before this device met the online copy get a cloudId: the
  // id of an online record with the same name that no record here uses yet,
  // or a new one.
  function giveIds(live, gone) {
    var m = cloudMeta(), used = {};
    ["item", "supplier", "recipe"].forEach(function (kind) {
      LIST[kind]().forEach(function (o) { if (o.cloudId) used[kind + ":" + o.cloudId] = true; });
    });
    var known = {}; // "kind|nk" -> [ids]: live ones from the base and the rows just fetched, then deleted ones
    function add(k, ids) { (known[k] = known[k] || []).push.apply(known[k], ids); }
    Object.keys(m.base).forEach(function (k) { var b = m.base[k]; if (b.nk && !b.deleted) add(k.split(":")[0] + "|" + b.nk, [k.slice(k.indexOf(":") + 1)]); });
    Object.keys(live).forEach(function (k) { add(k, live[k]); });
    var changed = false;
    ["item", "supplier", "recipe"].forEach(function (kind) {
      LIST[kind]().forEach(function (o) {
        if (o.cloudId) return;
        var data = DATA[kind](o), nk = NAMEKEY[kind](data), fp;
        var free = (known[kind + "|" + nk] || []).filter(function (id) { return !used[kind + ":" + id]; });
        // a deleted one only when this is exactly the copy that was deleted,
        // so a different record that happens to share the name is never lost
        if (!free.length) free = (gone[kind + "|" + nk] || []).filter(function (t) {
          return !used[kind + ":" + t.id] && t.fp === (fp = fp || fpOf(data));
        }).map(function (t) { return t.id; });
        o.cloudId = free[0] || newId(kind);
        used[kind + ":" + o.cloudId] = true; changed = true;
      });
    });
    return changed;
  }

  // The versions a deleted record is known to have had, as { nk, fp } pairs:
  // the server's last live version ("last"/"was", stamped by the database)
  // and the version each deleting device had ("seen").
  function deletedVersions(kind, d) {
    var out = [];
    if (!d || typeof d !== "object") return out;
    if (d.last && d.was) { try { out.push({ nk: NAMEKEY[kind](d.last), fp: d.was }); } catch (e) {} }
    (Array.isArray(d.seen) ? d.seen : []).forEach(function (v) {
      if (v && v.nk && v.fp) out.push({ nk: v.nk, fp: v.fp });
      else if (typeof v === "string" && d.nk) out.push({ nk: d.nk, fp: v }); // an earlier single value, kept in the list by the database
    });
    if (d.nk && typeof d.was === "string") out.push({ nk: d.nk, fp: d.was });   // earlier test rows
    if (d.nk && typeof d.seen === "string") out.push({ nk: d.nk, fp: d.seen });
    return out;
  }

  // ---------- applying an online record here ----------
  function applyRemote(row, local) {
    var kind = row.kind, list = LIST[kind]();
    if (row.deleted) {
      if (!local) return;
      var o = local.obj, i = list.indexOf(o);
      if (i >= 0) list.splice(i, 1);
      if (typeof deletedRemember === "function" && kind !== "order") deletedRemember(kind + "s", o, row.updated_by || "another device"); // desktop 1.2.1: kept so it can be brought back
      if (kind === "item") tombstoneAdd("items", keyOf(o.supplier, o.name), o);
      if (kind === "supplier") tombstoneAdd("suppliers", supplierKeyOf(o.name));
      if (kind === "recipe") tombstoneAdd("recipes", recipeKeyOf(o.name), o.type === "menuitem" ? "menuitem" : "batch");
      return;
    }
    var d = row.data;
    if (kind === "item" || kind === "supplier") {
      var obj = Object.assign({ id: local ? local.obj.id : uid(kind) }, clone(d), { cloudId: row.key });
      if (local) { if (local.obj.ledgerPrevName) obj.ledgerPrevName = local.obj.ledgerPrevName; list[list.indexOf(local.obj)] = obj; }
      else list.push(obj);
    } else if (kind === "recipe") {
      var rec = clone(d); rec.sid = d.sharedId || (local && local.obj.sharedId) || undefined; delete rec.sharedId;
      var r = applySharedRecipe(rec, local ? local.obj : null);
      r.cloudId = row.key;
    } else if (kind === "order") {
      var ord = clone(d);
      if (local) list[list.indexOf(local.obj)] = Object.assign(local.obj.mofWritten ? { mofWritten: local.obj.mofWritten } : {}, ord);
      else list.push(ord);
    }
  }

  // ---------- talking to Supabase ----------
  // `gen` changes whenever the signed-in account changes (sign in, sign out,
  // or another tab doing either). Work started under an older gen is dropped
  // when it finishes, so a late reply can never undo a sign-out.
  var session = null, gen = 0, settled = false;
  function readSession() { try { return JSON.parse(localStorage.getItem(SESSION_KEY) || "null"); } catch (e) { return null; } }
  session = readSession();
  function storeSession(s) { session = s; try { if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s)); else localStorage.removeItem(SESSION_KEY); } catch (e) {} }
  function signOut() { gen++; rejectRetried = false; storeSession(null); }
  function stale(g) { if (g !== gen) throw Object.assign(new Error("Signed out"), { stale: true }); }
  window.addEventListener("storage", function (e) {
    if (e.key !== SESSION_KEY) return;
    var s = readSession();
    if (!s || !session || s.uid !== session.uid) { gen++; rejectRetried = false; }
    session = s; draw();
  });

  // 1.0.7 sign-in fix — what went wrong, for the sign-in box and the error log (never the password or a token)
  function signInDetail(x, password) {
    try {
      if (!x) return "unknown";
      var msg = String(x.message || "");
      var s = x.status ? "HTTP " + x.status + (msg && msg !== "HTTP " + x.status ? " \u2014 " + msg : "")
        : (x.name && x.name !== "Error" ? String(x.name) + ": " : "") + (msg || String(x));
      if (password) s = s.split(password).join("\u2022\u2022\u2022");          // never the password, even if a server repeats it
      s = s.replace(/eyJ[\w-]+\.[\w-]+(\.[\w-]+)?/g, "\u2022\u2022\u2022")      // nor anything shaped like a token
        .replace(/\b(sb_[a-z]+_|token[=:]\s*)[\w.-]+/gi, "$1\u2022\u2022\u2022");
      return s.slice(0, 300) + (typeof navigator !== "undefined" && navigator.onLine === false ? " (this device says it is offline)" : "");
    } catch (e) { return "unknown"; }
  }
  function authCall(grant, body, g) {
    return fetch(URL_BASE + "/auth/v1/token?grant_type=" + grant, {
      method: "POST", headers: { apikey: KEY, "Content-Type": "application/json" }, body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok || !j.access_token) { var e = new Error(j.error_description || j.msg || j.error || ("HTTP " + r.status)); e.status = r.status; throw e; }
        stale(g);
        var u = j.user || {};
        storeSession({ access: j.access_token, refresh: j.refresh_token, expires: Date.now() + (j.expires_in || 3600) * 1000,
          uid: u.id || (session && session.uid) || "", email: u.email || (session && session.email) || "" });
        return session;
      });
    });
  }
  function token(g) {
    stale(g);
    if (!session) return Promise.reject(Object.assign(new Error("Not signed in"), { status: 401 }));
    if (Date.now() < session.expires - 60000) return Promise.resolve(session.access);
    return authCall("refresh_token", { refresh_token: session.refresh }, g).then(function (s) { return s.access; })
      .catch(function (e) { if ((e.status === 400 || e.status === 401) && g === gen) signOut(); throw e; });
  }
  function api(path, opts, g) {
    return token(g).then(function (t) {
      var h = Object.assign({ apikey: KEY, Authorization: "Bearer " + t, "Content-Type": "application/json" }, (opts && opts.headers) || {});
      return fetch(TABLE + path, Object.assign({}, opts, { headers: h }));
    }).then(function (r) {
      if (r.status === 401 && g === gen) signOut();
      if (!r.ok) return r.text().then(function (t) { var e = new Error("HTTP " + r.status + " " + t.slice(0, 200)); e.status = r.status; throw e; });
      stale(g);
      return r.text().then(function (t) { return t ? JSON.parse(t) : null; }); // an upload answers with no body
    });
  }
  function pullSince(rev, g) {
    var rows = [];
    function page(after) {
      return api("?select=kind,key,data,fp,deleted,rev,updated_by&rev=gt." + after + "&order=rev.asc&limit=1000", null, g).then(function (got) {
        rows = rows.concat(got);
        return got.length === 1000 ? page(got[got.length - 1].rev) : rows;
      });
    }
    return page(rev);
  }
  // Sends the changes in batches. Each change's new agreed state is only
  // recorded once its batch has been accepted, so anything that didn't go up
  // is tried again next time.
  function push(out, base, g, info) {
    var chunks = []; for (var i = 0; i < out.length; i += 500) chunks.push(out.slice(i, i + 500));
    return chunks.reduce(function (p, c) {
      return p.then(function () {
        return api("?on_conflict=owner,kind,key&select=kind,key,fp,deleted", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=representation" },
          body: JSON.stringify(c.map(function (x) { return x.row; })) }, g)
          .then(function (back) {
            // only what the server says it now holds counts as agreed
            var got = {}; (Array.isArray(back) ? back : []).forEach(function (r) { got[r.kind + ":" + r.key] = r; });
            var missing = 0, rejected = 0;
            c.forEach(function (x) {
              var r = got[x.k];
              if (!r) { missing++; return; }
              if (r.fp === x.row.fp && !!r.deleted === x.row.deleted) base[x.k] = x.nb;
              else rejected++; // the server kept something else (a deletion it won't undo); fetched straight after
            });
            info.rejected += rejected;
            if (missing) throw new Error("The online copy didn't confirm " + missing + " change" + (missing === 1 ? "" : "s") + "; will retry");
          });
      });
    }, Promise.resolve());
  }

  // Ingredients and finished items that came in before their item did are
  // linked once the item is here.
  function relink() {
    if (typeof resolveSharedItemRef !== "function") return;
    state.recipes.forEach(function (r) {
      (r.ingredients || []).forEach(function (g) { if (!g.itemId && g.sharedRef) { var id = resolveSharedItemRef(g.sharedRef); if (id) { g.itemId = id; delete g.customName; delete g.sharedRef; g.customCostPerGramOrEach = null; } } });
      if (!r.completedItemId && r.sharedCompleted) { var cid = resolveSharedItemRef(r.sharedCompleted); if (cid) { r.completedItemId = cid; delete r.sharedCompleted; } }
    });
  }

  // 1.3.0 — what people can see of a record; the rest is the app's own bookkeeping
  function seenFp(kind, data) {
    var d = clone(data);
    if (kind === "recipe") ["sharedId", "aka", "old", "oldCodes"].forEach(function (f) { delete d[f]; });
    return fpOf(d);
  }
  function labelOf(kind, d) { d = d || {}; return kind === "order" ? "order for " + (d.supplier || "a supplier") : String(d.name || "").trim() || "no name"; }
  // 1.3.0 — straight after records are taken in. Two devices can hold the same record with a small hidden
  // difference (a supplier spelt another way, another hidden id), so what is here now isn't exactly what came in.
  // This device's version is still sent, but only once: if it is the one sent last time, the other device has had it
  // and answered, and sending it again would go round for ever (MORNAY SAUCE, December 2026). It is noted as "here"
  // and only goes up again after a real change.
  // taken: { "kind:id": the record as it was here before, or null }. Returns the ones that changed something people can see.
  function settleTaken(taken, base) {
    var keys = Object.keys(taken), out = [];
    if (!keys.length) return out;
    relink();
    if (typeof tidyBeforeSave === "function") tidyBeforeSave();
    var now = snapshot();
    keys.forEach(function (k) {
      var n = now[k], b = base[k], was = taken[k];
      if (!n) return;
      if (b && !b.deleted && n.fp !== b.fp && n.fp === b.mine) b.here = n.fp;
      if (!was || seenFp(n.kind, was.data) !== seenFp(n.kind, n.data)) out.push({ kind: n.kind, label: labelOf(n.kind, n.data) });
    });
    return out;
  }

  // ---------- 1.2.7: what's already here, and the careful join ----------
  // Loose keys: a supplier spelt CHEQUERS_KITCHEN, CHEQUERS.KITCHEN or Chequers Kitchen is one supplier.
  function looseItemKey(d) { return typeof itemLooseKeyPlain === "function" ? itemLooseKeyPlain(d.supplier, d.name) : keyOf(d.supplier, d.name); }
  function looseSupplierKey(n) { var k = typeof ledgerSupplierKey === "function" ? ledgerSupplierKey(n) : ""; return k || String(n || "").trim().toLowerCase(); }
  function whatsHere() {
    var h = { items: {}, suppliers: {}, recipes: {}, tombItems: {} };
    // each points at the record here ("kind:id"), so a twin that is being deleted in the same pull doesn't count
    h.itemCodes = {};
    state.items.forEach(function (it) { var lk = looseItemKey(it); h.items[lk] = "item:" + (idOf("item", it) || ""); h.itemCodes[lk] = it.productCode || ""; });
    (state.suppliers || []).forEach(function (sp) { h.suppliers[looseSupplierKey(sp.name)] = "supplier:" + (idOf("supplier", sp) || ""); });
    state.recipes.forEach(function (r) { try { h.recipes[NAMEKEY.recipe(recipeData(r))] = "recipe:" + (idOf("recipe", r) || ""); } catch (e) {} });
    try {
      var tb = ensureTombstoneStore().items;
      Object.keys(tb).forEach(function (k) { var i = k.indexOf("||"); if (i > 0) h.tombItems[looseItemKey({ supplier: k.slice(0, i), name: k.slice(i + 2) })] = true; });
    } catch (e) {}
    return h;
  }
  function noteHere(h, r) {
    var d = r.data || {};
    if (r.kind === "item") { h.items[looseItemKey(d)] = true; if (h.itemCodes) h.itemCodes[looseItemKey(d)] = d.productCode || ""; }
    else if (r.kind === "supplier") h.suppliers[looseSupplierKey(d.name)] = true;
    else if (r.kind === "recipe") h.recipes[NAMEKEY.recipe(d)] = true;
  }
  // Why an online record that this device has never seen is left out: "deleted" (deleted here on
  // purpose; only trusted on a careful join, where this device has no agreed state to go by) or
  // "double" (already here: same item or supplier under another spelling, same recipe name, or an
  // order with the same supplier, day, items and total).
  function skipWhy(r, careful, h, latest) {
    var d = r.data || {};
    var twin = function (t) { return !!t && !(typeof t === "string" && latest && latest[t] && latest[t].deleted); };
    try {
      if (r.kind === "order") {
        if ((state.meta.deletedOrderIds || {})[r.key] || (state.meta.sharedDeleted || {})["order:" + r.key]) return "deleted";
        // a copy with an invoice amount on it is never a double here (it could belong to an order that isn't here yet)
        var x = typeof orderHasPvLine === "function" && orderHasPvLine(d) ? null : orderDoubleOf(d, state.orders.filter(function (o) { return o && twin("order:" + o.id); }));
        if (x) { if (typeof mergeDoubleOrder === "function") mergeDoubleOrder(x, d); return "double"; }
        return "";
      }
      if (r.kind === "item") {
        var lk = looseItemKey(d);
        // the same item only when the product codes match, or neither has one
        var c1 = String((h.itemCodes && h.itemCodes[lk]) || "").trim().toLowerCase(), c2 = String(d.productCode || "").trim().toLowerCase();
        if (twin(h.items[lk]) && c1 === c2) return "double";
        if (careful) {
          var exact = tombstoned("items", keyOf(d.supplier, d.name)), loose = !exact && h.tombItems[lk];
          // deleted here under this spelling; or under another spelling, when that's surely the same item (no code
          // online, or the deleted one's code is known and the same). Otherwise it is asked about in the box.
          if (exact && !deletedOtherCode(d, lk)) return "deleted";
          if (loose && !deletedOtherCode(d, lk) && (!String(d.productCode || "").trim() || deletedSameCode(d, lk))) return "deleted";
        }
        return "";
      }
      if (r.kind === "supplier") {
        if (twin(h.suppliers[looseSupplierKey(d.name)])) return "double";
        if (careful && tombstoned("suppliers", supplierKeyOf(d.name))) return "deleted";
        return "";
      }
      if (r.kind === "recipe") {
        if (twin(h.recipes[NAMEKEY.recipe(d)])) return "double";
        if (careful && tombstoned("recipes", recipeKeyOf(d.name)) && recipeDeletedAs(d)) return "deleted";
      }
    } catch (e) {}
    return "";
  }
  // 1.2.7 — a double left out here is kept aside (at most 3000), in case its twin here is later taken away
  function park(m, r) {
    m.parked = m.parked || {};
    if (Object.keys(m.parked).length >= 3000) return;
    m.parked[r.kind + ":" + r.key] = { kind: r.kind, key: r.key, data: r.data, fp: r.fp, deleted: false };
  }
  // An item deleted here whose kept copy had a product code is a different item from one with another code.
  // Deletions with no kept copy (from before 1.2.1) go by name, as before.
  function deletedOtherCode(d, lk) {
    try {
      var c = String(d.productCode || "").trim().toLowerCase(); if (!c) return false;
      var codes = [], ic = state.meta.itemTombCodes || {};
      Object.keys(ic).forEach(function (k) { var i = k.indexOf("||"); if (i > 0 && tombstoned("items", k) && looseItemKey({ supplier: k.slice(0, i), name: k.slice(i + 2) }) === lk) codes.push(String(ic[k] || "").trim().toLowerCase()); }); // only items still deleted
      if (codes.length) return codes.every(function (c2) { return c2 && c2 !== c; }); // kept with the tombstone itself
      var seen = (typeof deletedList === "function" ? deletedList() : []).filter(function (x) { return x && x.kind === "items" && looseItemKey({ supplier: x.supplier, name: x.name }) === lk; });
      if (!seen.length) return false;
      return seen.every(function (x) { var c2 = String(x.data && x.data.productCode || "").trim().toLowerCase(); return c2 && c2 !== c; });
    } catch (e) { return false; }
  }
  // the item deleted here under another spelling is known to have this same product code
  function deletedSameCode(d, lk) {
    try {
      var c = String(d.productCode || "").trim().toLowerCase(), ic = state.meta.itemTombCodes || {}, same = false;
      if (!c) return false;
      Object.keys(ic).forEach(function (k) { var i = k.indexOf("||"); if (i > 0 && tombstoned("items", k) && looseItemKey({ supplier: k.slice(0, i), name: k.slice(i + 2) }) === lk && String(ic[k] || "").trim().toLowerCase() === c) same = true; });
      if (same) return true;
      return (typeof deletedList === "function" ? deletedList() : []).some(function (x) { return x && x.kind === "items" && looseItemKey({ supplier: x.supplier, name: x.name }) === lk && String(x.data && x.data.productCode || "").trim().toLowerCase() === c; });
    } catch (e) { return false; }
  }
  // A batch recipe and a menu item can share a name: a recipe deleted here only counts for the same type.
  // Deletions from before 1.2.1 didn't keep the type, so for those the name is enough.
  function recipeDeletedAs(d) {
    try {
      var nm = recipeKeyOf(d.name), ty = d.type === "menuitem" ? "menuitem" : "batch";
      var tt = (state.meta.recipeTombTypes || {})[nm];
      if (tt) return !!tt[ty];
      var seen = (typeof deletedList === "function" ? deletedList() : []).filter(function (x) { return x && x.kind === "recipes" && x.key === nm && x.rtype; });
      return !seen.length || seen.some(function (x) { return x.rtype === ty; });
    } catch (e) { return true; }
  }
  // The box on a careful join: what the online copy has that this device doesn't, and a choice.
  // Resolves "add" or "keep". Nothing is changed until a button is clicked.
  function askJoin(rows, g) {
    return new Promise(function (resolve) {
      var n = { item: 0, supplier: 0, recipe: 0, order: 0 }, bySup = {};
      rows.forEach(function (r) {
        n[r.kind]++;
        if (r.kind === "item") { var sp = (typeof supplierDisplayName === "function" ? supplierDisplayName(r.data.supplier) : r.data.supplier) || "Unassigned"; bySup[sp] = (bySup[sp] || 0) + 1; }
      });
      var plural = function (c, one, many) { return c + " " + (c === 1 ? one : many); };
      var lines = [];
      if (n.item) lines.push(plural(n.item, "item", "items") + " on the Order Sheet");
      if (n.recipe) lines.push(plural(n.recipe, "recipe", "recipes"));
      if (n.order) lines.push(plural(n.order, "saved order", "saved orders"));
      if (n.supplier) lines.push(plural(n.supplier, "supplier", "suppliers"));
      var sups = Object.keys(bySup).sort(function (a, b) { return bySup[b] - bySup[a] || a.localeCompare(b); });
      var old = document.getElementById("cloud-join"); if (old) old.remove();
      var wrap = document.createElement("div"); wrap.id = "cloud-join";
      wrap.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:10001;display:flex;align-items:center;justify-content:center;padding:16px";
      var box = document.createElement("div");
      box.style.cssText = "background:#fff;color:#222;border-radius:12px;max-width:460px;width:100%;max-height:90vh;overflow:auto;padding:20px;font:14px/1.45 -apple-system,'Segoe UI',sans-serif;box-shadow:0 10px 40px rgba(0,0,0,.25)";
      box.innerHTML = '<h3 style="margin:0 0 8px;font-size:16px">The online copy has things this computer doesn\'t</h3>' +
        '<p style="margin:0 0 8px">Before they are added here, check they should be:</p><ul class="cj-list" style="margin:0 0 10px;padding-left:20px"></ul>' +
        '<details class="cj-sups" style="margin:0 0 12px"><summary style="cursor:pointer">Items by supplier</summary><ul style="margin:6px 0 0;padding-left:20px"></ul></details>' +
        '<p style="margin:0 0 6px"><b>Add them</b>: they are added here too.</p>' +
        '<p style="margin:0 0 14px"><b>Keep this computer\'s data</b>: they are not added, and they are taken off the online copy, so the iPads and the web app match this computer.</p>' +
        '<div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap"><button type="button" id="cloud-join-keep">Keep this computer\'s data</button><button type="button" id="cloud-join-add" style="background:#166e30;color:#fff;border:0">Add them</button></div>';
      var ul = box.querySelector(".cj-list");
      lines.forEach(function (t) { var li = document.createElement("li"); li.textContent = t; ul.appendChild(li); });
      var su = box.querySelector(".cj-sups ul");
      if (!sups.length) box.querySelector(".cj-sups").remove();
      sups.forEach(function (sp) { var li = document.createElement("li"); li.textContent = sp + ": " + bySup[sp]; su.appendChild(li); });
      box.querySelectorAll("button").forEach(function (b) { b.style.padding = b.style.padding || "8px 14px"; b.style.borderRadius = "8px"; b.style.cursor = "pointer"; if (!b.style.border) b.style.border = "1px solid #ccc"; if (!b.style.background) b.style.background = "#fff"; });
      var done = function (c) { wrap.remove(); resolve(c); };
      box.querySelector("#cloud-join-add").onclick = function () { done("add"); };
      box.querySelector("#cloud-join-keep").onclick = function () { done("keep"); };
      wrap.appendChild(box); document.body.appendChild(wrap);
      setStatus("syncing");
      var watch = setInterval(function () { if (g !== gen) { clearInterval(watch); wrap.remove(); resolve("keep"); } }, 1000); // signed out meanwhile: the result is dropped (stale)
      var oldDone = done; done = function (c) { clearInterval(watch); oldDone(c); };
    });
  }
  // One line in the error log when this device joins the online copy or takes things in from it
  function reportSync(join, took, skipped, kept, removedOnline, choice) {
    try {
      var tookN = took.item + took.supplier + took.recipe + took.order + took.removed, skipN = skipped.deleted + skipped.double;
      if (!join && !tookN && !skipN) return;
      var parts = [];
      var cnt = function (c, one, many) { return c + " " + (c === 1 ? one : many); };
      parts.push("took in " + cnt(took.item, "item", "items") + ", " + cnt(took.recipe, "recipe", "recipes") + ", " + cnt(took.order, "order", "orders") + ", " + cnt(took.supplier, "supplier", "suppliers") +
        (took.removed ? ", " + took.removed + " deleted on another device" : ""));
      if (skipN) parts.push("left out " + skipped.deleted + " deleted here and " + skipped.double + " already here (taken off the online copy too)");
      if (choice === "keep") parts.push("chose Keep this computer's data: " + kept + " not added and taken off the online copy");
      else if (choice === "add") parts.push("chose Add them");
      var msg = (join ? "Joined the online copy: " : "Online copy: ") + parts.join("; ");
      var who = (typeof computerName === "function" && computerName()) || computer();
      if (window.desktopErrorLog && typeof window.desktopErrorLog.write === "function") Promise.resolve(window.desktopErrorLog.write("Online copy", msg, join ? "join" : "sync", who)).catch(function () {});
      lastReport = msg;
      if (skipN && typeof toast === "function") toast("A116", "Online copy: left out " + skipN + " thing" + (skipN === 1 ? "" : "s") + " that " + (skipN === 1 ? "was" : "were") + " deleted here or already here, and took " + (skipN === 1 ? "it" : "them") + " off the online copy too");
    } catch (e) {}
  }
  var lastReport = "";

  // ---------- one sync ----------
  var running = null, queued = null, rejectRetried = false, status = { state: "idle", at: null, error: "" };
  var APPLY_ORDER = { item: 0, supplier: 1, recipe: 2, order: 3 };

  // This device's ledger belongs to one online account. Another account's
  // sign-in never syncs it, so one business's data can't go to another.
  function accountProblem(m) {
    if (!session) return "";
    if (m.accountId) return m.accountId === session.uid ? "" : (m.account || "another account");
    if (m.account && m.account !== session.email) return m.account; // linked before ids were kept
    return "";
  }

  function syncOnce() {
    // already syncing: one more sync follows it, and the caller waits for that
    if (running) { if (!queued) queued = running.then(function () { queued = null; return syncOnce(); }); return queued; }
    if (!session) { setStatus("signed-out"); return Promise.resolve(); }
    if (typeof navigator !== "undefined" && navigator.onLine === false) { setStatus("offline"); return Promise.resolve(); }
    var m = cloudMeta(), g = gen;
    var other = accountProblem(m);
    if (other) { problem("C501", "This device's ledger is linked to " + other + ". Sign out and sign in with that account."); return Promise.resolve(); }
    if (!m.accountId && session.uid) { m.accountId = session.uid; m.account = session.email; }
    vatBase(); if (typeof vatTickBaseline === "function") vatTickBaseline(); // 1.3.1
    setStatus("syncing");
    var changed = false, applied = 0, conflicts = 0, sent = 0, info = { rejected: 0 }, changes = []; // changes: 1.3.0, the names for A118
    var clash = []; // 1.3.1 — recipes two devices changed
    var twinGone = false; // 1.2.7 — a record here was taken off as a double by another device
    var took = { item: 0, supplier: 0, recipe: 0, order: 0, removed: 0 }, skipped = { deleted: 0, double: 0 }, kept = 0, removedOnline = 0, joinChoice = "", wasJoin = !m.lastRev || !!m.rejoin; // 1.2.7
    running = pullSince(m.lastRev, g).then(function (rows) {
      stale(g);
      if (noteDevices(rows, m)) changed = true; // 1.2.9 — the names in use on every device
      if (noteOrderSettings(rows, m)) changed = true; // 1.3.1
      // 1.2.7 — a careful join: this device's first sync, or its first after Restore everything
      var firstMeeting = !m.lastRev || !!m.rejoin;
      // first meetings: give local records the ids of same-named online ones,
      // live ones first, then (on this device's very first sync) deleted ones
      var live = {}, gone = {};
      rows.forEach(function (r) {
        if (r.kind === "order" || !NAMEKEY[r.kind]) return;
        if (r.deleted) {
          if (firstMeeting) deletedVersions(r.kind, r.data).forEach(function (v) {
            var k = r.kind + "|" + v.nk; (gone[k] = gone[k] || []).push({ id: r.key, fp: v.fp });
          });
          return;
        }
        var nk = r.data ? NAMEKEY[r.kind](r.data) : null;
        if (nk) (live[r.kind + "|" + nk] = live[r.kind + "|" + nk] || []).push(r.key);
      });
      if (giveIds(live, gone)) changed = true;
      var local = snapshot(), base = m.base, maxRev = m.lastRev;
      var latest = {}; rows.forEach(function (r) { latest[r.kind + ":" + r.key] = r; if (r.rev > maxRev) maxRev = r.rev; });
      var here = whatsHere(), hasData = !!(state.items.length || state.orders.length || state.recipes.length);
      var incoming = [];
      var taken = {};
      function take(r, l) {
        applyRemote(r, l); applied++; changed = true;
        if (r.deleted) { took.removed++; changes.push(labelOf(r.kind, l && l.data) + " (deleted)"); }
        else { taken[r.kind + ":" + r.key] = l || null; noteHere(here, r); }
      }
      function settle() { settleTaken(taken, base).forEach(function (c) { took[c.kind]++; changes.push(c.label); }); taken = {}; }

      // 1. online changes (items before recipes, so ingredients can link)
      Object.keys(latest).filter(function (k) { return KINDS.indexOf(latest[k].kind) >= 0; })
        .sort(function (a, b) { return APPLY_ORDER[latest[a].kind] - APPLY_ORDER[latest[b].kind]; })
        .forEach(function (k) {
          var r = latest[k], b = base[k], l = local[k];
          var rfp = r.deleted ? "deleted" : r.fp, bfp = b ? (b.deleted ? "deleted" : b.fp) : null;
          // nothing new online (but a deletion still applies to a record brought back here, e.g. by Undo)
          if (rfp === bfp && !(r.deleted && l)) return;
          if (r.deleted) { // a deletion wins over an edit made here
            var dupDel = !!(r.data && r.data.dup);
            if (m.parked && m.parked[k] && !dupDel) { delete m.parked[k]; changed = true; } // the parked copy itself was deleted on purpose
            if (l && dupDel) twinGone = true;
            if (l) take(r, l);
            base[k] = { fp: "deleted", nk: (r.data && r.data.nk) || (b && b.nk) || (l && l.nk) || null, deleted: true };
            changed = true; return;
          }
          if (!l && b && !b.deleted) return; // deleted here: the deletion goes up below
          if (l && l.fp === r.fp) { base[k] = { fp: r.fp, nk: l.nk }; changed = true; return; } // already the same
          if (l && (!b || b.deleted || (l.fp !== b.fp && l.fp !== b.here && l.fp !== b.v))) { // changed here too: this device's version goes up below
            if (r.kind === "order" && r.data && l.obj && typeof mergeOrderPrices === "function" && mergeOrderPrices(l.obj, r.data)) { changed = true; applied++; changes.push(labelOf("order", r.data)); } // 1.2.5 — keeping the other device's Price varies prices (and redrawing)
            if (r.kind === "recipe" && !recipeVersionsHad[recipeContentText(r.data)] && keepOtherRecipe(l.obj, r.data, r.updated_by)) { clash.push(l.data.name || ""); changed = true; applied++; } // 1.3.1 — the other version is kept to look at (and drawn)
            conflicts++; return;
          }
          if (!l && !b) { // 1.2.7 — new online and never seen on this device
            var why = skipWhy(r, firstMeeting, here, latest);
            if (why) { // deleted here, or already here under another spelling or id: left out
              skipped[why]++; changed = true;
              // taken off the online copy below only when deleted here, or on a careful join: a double met in
              // everyday sharing is just left out here, as another device may hold the twin the other way round
              if (why === "deleted" || firstMeeting) base[k] = { fp: r.fp, nk: NAMEKEY[r.kind](r.data), dup: why === "double" };
              if (why === "double") park(m, r); // kept aside: it comes back if its twin here is taken away as a double
              return;
            }
            if (firstMeeting && hasData) { incoming.push(k); return; } // asked about below, never merged in blind
          }
          take(r, l);
          base[k] = { fp: r.fp, nk: NAMEKEY[r.kind](r.data), mine: (b && b.mine) || undefined };
        });
      settle(); // now, before anyone can change anything

      // 1.2.7 — a careful join with things online that this device doesn't have: the person chooses
      var decided = incoming.length ? askJoin(incoming.map(function (k) { return latest[k]; }), g) : Promise.resolve("add");
      return decided.then(function (choice) {
        stale(g);
        joinChoice = incoming.length ? choice : "";
        // the ledger may have brought some in while the box was open: look again at what's here
        var hereNow = incoming.length ? snapshot() : {};
        if (incoming.length) here = whatsHere();
        incoming.forEach(function (k) {
          var r = latest[k];
          if (hereNow[k]) { // here now, same id: nothing to add or delete; the newer Price varies prices are kept
            if (r.kind === "order" && hereNow[k].obj) {
              if (typeof mergeOrderPrices === "function") mergeOrderPrices(hereNow[k].obj, r.data);
              if (typeof mergeDoubleOrder === "function") mergeDoubleOrder(hereNow[k].obj, r.data); // lines without the Price varies mark here, or in another place
            }
            base[k] = { fp: r.fp, nk: NAMEKEY[r.kind](r.data) }; changed = true; return;
          }
          if (choice === "add") {
            var tg = typeof tidyGoneV127 === "object" ? tidyGoneV127 : {};
            if (tg[r.kind + ":" + r.key]) { kept++; base[k] = { fp: r.fp, nk: NAMEKEY[r.kind](r.data) }; changed = true; return; } // taken off by the 1.2.7 tidy while the box was open: stays off, and goes off online too below
            if (skipWhy(r, false, here, latest)) { park(m, r); skipped.double++; base[k] = { fp: r.fp, nk: NAMEKEY[r.kind](r.data), dup: true }; changed = true; return; } // a double of one just added
            take(r, null);
          } else kept++;
          base[k] = { fp: r.fp, nk: NAMEKEY[r.kind](r.data) }; changed = true; // kept here only: the deletion goes up below
        });
        // 1.2.7 — a twin here was taken off as a double elsewhere: a parked copy whose twin has gone comes back,
        // so two devices each tidying away the other's copy can't lose both
        if (twinGone && m.parked) {
          var nowHere = snapshot(), h2 = whatsHere();
          // copies still live online first (left out in everyday sharing), then ones this device took off itself
          Object.keys(m.parked).sort(function (a, b) { return (base[a] ? 1 : 0) - (base[b] ? 1 : 0); }).forEach(function (k) {
            var p = m.parked[k];
            if (nowHere[k]) { delete m.parked[k]; changed = true; return; }
            if (skipWhy(p, false, h2, latest)) return;
            // the online copy keeps a deleted id deleted, so it comes back under a new id and goes up as a new record
            var nk2 = p.kind === "order" ? uid("order") : newId(p.kind), d2 = clone(p.data || {});
            if (p.kind === "order") d2.id = nk2;
            var p2 = { kind: p.kind, key: nk2, data: d2, fp: p.fp, deleted: false };
            applyRemote(p2, null); applied++; changed = true; noteHere(h2, p2); changes.push(labelOf(p2.kind, d2));
            delete m.parked[k];
          });
        }
        settle();
        if (applied) relink();
        if (takeCourses(rows, m)) changed = true; // 1.3.5.2 — the dishes are in by now
        // 1.3.5.2 — only devices saying they are still there: nothing to save now (it is asked for again after a restart)
        if (maxRev !== m.lastRev) { m.lastRev = maxRev; if (!rows.every(function (r) { return r.kind === "meta" && String(r.key).indexOf("device:") === 0; })) changed = true; }

        // 2. this device's changes and deletions, compared with the agreed state
        var now = snapshot(), out = [];
        Object.keys(now).forEach(function (k) {
          var n = now[k], b = base[k];
          if (b && !b.deleted && (b.fp === n.fp || b.here === n.fp)) return;
          out.push({ k: k, nb: { fp: n.fp, nk: n.nk, mine: n.fp },
            row: { kind: n.kind, key: n.id, data: n.data, fp: n.fp, deleted: false, updated_by: computer() } });
        });
        Object.keys(base).forEach(function (k) {
          var b = base[k]; if (b.deleted || now[k]) return;
          var kind = k.slice(0, k.indexOf(":")), id = k.slice(k.indexOf(":") + 1);
          out.push({ k: k, nb: { fp: "deleted", nk: b.nk || null, deleted: true },
            row: { kind: kind, key: id, data: b.nk ? { nk: b.nk, seen: [{ nk: b.nk, fp: b.fp }], dup: !!b.dup } : (b.dup ? { dup: true } : null), fp: "deleted", deleted: true, updated_by: computer() } });
          removedOnline++;
        });
        sent = out.length;
        if (out.length) changed = true;
        return push(out, base, g, info).then(function () { return sendOrderSettings(m, g); }) // 1.3.1
          .then(function () { return sendCourses(m, g); }).then(function (some) { if (some) changed = true; }); // 1.3.5.2
      });
    }).then(function () {
      // 1.3.1 — this device's letter is taken, and told to the others, before its first order
      var hadLetter = !!readJsonKey(ORDER_LETTER_KEY);
      if (!checkOrderLetter() && !hadLetter && !info.rejected && orderNumberSettings().mode !== "never") { settled = true; orderLetter(); lastAnnounce = 0; }
      var retry = info.rejected && !rejectRetried;
      rejectRetried = !!info.rejected;
      if (info.rejected && !retry) { problem("B278", "The online copy kept " + info.rejected + " deletion" + (info.rejected === 1 ? "" : "s") + " over changes made here"); return; }
      if (retry) {
        // edits to records deleted elsewhere: say so, and fetch the deletions now (once)
        if (typeof toast === "function") toast("B279", "Online copy: " + info.rejected + " change" + (info.rejected === 1 ? " was" : "s were") + " not kept because " + (info.rejected === 1 ? "that record was" : "those records were") + " deleted on another device");
        setTimeout(syncOnce, 0);
      }
      if (m.rejoin) { delete m.rejoin; changed = true; } // 1.2.7 — the careful join is done
      reportSync(wasJoin, took, skipped, kept, removedOnline, joinChoice);
      if (!info.rejected) settled = true; // 1.2.7 — the one-off tidy waits for this
      announceDevice(false); // 1.2.9
      tellNameClash(); // 1.3.5.1
      sayRecipeClash(clash); // 1.3.1
      setStatus(info.rejected ? "syncing" : "synced", "", { applied: applied, changes: changes, sent: sent, conflicts: conflicts });
    }, function (e) {
      if (e && e.stale) return;
      if (session) problem("B280", "Couldn't sync with the online copy, will retry: " + (e && e.message ? e.message : String(e)));
      else setStatus("signed-out");
    }).then(function () {
      try {
        if (changed) { // saved even after a sign-out, so the ledger and its agreed state stay together
          quietPersist();
          if (applied) { try { renderAll(); } catch (e) {} }
        }
      } catch (e) {
        problem("C503", "Couldn't save on this device: " + (e && e.message ? e.message : String(e)));
      } finally {
        running = null;
      }
    });
    return running;
  }

  // 1.2.9 — NAMES IN USE: each device that syncs keeps one line online (kind "meta", key "device:<id>") with its
  // name, its kind and when it last synced, so every device sees the same names. "Free up name" marks another
  // device's line freed (never deleted: the online copy keeps a deleted line deleted for good). A device that
  // finds its own name freed is still in use: it keeps the name and puts its line back (1.3.5.1).
  // 1.3.5.2 — the line also says the app version, and "out" once someone signs out here. It is sent every 30 minutes, so
  // Simon can see in Supabase which devices are signed in (Who is signed in.sql). Nothing in the app shows it.
  var lastAnnounce = 0, ANNOUNCE_MS = 30 * 60 * 1000;
  function myDeviceId() { return typeof computerId === "function" ? computerId() : ""; }
  function noteDevices(rows, m) {
    var any = false, mine = myDeviceId();
    m.devices = m.devices || {};
    rows.forEach(function (r) {
      if (r.kind !== "meta" || String(r.key).indexOf("device:") !== 0 || r.deleted || !r.data) return;
      var id = String(r.key).slice(7), d = r.data;
      var wasD = m.devices[id] || {}; // 1.3.1 — the order letter stays this device's for good, also when an older app writes the line without it
      m.devices[id] = { name: String(d.name || ""), kind: String(d.kind || ""), at: String(d.at || ""), freed: !!d.freed, by: String(r.updated_by || ""), letter: String(d.letter || wasD.letter || ""), letterAt: String(d.letterAt || wasD.letterAt || ""), run: d.run || wasD.run || null, ledger: d.ledger && d.ledger.at ? { at: String(d.ledger.at), file: String(d.ledger.file || ""), folder: String(d.ledger.folder || "") } : null }; // 1.3.5.1 — ledger
      if (id === mine) {
        if (d.run) raiseOrderRun(d.run); // this device's own count, if its storage was cleared or an older backup put back
        if (d.letter && !readJsonKey(ORDER_LETTER_KEY)) lsSet(ORDER_LETTER_KEY, JSON.stringify({ letter: String(d.letter), since: String(d.letterAt || ""), by: id }));
      }
      var strip = function (x) { return stable(Object.assign({}, x, { at: "" })); };
      if (strip(wasD) !== strip(m.devices[id])) any = true; // 1.3.5.2 — a new "last seen" alone isn't worth saving everything for
      if (id === mine && d.freed) {
        lastAnnounce = 0; // 1.3.5.1 — this device is still in use, so it keeps its name: the end of this sync says so online
      }
    });
    return any;
  }
  function deviceRow(id, data) {
    return { kind: "meta", key: "device:" + id, data: data, fp: fpOf(data), deleted: false, updated_by: computer() };
  }
  function putDeviceRow(id, data) {
    return api("?on_conflict=owner,kind,key", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify([deviceRow(id, data)]) }, gen);
  }
  // 1.3.1 — the order number settings are the same on every device: one line (kind "meta", key "settings:orders"), the newest wins
  var ORDERS_KEY = "settings:orders";
  function noteOrderSettings(rows, m) {
    var any = false;
    rows.forEach(function (r) {
      if (r.kind !== "meta" || r.key !== ORDERS_KEY || r.deleted || !r.data) return;
      var here = state.meta.orderNumbers || {};
      if (String(r.data.at || "") > String(here.at || "")) { state.meta.orderNumbers = { mode: String(r.data.mode || ""), start: String(r.data.start || ""), at: String(r.data.at) }; any = true; }
      m.ordersSent = String(r.data.at || "");
    });
    return any;
  }
  function sendOrderSettings(m, g) {
    var s = state.meta.orderNumbers;
    if (!s || !s.at || s.at <= (m.ordersSent || "")) return Promise.resolve();
    var data = { mode: s.mode, start: s.start, at: s.at };
    return api("?on_conflict=owner,kind,key", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify([{ kind: "meta", key: ORDERS_KEY, data: data, fp: fpOf(data), deleted: false, updated_by: computer() }]) }, g)
      .then(function () { m.ordersSent = data.at; });
  }

  // 1.3.5.2 — COURSES: what each Menu Item Recipe is on the menu, and the order of the By course list, on every device. A line
  // for each dish (kind "meta", key "course:<cloudId>") and one for the order. Apps before 1.3.5.2 leave these lines alone.
  // m.courses is what this device and the online copy last agreed; m.courseWait is lines whose dish isn't here yet.
  var COURSE = "course:", COURSE_ORDER = "settings:courseorder";
  function coursePrint(k, d) { return k === COURSE_ORDER ? rcOrderPrint(d) : String((d && d.course) || ""); }
  function coursesHere() {
    var o = {};
    mmMenuRecipes().forEach(function (r) { if (r.cloudId) o[COURSE + r.cloudId] = { course: mmCourseOf(r), name: r.name || "" }; });
    o[COURSE_ORDER] = rcOrder();
    return o;
  }
  function takeCourses(rows, m) {
    var wait = Object.assign({}, m.courseWait), base = m.courses = m.courses || {}, set = [];
    rows.forEach(function (r) { if (r.kind === "meta" && !r.deleted && r.data && (r.key === COURSE_ORDER || String(r.key).indexOf(COURSE) === 0)) wait[r.key] = r.data; });
    var keys = Object.keys(wait); if (!keys.length) return false;
    var here = coursesHere(), any = false;
    keys.forEach(function (k) {
      if (!here[k]) return; // its dish hasn't come in yet
      var L = coursePrint(k, here[k]), R = coursePrint(k, wait[k]), B = base[k] || "";
      if (L !== R && L === B) set.push([k, wait[k]]); // changed only there. Changed here too: this device's goes up below
      if (B !== R) { base[k] = R; any = true; }
      delete wait[k];
    });
    if (stable(wait) !== stable(m.courseWait || {})) { m.courseWait = wait; any = true; }
    if (!set.length) return any;
    mmEverywhere(function (mm) { // Undo steps too, so Undo never takes back another device's change
      var c = Object.assign({}, mm.courses && typeof mm.courses === "object" && !Array.isArray(mm.courses) ? mm.courses : {});
      set.forEach(function (x) {
        if (x[0] === COURSE_ORDER) { mm.listOrder = rcTidyOrder(x[1]); return; }
        var r = state.recipes.find(function (y) { return COURSE + y.cloudId === x[0]; });
        if (r) c[r.id] = { name: r.name, course: String(x[1].course || "") };
      });
      mm.courses = c;
    });
    try {
      renderRecipeCards("batch");
      document.querySelectorAll("[data-mm-course]").forEach(function (b) { var ed = b.closest(".recipe-editor"), r = ed && state.recipes.find(function (y) { return y.id === ed.dataset.recipeId; }); if (r) b.setAttribute("aria-pressed", String(mmCourseOf(r) === b.dataset.mmCourse)); });
    } catch (e) {}
    return true;
  }
  function sendCourses(m, g) {
    var here = coursesHere(), base = m.courses = m.courses || {}, out = Object.keys(here).filter(function (k) { return coursePrint(k, here[k]) !== (base[k] || ""); });
    var chunks = []; for (var i = 0; i < out.length; i += 500) chunks.push(out.slice(i, i + 500));
    return chunks.reduce(function (p, c) {
      return p.then(function () {
        return api("?on_conflict=owner,kind,key", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(c.map(function (k) { return { kind: "meta", key: k, data: here[k], fp: fpOf(here[k]), deleted: false, updated_by: computer() }; })) }, g);
      }).then(function () { c.forEach(function (k) { base[k] = coursePrint(k, here[k]); }); });
    }, Promise.resolve()).then(function () { return out.length > 0; });
  }

  // this device's own line: when its name changes, and every 30 minutes so "last seen" stays true
  function sayingOut() { // 1.3.5.2 — signed out by hand: the line says so. Sent with the sign-in that is about to go; if it can't be sent, "last seen" just stops
    var id = myDeviceId(), d = id && ((cloudMeta().devices || {})[id]); if (!session || !d || !d.at) return;
    var data = { name: d.name || "", kind: d.kind || "", at: new Date().toISOString(), v: APP_VERSION, out: true };
    if (d.letter) { data.letter = d.letter; data.letterAt = d.letterAt || ""; if (d.run) data.run = orderRun(); }
    if (d.ledger) data.ledger = d.ledger;
    lastAnnounce = 0; putDeviceRow(id, data).catch(function () {});
  }
  function announceDevice(force) {
    var name = typeof computerName === "function" ? computerName() : "", id = myDeviceId();
    var letter = readJsonKey(ORDER_LETTER_KEY); if (letter && letter.by !== id) letter = null; // 1.3.1
    if (!session || !id) return Promise.resolve(); // 1.3.5.2 — a device with no name sends its line too
    if (!force && Date.now() - lastAnnounce < ANNOUNCE_MS) return Promise.resolve();
    var kind = "", m = cloudMeta(); try { kind = localStorage.getItem(DEVICE_KIND_KEY) || ""; } catch (e) {}
    var data = { name: name, kind: kind, at: new Date().toISOString(), v: APP_VERSION };
    if (letter) { data.letter = letter.letter; data.letterAt = letter.since; data.run = orderRun(); }
    var led = typeof myLedgerLine === "function" ? myLedgerLine() : null; if (led) data.ledger = led; // 1.3.5.1
    lastAnnounce = Date.now();
    return putDeviceRow(id, data).then(function () { m.devices = m.devices || {}; m.devices[id] = { name: name, kind: kind, at: data.at, freed: false, by: name, letter: data.letter || "", letterAt: data.letterAt || "", run: data.run || null, ledger: data.ledger || null }; quietPersist(); })
      .catch(function () { lastAnnounce = 0; });
  }
  window.klDevices = {
    list: function () { var m = state.meta && state.meta.cloud; return (m && m.devices) || {}; },
    announce: function () { return announceDevice(true); },
    free: function (id, name) {
      if (!session) return Promise.resolve(); // not signed in: only the ledger's list changes
      var m = cloudMeta(), d = (m.devices || {})[id];
      if (!d) return Promise.resolve(); // never on the online copy
      var data = { name: d.name || name, kind: d.kind || "", at: new Date().toISOString(), freed: true };
      if (d.letter) { data.letter = d.letter; data.letterAt = d.letterAt || ""; if (d.run) data.run = d.run; } // 1.3.1 — its order letter is never given to another device
      return putDeviceRow(id, data).then(function () { m.devices[id] = Object.assign({ by: computer() }, data); quietPersist(); });
    }
  };

  // persist() saves locally and starts the Excel sync as usual; this only
  // saves, without scheduling another online sync for our own change.
  var quiet = false;
  function quietPersist() { quiet = true; try { persist(); } finally { quiet = false; } }

  var origPersist = persist;
  var soon = null;
  persist = function () {
    var r = origPersist.apply(this, arguments);
    if (!quiet && session) { clearTimeout(soon); soon = setTimeout(syncOnce, 3000); }
    return r;
  };

  // ---------- status chip and sign-in ----------
  var chip = null;
  var lastProblem = "";
  // 1.2.8 — a problem has a code. The sync tries again every 30 seconds, so the same problem is counted and logged once until it clears
  function problem(code, text) {
    if (code + text !== lastProblem) { lastProblem = code + text; text = codedMessage(code, text); logShownMessage("online copy", text); }
    else text = code + " \u00b7 " + text;
    setStatus("error", text);
  }
  function setStatus(s, err, info) {
    status.state = s; status.error = err || "";
    if (s === "synced") { status.at = new Date(); lastProblem = ""; }
    if (s === "signed-out") lastProblem = "";
    var ch = (info && info.changes) || []; // 1.3.0 — only what people can see, and what it was
    if (ch.length && typeof toast === "function") toast("A118", "Online copy: took in " + ch.length + " change" + (ch.length === 1 ? "" : "s") + " from other devices: " + ch.slice(0, 3).join(", ") + (ch.length > 3 ? " and " + (ch.length - 3) + " more" : ""));
    draw();
  }
  function draw() {
    if (!chip) return;
    drawRecipeSignInNote(); // 1.3.1
    var t, colour = "#666";
    if (!session) { t = "Online copy: sign in"; colour = "#b45309"; }
    else if (status.state === "syncing") t = "Online copy: syncing…";
    else if (status.state === "offline") t = "Online copy: offline, will sync";
    else if (status.state === "error") { t = "Online copy: couldn't sync, will retry"; colour = "#b91c1c"; }
    else if (status.at) { t = "Online copy: synced " + status.at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); colour = "#166e30"; }
    else t = "Online copy";
    chip.textContent = "☁ " + t;
    chip.style.color = colour;
    chip.title = status.error ? status.error : (session ? "Signed in as " + session.email : "");
  }
  function addChip() {
    var pill = document.getElementById("status-pill");
    chip = document.createElement("button");
    chip.type = "button"; chip.id = "cloud-chip";
    chip.style.cssText = "border:1px solid #ddd;background:#fff;border-radius:999px;padding:4px 10px;font:inherit;font-size:12px;cursor:pointer;margin-left:8px;white-space:nowrap";
    chip.addEventListener("click", openPanel);
    if (pill && pill.parentNode) pill.parentNode.insertBefore(chip, pill.nextSibling);
    else { chip.style.position = "fixed"; chip.style.right = "12px"; chip.style.bottom = "12px"; chip.style.zIndex = 9999; document.body.appendChild(chip); }
    draw();
  }
  function openPanel() {
    var old = document.getElementById("cloud-panel"); if (old) old.remove();
    var wrap = document.createElement("div"); wrap.id = "cloud-panel";
    wrap.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:10000;display:flex;align-items:center;justify-content:center;padding:16px";
    var box = document.createElement("div");
    box.style.cssText = "background:#fff;color:#222;border-radius:12px;max-width:380px;width:100%;padding:20px;font:14px/1.45 -apple-system,'Segoe UI',sans-serif;box-shadow:0 10px 40px rgba(0,0,0,.25)";
    function close() { wrap.remove(); }
    wrap.addEventListener("click", function (e) { if (e.target === wrap) close(); });
    document.addEventListener("keydown", function esc(e) { if (e.key === "Escape") { close(); document.removeEventListener("keydown", esc); } });
    if (session) {
      box.innerHTML = '<h3 style="margin:0 0 8px;font-size:16px">Online copy</h3>' +
        '<p style="margin:0 0 6px">Signed in as <b></b>.</p>' +
        '<p style="margin:0 0 14px;color:#555">This device syncs every 30 seconds while it\'s online. Changes made offline go up when it\'s back.</p>' +
        '<p class="err" style="color:#b91c1c;margin:0 0 10px"></p>' +
        '<div style="display:flex;gap:8px;justify-content:flex-end"><button data-a="out">Sign out</button><button data-a="now" style="background:#166e30;color:#fff;border:0">Sync now</button></div>';
      box.querySelector("b").textContent = session.email || "";
      box.querySelector(".err").textContent = status.error || "";
      box.querySelector('[data-a="now"]').onclick = function () { close(); syncOnce(); };
      box.querySelector('[data-a="out"]').onclick = function () { sayingOut(); signOut(); close(); setStatus("signed-out"); };
    } else {
      box.innerHTML = '<h3 style="margin:0 0 8px;font-size:16px">Sign in to the online copy</h3>' +
        '<p style="margin:0 0 12px;color:#555">Use your business\'s ledger sign-in. Every device signed in with it shares the same items, suppliers, recipes and orders.</p>' +
        '<form><label style="display:block;margin-bottom:8px">Email<br><input name="e" type="email" autocomplete="username" required style="width:100%;box-sizing:border-box;padding:8px;border:1px solid #ccc;border-radius:8px"></label>' +
        '<label style="display:block;margin-bottom:12px">Password<br><input name="p" type="password" autocomplete="current-password" required style="width:100%;box-sizing:border-box;padding:8px;border:1px solid #ccc;border-radius:8px"></label>' +
        '<p class="err" style="color:#b91c1c;margin:0 0 10px"></p>' +
        '<div style="display:flex;gap:8px;justify-content:flex-end"><button type="button" data-a="cancel">Not now</button><button type="submit" style="background:#166e30;color:#fff;border:0">Sign in</button></div></form>';
      var form = box.querySelector("form");
      box.querySelector('[data-a="cancel"]').onclick = close;
      form.onsubmit = function (e) {
        e.preventDefault();
        var err = box.querySelector(".err"); err.textContent = "Signing in…"; err.style.color = "#555";
        var g = ++gen; rejectRetried = false;
        authCall("password", { email: form.e.value.trim(), password: form.p.value }, g).then(function () {
          var other = accountProblem(cloudMeta());
          if (other) { signOut(); throw Object.assign(new Error(""), { other: other }); }
          close(); setStatus("idle"); syncOnce();
        }).catch(function (x) {
          if (x && x.stale) return;
          err.style.color = "#b91c1c";
          var code = x.other ? "C501" : x.status === 400 ? "B276" : x.status >= 500 ? "C500" : "B277"; // 1.2.8
          err.textContent = codedMessage(code, x.other ? "This device's ledger is linked to " + x.other + ", so it can't sync with a different account. Sign in with that account."
            : x.status === 400 ? "That email and password didn't match. Check them and try again."
            : x.status >= 500 ? "The online copy had a problem on its side, so you weren't signed in. Your internet is working. Try again later; if it keeps happening, send the Details line below to support."
            : "Couldn't reach the online copy. Check the internet connection and try again.");
          logShownMessage("online copy sign-in", err.textContent); // 1.2.5 — a server error isn't the internet
          // 1.0.7 sign-in fix — the technical reason, under the friendly text and in the error log, so a failed sign-in can be diagnosed
          if (!x.other) {
            var why = signInDetail(x, form.p.value), small = document.createElement("span");
            small.style.cssText = "display:block;margin-top:6px;color:#666;font-size:12px;word-break:break-word";
            small.textContent = "Details: " + why; err.appendChild(small);
            // 1.2.5 — "Database error granting user" from a computer whose installed app is older than 1.2.5: that app
            // sends its name with © to the server, which can't store it. Say exactly what fixes it.
            if (x.status >= 500 && /granting user/i.test(why) && window.desktopApp && window.desktopApp.getVersion) {
              Promise.resolve(window.desktopApp.getVersion()).then(function (v) {
                var p = String(v || "").split(".").map(Number), old = !(p[0] > 1 || (p[0] === 1 && (p[1] > 2 || (p[1] === 2 && p[2] >= 5))));
                if (!old) return;
                var tip = document.createElement("span");
                tip.style.cssText = "display:block;margin-top:6px;color:#b45309;font-size:12.5px";
                tip.textContent = codedMessage("C502", "This computer's app (" + v + ") sends its name with \u00a9, which the online copy can't store. Install the 1.2.5 app on this computer (Mac zip or Windows Setup) and sign in again."); // 1.2.8
                logShownMessage("online copy sign-in", tip.textContent);
                err.appendChild(tip);
              }, function () {});
            }
            try { console.error("Online copy sign-in failed: " + why); } catch (e2) {}
          }
        });
      };
    }
    box.querySelectorAll("button").forEach(function (b) { b.style.padding = b.style.padding || "8px 14px"; b.style.borderRadius = "8px"; b.style.cursor = "pointer"; if (!b.style.border) b.style.border = "1px solid #ccc"; if (!b.style.background) b.style.background = "#fff"; });
    wrap.appendChild(box); document.body.appendChild(wrap);
    var first = box.querySelector("input"); if (first) first.focus();
  }

  // ---------- start ----------
  window.klCloud = { sync: syncOnce, vatBase: vatBase, status: function () { return Object.assign({ signedIn: !!session, settled: settled, email: session ? session.email : "", lastReport: lastReport }, status); }, signOut: function () { sayingOut(); signOut(); setStatus("signed-out"); } };
  function start() {
    addChip();
    syncOnce();
    setInterval(syncOnce, EVERY_MS);
    window.addEventListener("online", function () { syncOnce(); });
    document.addEventListener("visibilitychange", function () { if (!document.hidden) syncOnce(); });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
