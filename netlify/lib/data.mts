// Regole dei dati usate sia dall'API dell'app sia dal server MCP per Claude:
// stessa validazione, stesse chiavi, stesse notifiche.
import { randomUUID } from "node:crypto";
import { store, readPrefix, whenLabel, listSubs, sendPush, expand, addDays, localDate } from "./shared.mts";

export const DEFAULT_SETTINGS = {
  people: [
    { id: "papa", name: "Papà", color: "#2f6fde" },
    { id: "mamma", name: "Mamma", color: "#d6336c" },
    { id: "bimbi", name: "Bimbi", color: "#2b9a66" },
    { id: "famiglia", name: "Famiglia", color: "#e8590c" },
  ],
};
export const DEFAULT_LISTS = [
  { id: "spesa", name: "Spesa" },
  { id: "dafare", name: "Da fare" },
];

export const LIST_ID_RE = /^[a-z0-9-]{1,40}$/;
export const ITEM_KEY_RE = /^li\/[a-z0-9-]{1,40}\/[a-z0-9-]{6,40}$/;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const TIME_RE = /^\d{2}:\d{2}$/;
export const MONTH_RE = /^\d{4}-\d{2}$/;
export const ID_RE = /^[a-z0-9-]{6,40}$/;
export const KEY_RE = /^(ev\/\d{4}-\d{2}|rec|span\/\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2})\/[a-z0-9-]{6,40}$/;
export const RECEIPT_KEY_RE = /^buy\/\d{4}-\d{2}-\d{2}_[a-z0-9-]{6,40}$/;
const REPEATS = ["none", "daily", "weekly", "monthly", "yearly"];
const ALERTS = ["none", "0", "15", "30", "60", "120", "1440", "morning"];

export const ids = (v: unknown) =>
  Array.isArray(v) ? v.filter((w): w is string => typeof w === "string").slice(0, 12).map((w) => w.slice(0, 40)) : [];
export const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
export const validDate = (v: unknown): v is string => typeof v === "string" && DATE_RE.test(v) && !isNaN(Date.parse(v + "T00:00:00Z"));
export const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

export type Actor = { name: string; device: string };

// Fuso orario della famiglia: quello dei telefoni iscritti alle notifiche
export async function familyTz(): Promise<string> {
  const subs = await listSubs();
  return (subs.find((x: any) => x.tz)?.tz as string) || "Europe/Madrid";
}
export const todayIn = (tz: string) => localDate(Date.now(), tz);

// ---------- impegni ----------
export function cleanEvent(body: any) {
  const title = str(body.title, 120);
  if (!title) throw new Error("Manca il titolo");
  if (!validDate(body.date)) throw new Error("Data non valida");
  const repeat = REPEATS.includes(body.repeat) ? body.repeat : "none";
  const allDay = !!body.allDay;
  const start = !allDay && TIME_RE.test(body.start) ? body.start : "";
  const end = !allDay && start && TIME_RE.test(body.end) ? body.end : "";
  // Più giorni (solo se non si ripete), al massimo un anno
  const endDate =
    repeat === "none" && validDate(body.endDate) && body.endDate > body.date &&
    Date.parse(body.endDate) - Date.parse(body.date) <= 366 * 864e5 ? (body.endDate as string) : "";
  return {
    id: typeof body.id === "string" && ID_RE.test(body.id) ? body.id : randomUUID(),
    title,
    date: body.date as string,
    endDate,
    allDay: allDay || !start,
    start,
    end,
    who: ids(body.who),
    care: ids(body.care),
    alert: ALERTS.includes(body.alert) ? body.alert : allDay || !start ? "morning" : "60",
    note: str(body.note, 2000),
    place: str(body.place, 120),
    // Gare: segnate a parte, con stato dell'iscrizione e link alla pagina ufficiale
    race: !!body.race,
    reg: body.race && ["todo", "done"].includes(body.reg) ? body.reg : "",
    link: typeof body.link === "string" && /^https?:\/\/\S+$/.test(body.link.trim()) ? body.link.trim().slice(0, 300) : "",
    repeat,
    until: repeat !== "none" && validDate(body.until) ? body.until : "",
    skip: repeat !== "none" && Array.isArray(body.skip) ? body.skip.filter(validDate).slice(0, 1000) : [],
    by: str(body.by, 40),
    createdAt: typeof body.createdAt === "number" ? body.createdAt : Date.now(),
    updatedAt: Date.now(),
  };
}

