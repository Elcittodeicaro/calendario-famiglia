import type { Config, Context } from "@netlify/functions";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { store, readPrefix, subKey, vapidPublicKey, sendPush } from "../lib/shared.mts";
import {
  DEFAULT_SETTINGS, DEFAULT_LISTS, LIST_ID_RE, ITEM_KEY_RE, MONTH_RE, KEY_RE, RECEIPT_KEY_RE,
  str, norm, readSpans, saveEvent, listRaces, getLists,
  toTrash, listTrash, restoreTrash, restoreLists, listBackups, restoreFromBackup, notifyChange, saveItem, postMessage, shoppingInsights, familyTz, todayIn, type Actor,
} from "../lib/data.mts";

// Tutti i dati stanno in un unico store privato del sito.
// Chiavi:
//   ev/AAAA-MM/<id>   eventi singoli, divisi per mese
//   rec/<id>          eventi ricorrenti (ogni giorno / settimana / mese / anno)
//   span/<dal>_<al>/<id>  eventi su più giorni
//   settings          persone, colori e avatar
//   li/<lista>/<id>   voci delle liste condivise, lists = elenco liste
//   msg/<istante>-<id> messaggi
//   buy/<data>_<id>   scontrini (registrati da Claude)
//   push/<hash>       iscrizioni alle notifiche (una per telefono)
//   remcache, remsent promemoria in arrivo / già inviati
// Le regole dei dati stanno in ../lib/data.mts (condivise con il server MCP).

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

function authorized(req: Request): boolean {
  const expected = (Netlify.env.get("FAMILY_CODE") || "").trim().toLowerCase();
  const got = (req.headers.get("x-codice") || "").trim().toLowerCase();
  if (!expected || !got) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}

function actorOf(req: Request): Actor {
  let name = "";
  try { name = decodeURIComponent(req.headers.get("x-nome") || "").slice(0, 40); } catch {}
  return { name, device: str(req.headers.get("x-device"), 40) };
}

const later = (context: Context, p: Promise<unknown>) => {
  const safe = p.catch((e) => console.log("errore notifica", e));
  if (context && typeof context.waitUntil === "function") context.waitUntil(safe);
  else return safe;
};