export const keyFor = (ev: { id: string; date: string; endDate?: string; repeat: string }) =>
  ev.repeat !== "none" ? `rec/${ev.id}` : ev.endDate ? `span/${ev.date}_${ev.endDate}/${ev.id}` : `ev/${ev.date.slice(0, 7)}/${ev.id}`;

// Impegni su più giorni che toccano l'intervallo [from, to] (le date sono nella chiave)
export async function readSpans(from: string, to: string) {
  const s = store();
  const { blobs } = await s.list({ prefix: "span/" });
  const keys = blobs.map((b) => b.key).filter((k) => {
    const m = /^span\/(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})\//.exec(k);
    return m && m[1] <= to && m[2] >= from;
  });
  const items = await Promise.all(keys.map(async (k) => {
    const v = await s.get(k, { type: "json" });
    return v ? { ...(v as object), _key: k } : null;
  }));
  return items.filter(Boolean) as any[];
}

// Salva un impegno (nuovo o modificato) e avvisa gli altri telefoni.
export async function saveEvent(body: any, actor: Actor) {
  const s = store();
  const ev = cleanEvent(body);
  const key = keyFor(ev);
  await s.setJSON(key, ev);
  const oldKey = typeof body._key === "string" ? body._key : "";
  if (oldKey && oldKey !== key && KEY_RE.test(oldKey)) await s.delete(oldKey);
  await s.delete("remcache");
  return { ev: { ...ev, _key: key }, notify: notifyChange(actor, oldKey ? "edit" : "add", ev) };
}

// Trova un impegno dal suo id (per Claude, che non conosce le chiavi)
export async function findEventById(id: string) {
  const s = store();
  for (const prefix of ["ev/", "rec/", "span/"]) {
    const { blobs } = await s.list({ prefix });
    const hit = blobs.find((b) => b.key.endsWith("/" + id));
    if (hit) {
      const v = await s.get(hit.key, { type: "json" });
      if (v) return { ...(v as object), _key: hit.key } as any;
    }
  }
  return null;
}

// Tutti gli impegni (con ripetizioni espanse) tra due date, giorno per giorno
export async function agenda(from: string, to: string) {
  const months: string[] = [];
  for (let d = `${from.slice(0, 7)}-01`; d.slice(0, 7) <= to.slice(0, 7); d = addDays(`${d.slice(0, 7)}-28`, 5).slice(0, 7) + "-01") months.push(d.slice(0, 7));
  const [single, rec, spans] = await Promise.all([
    Promise.all(months.map((m) => readPrefix(`ev/${m}/`))),
    readPrefix("rec/"),
    readSpans(from, to),
  ]);
  const out: { date: string; ev: any }[] = [];
  for (const ev of single.flat()) if (ev.date >= from && ev.date <= to) out.push({ date: ev.date, ev });
  for (const ev of rec) for (const d of expand(ev, from, to)) out.push({ date: d, ev });
  for (const ev of spans) for (let d = ev.date < from ? from : ev.date; d <= ev.endDate && d <= to; d = addDays(d, 1)) out.push({ date: d, ev });
  return out.sort((a, b) => (a.date + (a.ev.allDay ? "" : a.ev.start)).localeCompare(b.date + (b.ev.allDay ? "" : b.ev.start)));
}

// Tutte le gare (passate e future), in ordine di data
export async function listRaces() {
  const all = [...(await readPrefix("ev/")), ...(await readPrefix("rec/")), ...(await readPrefix("span/"))];
  return (all as any[]).filter((e) => e.race).sort((a, b) => a.date.localeCompare(b.date));
}

export async function notifyChange(actor: Actor, action: "add" | "edit" | "del", ev: any) {
  const subs = (await listSubs()).filter((x: any) => x.changes && x.deviceId !== actor.device);
  if (!subs.length) return;
  const verb = { add: "ha aggiunto", edit: "ha modificato", del: "ha eliminato" }[action];
  // Per gli impegni che si ripetono usa la prossima data, non quella d'inizio della serie.
  let date = ev.date;
  if (ev.repeat && ev.repeat !== "none") {
    const today = new Date().toISOString().slice(0, 10);
    date = expand(ev, today, addDays(today, 400))[0] || ev.date;
  }
  await Promise.all(subs.map((sub: any) => sendPush(sub, {
    title: `${actor.name || "Qualcuno"} ${verb}`,
    body: `${ev.title} · ${whenLabel({ ...ev, date })}`,
    url: action === "del" ? "/" : `/?d=${date}`,
    tag: `chg-${ev.id}`,
  })));
}

// ---------- liste ----------
export async function getLists(): Promise<{ id: string; name: string }[]> {
  return ((await store().get("lists", { type: "json" })) as any[]) || DEFAULT_LISTS;
}

export function cleanItem(body: any) {
  const list = typeof body.list === "string" && LIST_ID_RE.test(body.list) ? body.list : "";
  const text = str(body.text, 200);
  if (!list) throw new Error("Lista non valida");
  if (!text) throw new Error("Scrivi qualcosa");
  const done = !!body.done;
  return {
    id: typeof body.id === "string" && ID_RE.test(body.id) ? body.id : randomUUID(),
    list,
    text,
    done,
    by: str(body.by, 40),
    createdAt: typeof body.createdAt === "number" ? body.createdAt : Date.now(),
    doneAt: done ? (typeof body.doneAt === "number" && body.doneAt ? body.doneAt : Date.now()) : 0,
    due: validDate(body.due) ? (body.due as string) : "",
    dueTime: validDate(body.due) && TIME_RE.test(body.dueTime) ? (body.dueTime as string) : "",
    care: ids(body.care),
    updatedAt: Date.now(),
  };
}

export async function saveItem(body: any) {
  const s = store();
  const item = cleanItem(body);
  const key = `li/${item.list}/${item.id}`;
  await s.setJSON(key, item);
  if (item.due || body.hadDue) await s.delete("remcache");
  return { ...item, _key: key };
}

// ---------- messaggi ----------
export async function postMessage(body: any, actor: Actor) {
  const s = store();
  const text = str(body.text, 2000);
  const r = body.ref;
  const ref = r && r.type === "item" && typeof r.key === "string" && ITEM_KEY_RE.test(r.key)
    ? { type: "item", key: r.key, text: str(r.text, 200) } : null;
  if (!text && !ref) throw new Error("Messaggio vuoto");
  const at = Date.now();
  const msg = {
    id: typeof body.id === "string" && ID_RE.test(body.id) ? body.id : randomUUID(),
    text, ref,
    by: actor.name || str(body.by, 40),
    pid: typeof body.pid === "string" && LIST_ID_RE.test(body.pid) ? body.pid : "",
    deviceId: actor.device, at,
  };
  const key = `msg/${String(at).padStart(14, "0")}-${msg.id}`;
  await s.setJSON(key, msg);
  const notify = (async () => {
    const subs = (await listSubs()).filter((x: any) => x.messages && x.deviceId !== msg.deviceId);
    await Promise.all(subs.map((sub: any) => sendPush(sub, {
      title: `💬 ${msg.by || "Nuovo messaggio"}`,
      body: [text, ref ? `☐ ${ref.text}` : ""].filter(Boolean).join("\n").slice(0, 300),
      url: "/?v=chat",
      tag: "chat",
    })));
  })();
  return { msg: { ...msg, _key: key }, notify };
}