// Avatar: un'emoji corta oppure una piccola foto JPEG/PNG già ridotta dall'app
const cleanAvatar = (v: unknown) =>
  typeof v === "string" && (/^data:image\/(jpeg|png|webp);base64,[a-zA-Z0-9+/=]+$/.test(v) && v.length <= 24000 || (v.length <= 16 && !/[<>"'&]/.test(v)))
    ? v : "";

export default async (req: Request, context: Context) => {
  if (!authorized(req)) return json({ error: "Codice non valido" }, 401);

  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api\/?/, "").replace(/\/$/, "");
  const s = store();

  try {
    if (route === "ping" && req.method === "GET") {
      return json({ ok: true });
    }

    if (route === "data" && req.method === "GET") {
      const months = (url.searchParams.get("months") || "")
        .split(",")
        .filter((m) => MONTH_RE.test(m))
        .slice(0, 24);
      const sorted = [...months].sort();
      const [monthLists, rec, settings, spans, lists, items] = await Promise.all([
        Promise.all(months.map((m) => readPrefix(`ev/${m}/`))),
        readPrefix("rec/"),
        s.get("settings", { type: "json" }),
        sorted.length ? readSpans(`${sorted[0]}-01`, `${sorted[sorted.length - 1]}-31`) : Promise.resolve([]),
        s.get("lists", { type: "json" }),
        readPrefix("li/"),
      ]);
      const byMonth: Record<string, unknown[]> = {};
      months.forEach((m, i) => (byMonth[m] = monthLists[i]));
      return json({ months: byMonth, rec, spans, settings: settings || DEFAULT_SETTINGS, lists: lists || DEFAULT_LISTS, items });
    }

    if (route === "events" && req.method === "POST") {
      const { ev, notify } = await saveEvent(await req.json(), actorOf(req));
      await later(context, notify);
      return json(ev);
    }

    if (route === "events" && req.method === "DELETE") {
      const key = url.searchParams.get("key") || "";
      if (!KEY_RE.test(key)) return json({ error: "Chiave non valida" }, 400);
      const old = (await s.get(key, { type: "json" })) as any;
      if (!old) return json({ ok: true });
      const trash = await toTrash({ type: "event", label: `${old.title} · ${old.date}`, by: actorOf(req).name, data: { key, value: old } });
      await s.delete(key);
      await s.delete("remcache");
      await later(context, notifyChange(actorOf(req), "del", old));
      return json({ ok: true, trash });
    }

    // ---------- ricerca in tutti gli impegni ----------
    if (route === "search" && req.method === "GET") {
      const q = norm(str(url.searchParams.get("q"), 60));
      if (q.length < 2) return json({ results: [] });
      const all = [...(await readPrefix("ev/")), ...(await readPrefix("rec/")), ...(await readPrefix("span/"))];
      const results = all.filter((e: any) => norm(`${e.title} ${e.note || ""} ${e.place || ""}`).includes(q)).slice(0, 200);
      return json({ results });
    }

    // ---------- messaggi: msg/<istante>-<id> ----------
    if (route === "messages" && req.method === "GET") {
      const since = Number(url.searchParams.get("since")) || 0;
      const { blobs } = await s.list({ prefix: "msg/" });
      let keys = blobs.map((b) => b.key).sort();
      keys = since ? keys.filter((k) => Number(k.slice(4, 18)) > since) : keys.slice(-200);
      const messages = (await Promise.all(keys.map(async (k) => {
        const v = await s.get(k, { type: "json" });
        return v ? { ...(v as object), _key: k } : null;
      }))).filter(Boolean);
      return json({ messages });
    }

    if (route === "messages" && req.method === "POST") {
      const { msg, notify } = await postMessage(await req.json(), actorOf(req));
      await later(context, notify);
      return json(msg);
    }

    if (route === "messages" && req.method === "DELETE") {
      const key = url.searchParams.get("key") || "";
      if (!/^msg\/\d{14}-[a-z0-9-]{6,40}$/.test(key)) return json({ error: "Messaggio non valido" }, 400);
      const msg = (await s.get(key, { type: "json" })) as any;
      if (msg && msg.deviceId && msg.deviceId !== req.headers.get("x-device")) return json({ error: "Puoi eliminare solo i tuoi messaggi" }, 403);
      const trash = msg ? await toTrash({ type: "message", label: str(msg.text, 60) || "Messaggio", by: actorOf(req).name, data: { key, value: msg } }) : "";
      await s.delete(key);
      return json({ ok: true, trash });
    }

    // ---------- notifiche ----------
    if (route === "push/key" && req.method === "GET") {
      return json({ key: vapidPublicKey() });
    }

    if (route === "push/subscribe" && req.method === "POST") {
      const body = await req.json();
      const sub = body.subscription || {};
      const endpoint = typeof sub.endpoint === "string" && /^https:\/\//.test(sub.endpoint) ? sub.endpoint.slice(0, 1000) : "";
      const keys = sub.keys && typeof sub.keys.p256dh === "string" && typeof sub.keys.auth === "string" ? { p256dh: sub.keys.p256dh.slice(0, 200), auth: sub.keys.auth.slice(0, 100) } : null;
      if (!endpoint || !keys) return json({ error: "Iscrizione non valida" }, 400);
      let tz = str(body.tz, 60) || "Europe/Madrid";
      try { new Intl.DateTimeFormat("en", { timeZone: tz }); } catch { tz = "Europe/Madrid"; }
      await s.setJSON(subKey(endpoint), {
        endpoint, keys, tz,
        deviceId: str(body.deviceId, 40),
        name: str(body.name, 40),
        changes: !!body.changes,
        reminders: !!body.reminders,
        messages: !!body.messages,
        daily: !!body.daily,
        updatedAt: Date.now(),
      });
      await s.delete("remcache");
      return json({ ok: true });
    }

    if (route === "push/unsubscribe" && req.method === "POST") {
      const body = await req.json();
      if (typeof body.endpoint === "string") await s.delete(subKey(body.endpoint));
      return json({ ok: true });
    }

    if (route === "push/test" && req.method === "POST") {
      const body = await req.json();
      const sub = typeof body.endpoint === "string" ? await s.get(subKey(body.endpoint), { type: "json" }) : null;
      if (!sub) return json({ error: "Questo telefono non è iscritto alle notifiche" }, 400);
      const ok = await sendPush({ ...(sub as object), _key: subKey(body.endpoint) }, {
        title: "Notifiche attive ✓", body: "Da ora il calendario di famiglia ti avvisa qui.", url: "/", tag: "test",
      });
      return ok ? json({ ok: true }) : json({ error: "Invio non riuscito, riprova più tardi" }, 502);
    }

    // ---------- liste condivise: una chiave per voce (li/<lista>/<voce>) ----------
    if (route === "lists" && req.method === "GET") {
      const [lists, items] = await Promise.all([s.get("lists", { type: "json" }), readPrefix("li/")]);
      return json({ lists: lists || DEFAULT_LISTS, items });
    }

    if (route === "lists" && req.method === "PUT") {
      const body = await req.json();
      const lists = (Array.isArray(body.lists) ? body.lists : []).slice(0, 30).map((l: any) => ({
        id: typeof l.id === "string" && LIST_ID_RE.test(l.id) ? l.id : randomUUID().slice(0, 8),
        name: str(l.name, 40) || "Lista",
      }));
      await s.setJSON("lists", lists);
      return json({ lists });
    }

    if (route === "lists" && req.method === "DELETE") {
      const id = url.searchParams.get("id") || "";
      if (!LIST_ID_RE.test(id)) return json({ error: "Lista non valida" }, 400);
      const current = ((await s.get("lists", { type: "json" })) as any[]) || DEFAULT_LISTS;
      const meta = current.find((l) => l.id === id) || { id, name: "Lista" };
      const items = (await readPrefix(`li/${id}/`)) as any[];
      // prima nel cestino, poi si elimina
      const trash = await toTrash({ type: "list", label: meta.name, by: actorOf(req).name, data: { lists: [meta], items } });
      const lists = current.filter((l) => l.id !== id);
      await s.setJSON("lists", lists);
      await Promise.all(items.map((i) => s.delete(i._key)));
      await s.delete("remcache");
      return json({ lists, trash });
    }

    if (route === "items" && req.method === "POST") {
      return json(await saveItem(await req.json()));
    }

    if (route === "items" && req.method === "DELETE") {
      const key = url.searchParams.get("key") || "";
      if (!ITEM_KEY_RE.test(key)) return json({ error: "Voce non valida" }, 400);
      const item = (await s.get(key, { type: "json" })) as any;
      if (!item) return json({ ok: true });
      const meta = (await getLists()).find((l) => l.id === item.list) || { id: item.list, name: "Lista" };
      const trash = await toTrash({ type: "items", label: item.text, by: actorOf(req).name, data: { lists: [meta], items: [item] } });
      await s.delete(key);
      await s.delete("remcache");
      return json({ ok: true, trash });
    }

    if (route === "items/clear" && req.method === "POST") {
      const list = url.searchParams.get("list") || "";
      if (!LIST_ID_RE.test(list)) return json({ error: "Lista non valida" }, 400);
      const items = (await readPrefix(`li/${list}/`)) as any[];
      const done = items.filter((i) => i.done);
      if (!done.length) return json({ deleted: 0 });
      const meta = (await getLists()).find((l) => l.id === list) || { id: list, name: "Lista" };
      const trash = await toTrash({ type: "items", label: `Completati di «${meta.name}»`, by: actorOf(req).name, data: { lists: [meta], items: done } });
      await Promise.all(done.map((i) => s.delete(i._key)));
      return json({ deleted: done.length, trash });
    }

    if (route === "gare" && req.method === "GET") {
      return json({ races: await listRaces() });
    }

    // Indirizzo da incollare in Claude (connettore personalizzato)
    if (route === "claude" && req.method === "GET") {
      const t = Netlify.env.get("MCP_TOKEN") || "";
      return json({ url: t ? `${url.origin}/mcp/${t}` : "" });
    }

    // ---------- spesa: abitudini dagli scontrini ----------
    if (route === "spesa" && req.method === "GET") {
      return json(await shoppingInsights(todayIn(await familyTz())));
    }

    if (route === "receipts" && req.method === "DELETE") {
      const key = url.searchParams.get("key") || "";
      if (!RECEIPT_KEY_RE.test(key)) return json({ error: "Scontrino non valido" }, 400);
      const r = (await s.get(key, { type: "json" })) as any;
      const trash = r ? await toTrash({ type: "receipt", label: `Scontrino ${r.store || ""} ${r.date}`.replace(/\s+/g, " "), by: actorOf(req).name, data: { key, value: r } }) : "";
      await s.delete(key);
      return json({ ok: true, trash });
    }

    // ---------- cestino, ripristino e backup ----------
    if (route === "trash" && req.method === "GET") {
      return json({ entries: await listTrash(), backups: await listBackups() });
    }

    if (route === "trash/restore" && req.method === "POST") {
      const key = url.searchParams.get("key") || "";
      if (!/^trash\/\d{14}-[a-z0-9-]{8}$/.test(key)) return json({ error: "Elemento non valido" }, 400);
      return json(await restoreTrash(key));
    }

    // Ripristino di liste da una copia rimasta su un telefono (non sovrascrive niente)
    if (route === "restore/lists" && req.method === "POST") {
      const body = await req.json();
      return json(await restoreLists(Array.isArray(body.lists) ? body.lists.slice(0, 30) : [], Array.isArray(body.items) ? body.items.slice(0, 2000) : []));
    }

    if (route === "backups/restore" && req.method === "POST") {
      const date = url.searchParams.get("date") || "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "Data non valida" }, 400);
      return json(await restoreFromBackup(date));
    }

    if (route === "settings" && req.method === "PUT") {
      const body = await req.json();
      const people = (Array.isArray(body.people) ? body.people : [])
        .slice(0, 20)
        .map((p: any) => ({
          id: typeof p.id === "string" && /^[a-z0-9-]{1,40}$/.test(p.id) ? p.id : randomUUID().slice(0, 8),
          name: str(p.name, 30) || "Senza nome",
          color: typeof p.color === "string" && /^#[0-9a-f]{6}$/i.test(p.color) ? p.color : "#868e96",
          avatar: cleanAvatar(p.avatar),
        }));
      const settings = { people: people.length ? people : DEFAULT_SETTINGS.people };
      await s.setJSON("settings", settings);
      return json(settings);
    }

    return json({ error: "Non trovato" }, 404);
  } catch (err: any) {
    return json({ error: err?.message || "Errore" }, 400);
  }
};

export const config: Config = { path: "/api/*" };