export async function recentMessages(limit = 200) {
  const s = store();
  const { blobs } = await s.list({ prefix: "msg/" });
  const keys = blobs.map((b) => b.key).sort().slice(-limit);
  return (await Promise.all(keys.map(async (k) => {
    const v = await s.get(k, { type: "json" });
    return v ? { ...(v as object), _key: k } : null;
  }))).filter(Boolean) as any[];
}

// ---------- scontrini e abitudini di spesa ----------
const num = (v: unknown) => {
  const n = typeof v === "string" ? Number(v.replace(",", ".")) : Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};
// "Latte P.S. UHT" -> "latte p s uht": per riconoscere lo stesso prodotto tra scontrini
export const productKey = (s: string) => norm(s).replace(/[^a-z0-9]+/g, " ").trim();

export function cleanReceipt(body: any, fallbackDate: string) {
  const items = (Array.isArray(body.items) ? body.items : []).slice(0, 200).map((it: any) => ({
    name: str(it?.name, 80),
    qty: Math.min(Math.max(num(it?.quantity ?? it?.qty) ?? 1, 0), 1000),
    price: num(it?.price),
    cat: str(it?.category ?? it?.cat, 40).toLowerCase(),
  })).filter((it: any) => it.name);
  if (!items.length) throw new Error("Nello scontrino non c'è nessun articolo");
  const sum = items.reduce((t: number, it: any) => t + (it.price || 0), 0);
  return {
    id: typeof body.id === "string" && ID_RE.test(body.id) ? body.id : randomUUID(),
    store: str(body.store, 80),
    date: validDate(body.date) ? body.date : fallbackDate,
    total: num(body.total) ?? Math.round(sum * 100) / 100,
    items,
    by: str(body.by, 40),
    createdAt: Date.now(),
  };
}

// Salva lo scontrino e spunta nella lista Spesa le cose appena comprate
export async function saveReceipt(body: any, today: string) {
  const s = store();
  const r = cleanReceipt(body, today);
  const key = `buy/${r.date}_${r.id}`;
  await s.setJSON(key, r);
  const lists = await getLists();
  const spesaIds = new Set(lists.filter((l) => l.id === "spesa" || /spesa/.test(norm(l.name))).map((l) => l.id));
  const bought = r.items.map((it: any) => productKey(it.name)).filter((k: string) => k.length >= 3);
  const open = (await readPrefix("li/")).filter((i: any) => !i.done && spesaIds.has(i.list));
  const checked: string[] = [];
  for (const it of open) {
    const k = productKey(it.text);
    if (k.length < 3) continue;
    if (bought.some((b: string) => b.includes(k) || k.includes(b))) {
      await s.setJSON(it._key, { ...it, _key: undefined, done: true, doneAt: Date.now(), updatedAt: Date.now() });
      checked.push(it.text);
    }
  }
  return { receipt: { ...r, _key: key }, checked };
}

export async function shoppingInsights(today: string) {
  const receipts = (await readPrefix("buy/")) as any[];
  const days = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
  type Agg = { name: string; dates: Set<string>; spent: number; cat: string };
  const byItem = new Map<string, Agg>();
  for (const r of receipts) for (const it of r.items || []) {
    const k = productKey(it.name);
    if (!k) continue;
    const a = byItem.get(k) || { name: it.name, dates: new Set<string>(), spent: 0, cat: it.cat || "" };
    a.dates.add(r.date);
    a.spent += it.price || 0;
    if (it.cat) a.cat = it.cat;
    byItem.set(k, a);
  }
  // Frequenza: giorni medi tra un acquisto e l'altro
  const patterns = [...byItem.entries()].filter(([, a]) => a.dates.size >= 2).map(([k, a]) => {
    const d = [...a.dates].sort();
    const gaps = d.slice(1).map((x, i) => days(d[i], x));
    const every = Math.max(1, Math.round(gaps.reduce((t, g) => t + g, 0) / gaps.length));
    const last = d[d.length - 1];
    return { key: k, name: a.name, times: d.length, every, last, daysSince: days(last, today), cat: a.cat };
  });
  const open = (await readPrefix("li/")).filter((i: any) => !i.done).map((i: any) => productKey(i.text));
  const suggestions = patterns
    .filter((p) => p.daysSince >= p.every * 0.85 && !open.some((o) => o && (o.includes(p.key) || p.key.includes(o))))
    .sort((a, b) => b.daysSince / b.every - a.daysSince / a.every)
    .slice(0, 10)
    .map(({ name, every, last, daysSince }) => ({ name, every, last, daysSince }));
  const month = today.slice(0, 7);
  const prev = addDays(`${month}-01`, -1).slice(0, 7);
  const inMonth = receipts.filter((r) => r.date.slice(0, 7) === month);
  const cats = new Map<string, number>();
  for (const r of inMonth) for (const it of r.items || []) cats.set(it.cat || "altro", (cats.get(it.cat || "altro") || 0) + (it.price || 0));
  const round = (n: number) => Math.round(n * 100) / 100;
  return {
    receipts: receipts.length,
    month: {
      month,
      total: round(inMonth.reduce((t, r) => t + (r.total || 0), 0)),
      count: inMonth.length,
      previousTotal: round(receipts.filter((r) => r.date.slice(0, 7) === prev).reduce((t, r) => t + (r.total || 0), 0)),
      byCategory: [...cats.entries()].map(([cat, total]) => ({ cat, total: round(total) })).sort((a, b) => b.total - a.total).slice(0, 6),
    },
    suggestions,
    frequent: patterns.sort((a, b) => b.times - a.times).slice(0, 12).map(({ name, times, every, last }) => ({ name, times, every, last })),
    recent: receipts.sort((a, b) => (b.date + b.createdAt).localeCompare(a.date + a.createdAt)).slice(0, 10)
      .map((r) => ({ _key: r._key, store: r.store, date: r.date, total: r.total, items: (r.items || []).length })),
  };
}

// ---------- cestino, ripristino e backup ----------
// Ogni eliminazione finisce in trash/<istante>-<id> e resta recuperabile per 30 giorni.
const TRASH_DAYS = 30;
export async function toTrash(entry: { type: "list" | "items" | "event" | "receipt" | "message"; label: string; by: string; data: any }) {
  const at = Date.now();
  const key = `trash/${String(at).padStart(14, "0")}-${randomUUID().slice(0, 8)}`;
  await store().setJSON(key, { ...entry, at });
  return key;
}

export async function listTrash() {
  const s = store();
  const { blobs } = await s.list({ prefix: "trash/" });
  const now = Date.now();
  const keep: string[] = [];
  for (const b of blobs) {
    if (now - Number(b.key.slice(6, 20)) > TRASH_DAYS * 864e5) await s.delete(b.key);
    else keep.push(b.key);
  }
  const out = await Promise.all(keep.sort().reverse().slice(0, 100).map(async (k) => {
    const v = (await s.get(k, { type: "json" })) as any;
    if (!v) return null;
    const count = v.type === "list" || v.type === "items" ? (v.data.items || []).length : 1;
    return { key: k, type: v.type, label: v.label, by: v.by, at: v.at, count };
  }));
  return out.filter(Boolean);
}

// Rimette liste e voci senza sovrascrivere niente; una lista con lo stesso nome di una esistente viene unita a quella.
export async function restoreLists(lists: { id: string; name: string }[], items: any[]) {
  const s = store();
  const current = await getLists();
  const map = new Map<string, string>();
  let addedLists = 0;
  for (const l of lists || []) {
    if (!l || typeof l.id !== "string" || !LIST_ID_RE.test(l.id)) continue;
    const same = current.find((c) => c.id === l.id) || current.find((c) => norm(c.name) === norm(String(l.name || "")));
    if (same) map.set(l.id, same.id);
    else { current.push({ id: l.id, name: str(l.name, 40) || "Lista" }); map.set(l.id, l.id); addedLists++; }
  }
  if (addedLists) await s.setJSON("lists", current);
  const known = new Set(current.map((c) => c.id));
  // testi già presenti per lista: non si creano doppioni (es. "Latte" già riaggiunto a mano)
  const existing = new Map<string, Set<string>>();
  const textsOf = async (list: string) => {
    if (!existing.has(list)) existing.set(list, new Set((await readPrefix(`li/${list}/`)).map((i: any) => norm(String(i.text || "")).trim())));
    return existing.get(list)!;
  };
  let addedItems = 0;
  for (const it of items || []) {
    const list = map.get(it?.list) || (known.has(it?.list) ? it.list : "");
    if (!list) continue;
    try {
      const item = cleanItem({ ...it, list });
      const key = `li/${list}/${item.id}`;
      const texts = await textsOf(list);
      if (texts.has(norm(item.text).trim()) || (await s.get(key))) continue;
      texts.add(norm(item.text).trim());
      await s.setJSON(key, { ...item, createdAt: it.createdAt || item.createdAt });
      addedItems++;
    } catch {}
  }
  await s.delete("remcache");
  return { lists: addedLists, items: addedItems };
}

export async function restoreTrash(key: string) {
  const s = store();
  const e = (await s.get(key, { type: "json" })) as any;
  if (!e) throw new Error("Non è più nel cestino");
  let result: any = { restored: 1 };
  if (e.type === "list" || e.type === "items") {
    result = await restoreLists(e.data.lists || [], e.data.items || []);
  } else if (e.data && typeof e.data.key === "string") {
    if (!(await s.get(e.data.key))) await s.setJSON(e.data.key, e.data.value);
    if (e.type === "event") await s.delete("remcache");
  }
  await s.delete(key);
  return result;
}

// Backup giornaliero di tutti i dati (tranne iscrizioni alle notifiche e dati tecnici), tenuto 30 giorni.
const NOT_BACKED_UP = ["push/", "remcache", "remsent", "backup/", "trash/"];
export async function makeBackup(date: string) {
  const s = store();
  const { blobs } = await s.list();
  const keys = blobs.map((b) => b.key).filter((k) => !NOT_BACKED_UP.some((p) => k.startsWith(p)));
  const data: Record<string, unknown> = {};
  for (let i = 0; i < keys.length; i += 40) {
    await Promise.all(keys.slice(i, i + 40).map(async (k) => { data[k] = await s.get(k, { type: "json" }); }));
  }
  await s.setJSON(`backup/${date}`, { at: Date.now(), count: keys.length, data });
  const oldest = addDays(date, -TRASH_DAYS);
  for (const b of blobs) if (b.key.startsWith("backup/") && b.key.slice(7) < oldest) await s.delete(b.key);
  return keys.length;
}

export async function listBackups() {
  const { blobs } = await store().list({ prefix: "backup/" });
  return blobs.map((b) => b.key.slice(7)).sort().reverse();
}

// Rimette tutto ciò che c'era in quel giorno e oggi manca (non tocca ciò che esiste)
export async function restoreFromBackup(date: string) {
  const s = store();
  const b = (await s.get(`backup/${date}`, { type: "json" })) as any;
  if (!b) throw new Error("Backup non trovato");
  let restored = 0;
  const lists = (b.data.lists || []) as { id: string; name: string }[];
  const items = Object.entries(b.data).filter(([k]) => k.startsWith("li/")).map(([, v]) => v);
  const r = await restoreLists(lists, items);
  restored += r.items + r.lists;
  for (const [k, v] of Object.entries(b.data)) {
    if (!/^(ev\/|rec\/|span\/|buy\/|msg\/)/.test(k) || v == null) continue;
    if (await s.get(k)) continue;
    await s.setJSON(k, v);
    restored++;
  }
  await s.delete("remcache");
  return { restored };
}
