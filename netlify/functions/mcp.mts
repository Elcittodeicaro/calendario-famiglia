// Server MCP: permette a Claude (app o claude.ai, come "connettore personalizzato")
// di leggere e aggiornare il calendario di famiglia, le liste, i messaggi e gli scontrini.
// Protetto da una chiave dedicata (MCP_TOKEN), diversa dal codice famiglia:
//   - intestazione  Authorization: Bearer <chiave>
//   - oppure URL    https://…/mcp/<chiave>
import type { Config, Context } from "@netlify/functions";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { timingSafeEqual } from "node:crypto";
import { store, readPrefix, addDays } from "../lib/shared.mts";
import {
  DEFAULT_SETTINGS, agenda, saveEvent, findEventById, getLists, saveItem,
  postMessage, recentMessages, saveReceipt, shoppingInsights, familyTz, todayIn, norm, listRaces, type Actor,
} from "../lib/data.mts";

const CLAUDE: Actor = { name: "Claude", device: "claude" };
const GIORNI = ["domenica", "lunedì", "martedì", "mercoledì", "giovedì", "venerdì", "sabato"];
const weekday = (d: string) => GIORNI[new Date(d + "T12:00:00Z").getUTCDay()];
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Date as YYYY-MM-DD");
const TIME = z.string().regex(/^\d{2}:\d{2}$/).describe("24h time as HH:MM");
const ALERT = z.enum(["none", "0", "15", "30", "60", "120", "1440", "morning"])
  .describe("Reminder: minutes before start ('0','15','30','60','120'), '1440' = day before, 'morning' = 8:00 that day (all-day events), 'none'");

function checkToken(req: Request): boolean {
  const expected = Netlify.env.get("MCP_TOKEN") || "";
  if (!expected) return false;
  const bearer = req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1] || "";
  const fromPath = new URL(req.url).pathname.match(/^\/mcp\/([A-Za-z0-9_-]+)\/?$/)?.[1] || "";
  const got = bearer || fromPath;
  const a = Buffer.from(got);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 1) }] });
const fail = (msg: string) => ({ content: [{ type: "text" as const, text: msg }], isError: true });

async function people() {
  const s = (await store().get("settings", { type: "json" })) as any;
  // solo id e nome: niente foto degli avatar nel contesto di Claude
  return (((s && s.people) || DEFAULT_SETTINGS.people) as any[]).map((p) => ({ id: p.id as string, name: p.name as string }));
}
// Accetta id o nomi ("Mamma", "papà") e li trasforma in id
async function resolvePeople(values: string[] | undefined) {
  if (!values || !values.length) return [];
  const ps = await people();
  return values.map((v) => ps.find((p) => p.id === v || norm(p.name) === norm(v))?.id).filter(Boolean) as string[];
}
async function resolveList(value: string | undefined) {
  const lists = await getLists();
  if (!value) return (lists.find((l) => l.id === "dafare") || lists[0])?.id || "";
  return lists.find((l) => l.id === value || norm(l.name) === norm(value))?.id || "";
}
async function findItem(id: string) {
  const items = await readPrefix("li/");
  return items.find((i: any) => i.id === id || i._key === id) as any;
}

function describeEvent(ev: any, names: Map<string, string>) {
  const n = (ids: string[]) => (ids || []).map((i) => names.get(i)).filter(Boolean);
  return {
    id: ev.id, title: ev.title,
    time: ev.allDay ? "all day" : ev.start, end: ev.end || undefined,
    multi_day: ev.endDate ? `${ev.date} → ${ev.endDate}` : undefined,
    repeat: ev.repeat !== "none" ? `${ev.repeat}${ev.until ? " until " + ev.until : ""}` : undefined,
    for: n(ev.who), handled_by: n(ev.care), place: ev.place || undefined, note: ev.note || undefined,
    race: ev.race || undefined, registration: ev.race ? (ev.reg === "done" ? "done" : ev.reg === "todo" ? "todo" : "unknown") : undefined,
    link: ev.link || undefined, added_by: ev.by || undefined,
  };
}

const later = (context: Context, p: Promise<unknown>) => {
  const safe = p.catch((e) => console.log("errore notifica", e));
  if (context && typeof context.waitUntil === "function") context.waitUntil(safe);
  else return safe;
};

function buildServer(context: Context) {
  const server = new McpServer({ name: "calendario-famiglia", version: "1.0.0" });
  const log = (tool: string, args: unknown) => console.info("mcp", tool, JSON.stringify(args).slice(0, 300));

  server.registerTool("get_family_overview", {
    title: "Panoramica della famiglia",
    description: "Call this first. Returns today's date and weekday in the family's time zone, the people (ids and names) and the shared lists. The family speaks Italian.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => {
    const tz = await familyTz();
    const today = todayIn(tz);
    const lists = await getLists();
    const items = await readPrefix("li/");
    return ok({
      today, weekday: weekday(today), timezone: tz,
      people: await people(),
      lists: lists.map((l) => ({ ...l, open_items: items.filter((i: any) => i.list === l.id && !i.done).length })),
    });
  });

  server.registerTool("list_agenda", {
    title: "Impegni e cose da fare in un periodo",
    description: "Family calendar between two dates (inclusive, max 62 days), with recurring and multi-day events expanded day by day, plus to-dos due in that period (overdue to-dos are shown on today).",
    inputSchema: { from: DATE, to: DATE.optional().describe("End date, defaults to 'from'") },
    annotations: { readOnlyHint: true },
  }, async ({ from, to }) => {
    log("list_agenda", { from, to });
    to = to && to >= from ? to : from;
    if (Date.parse(to) - Date.parse(from) > 62 * 864e5) return fail("Range too long: max 62 days.");
    const names = new Map((await people()).map((p) => [p.id, p.name]));
    const today = todayIn(await familyTz());
    const occ = await agenda(from, to);
    const items = (await readPrefix("li/")).filter((i: any) => !i.done && i.due);
    const lists = new Map((await getLists()).map((l) => [l.id, l.name]));
    const days: any[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const events = occ.filter((o) => o.date === d).map((o) => describeEvent(o.ev, names));
      const todos = items.filter((i: any) => i.due === d || (d === today && i.due < today)).map((i: any) => ({
        id: i.id, text: i.text, list: lists.get(i.list), due: i.due, due_time: i.dueTime || undefined,
        overdue: i.due < today || undefined, handled_by: (i.care || []).map((c: string) => names.get(c)).filter(Boolean),
      }));
      if (events.length || todos.length) days.push({ date: d, weekday: weekday(d), events, todos });
    }
    return ok({ from, to, days });
  });

  server.registerTool("search_events", {
    title: "Cerca impegni",
    description: "Search all family events (past and future) by words in the title or notes. Returns ids usable with update_event.",
    inputSchema: { query: z.string().min(2) },
    annotations: { readOnlyHint: true },
  }, async ({ query }) => {
    const q = norm(query);
    const names = new Map((await people()).map((p) => [p.id, p.name]));
    const all = [...(await readPrefix("ev/")), ...(await readPrefix("rec/")), ...(await readPrefix("span/"))];
    const hits = all.filter((e: any) => norm(`${e.title} ${e.note || ""}`).includes(q))
      .sort((a: any, b: any) => b.date.localeCompare(a.date)).slice(0, 30)
      .map((e: any) => ({ date: e.date, ...describeEvent(e, names) }));
    return ok({ results: hits });
  });

  const eventFields = {
    title: z.string().min(1).max(120),
    date: DATE.describe("Day of the event (first day if multi-day; series start if repeating)"),
    start_time: TIME.optional().describe("Omit for all-day events"),
    end_time: TIME.optional(),
    end_date: DATE.optional().describe("Last day for multi-day events (trips, holidays). Not with repeat."),
    for_people: z.array(z.string()).optional().describe("Who the event is for: person ids or names"),
    handled_by: z.array(z.string()).optional().describe("Who takes care of it (e.g. who drives the kids): ids or names"),
    repeat: z.enum(["none", "daily", "weekly", "monthly", "yearly"]).optional(),
    repeat_until: DATE.optional(),
    note: z.string().max(2000).optional(),
    place: z.string().max(120).optional().describe("Where (town, venue)"),
    is_race: z.boolean().optional().describe("True for sport races / rides the user takes part in: they also appear in the app's 'Gare' overview"),
    registration: z.enum(["todo", "done"]).optional().describe("Race registration: 'todo' = still to register, 'done' = registered"),
    link: z.string().url().optional().describe("Official web page"),
    alert: ALERT.optional(),
  };
  const toBody = async (a: any) => ({
    title: a.title, date: a.date, start: a.start_time || "", end: a.end_time || "",
    allDay: !a.start_time, endDate: a.end_date || "",
    who: await resolvePeople(a.for_people), care: await resolvePeople(a.handled_by),
    repeat: a.repeat || "none", until: a.repeat_until || "", note: a.note || "", alert: a.alert,
    place: a.place || "", race: !!a.is_race, reg: a.registration || "", link: a.link || "",
  });

  server.registerTool("add_event", {
    title: "Aggiungi impegno",
    description: "Add an event to the shared family calendar. The other family members get a notification ('Claude ha aggiunto…'). Check with list_agenda for conflicts first when it matters.",
    inputSchema: eventFields,
  }, async (a) => {
    log("add_event", a);
    try {
      const { ev, notify } = await saveEvent({ ...(await toBody(a)), by: "Claude" }, CLAUDE);
      await later(context, notify);
      return ok({ saved: true, id: ev.id, date: ev.date, title: ev.title });
    } catch (e: any) { return fail(e.message); }
  });

  server.registerTool("update_event", {
    title: "Modifica impegno",
    description: "Change an existing event by id (from list_agenda or search_events). Only the fields you pass are changed. For repeating events the change applies to the whole series.",
    inputSchema: { id: z.string(), ...Object.fromEntries(Object.entries(eventFields).map(([k, v]) => [k, (v as any).optional()])) },
  }, async (a: any) => {
    log("update_event", a);
    const old = await findEventById(a.id);
    if (!old) return fail("Event not found.");
    const patch = await toBody({ ...a, title: a.title ?? old.title, date: a.date ?? old.date });
    const body: any = { ...old };
    if (a.title !== undefined) body.title = patch.title;
    if (a.date !== undefined) body.date = patch.date;
    if (a.start_time !== undefined) { body.start = patch.start; body.allDay = false; }
    if (a.end_time !== undefined) body.end = patch.end;
    if (a.end_date !== undefined) body.endDate = patch.endDate;
    if (a.for_people !== undefined) body.who = patch.who;
    if (a.handled_by !== undefined) body.care = patch.care;
    if (a.repeat !== undefined) body.repeat = patch.repeat;
    if (a.repeat_until !== undefined) body.until = patch.until;
    if (a.note !== undefined) body.note = patch.note;
    if (a.alert !== undefined) body.alert = patch.alert;
    if (a.place !== undefined) body.place = patch.place;
    if (a.is_race !== undefined) body.race = patch.race;
    if (a.registration !== undefined) body.reg = patch.reg;
    if (a.link !== undefined) body.link = patch.link;
    try {
      const { ev, notify } = await saveEvent(body, CLAUDE);
      await later(context, notify);
      return ok({ saved: true, id: ev.id, date: ev.date, title: ev.title });
    } catch (e: any) { return fail(e.message); }
  });

  server.registerTool("list_races", {
    title: "Gare",
    description: "All events marked as races (is_race), past and upcoming, with place, registration status and link. Use for questions like 'which races do I have this year?'.",
    inputSchema: { include_past: z.boolean().optional() },
    annotations: { readOnlyHint: true },
  }, async ({ include_past }) => {
    const names = new Map((await people()).map((p) => [p.id, p.name]));
    const today = todayIn(await familyTz());
    const races = (await listRaces()).filter((e: any) => include_past || (e.endDate || e.date) >= today);
    return ok(races.map((e: any) => ({ date: e.date, weekday: weekday(e.date), days_to_go: Math.round((Date.parse(e.date) - Date.parse(today)) / 864e5), ...describeEvent(e, names) })));
  });

  server.registerTool("get_lists", {
    title: "Liste condivise",
    description: "Shared lists (Spesa = groceries, Da fare = to-dos, and others) with their open items. Set include_done to also see completed items.",
    inputSchema: { list: z.string().optional().describe("List id or name; omit for all"), include_done: z.boolean().optional() },
    annotations: { readOnlyHint: true },
  }, async ({ list, include_done }) => {
    const lists = await getLists();
    const names = new Map((await people()).map((p) => [p.id, p.name]));
    const items = await readPrefix("li/");
    const pick = list ? lists.filter((l) => l.id === list || norm(l.name) === norm(list)) : lists;
    return ok(pick.map((l) => ({
      id: l.id, name: l.name,
      items: items.filter((i: any) => i.list === l.id && (include_done || !i.done)).map((i: any) => ({
        id: i.id, text: i.text, done: i.done || undefined, due: i.due || undefined, due_time: i.dueTime || undefined,
        handled_by: (i.care || []).map((c: string) => names.get(c)).filter(Boolean), added_by: i.by || undefined,
      })),
    })));
  });

  server.registerTool("add_todo", {
    title: "Aggiungi alla lista",
    description: "Add an item to a shared list: groceries go to 'Spesa', tasks to 'Da fare' (default). With a due date it also appears in the calendar and triggers a reminder (9:00 that day, or 1 hour before due_time).",
    inputSchema: {
      text: z.string().min(1).max(200),
      list: z.string().optional().describe("List id or name, e.g. 'spesa' or 'Da fare'"),
      due_date: DATE.optional(), due_time: TIME.optional(),
      handled_by: z.array(z.string()).optional().describe("Who should do it: ids or names"),
    },
  }, async (a) => {
    log("add_todo", a);
    const list = await resolveList(a.list);
    if (!list) return fail(`List not found. Available: ${(await getLists()).map((l) => l.name).join(", ")}`);
    try {
      const item = await saveItem({ list, text: a.text, due: a.due_date, dueTime: a.due_time, care: await resolvePeople(a.handled_by), by: "Claude" });
      return ok({ saved: true, id: item.id, list, text: item.text, due: item.due || undefined });
    } catch (e: any) { return fail(e.message); }
  });

  server.registerTool("complete_todo", {
    title: "Segna come fatto",
    description: "Mark a list item as done (or not done with done=false).",
    inputSchema: { id: z.string(), done: z.boolean().optional() },
  }, async ({ id, done }) => {
    const it = await findItem(id);
    if (!it) return fail("Item not found.");
    const saved = await saveItem({ ...it, done: done ?? true, doneAt: 0, hadDue: !!it.due });
    return ok({ saved: true, id: saved.id, text: saved.text, done: saved.done });
  });

  server.registerTool("send_message", {
    title: "Manda un messaggio in famiglia",
    description: "Post a message in the family chat inside the app, signed 'Claude'. Everyone gets a notification. Optionally attach a to-do (todo_id) that they can tick from the chat. Show the user the text before sending.",
    inputSchema: { text: z.string().min(1).max(2000), todo_id: z.string().optional() },
  }, async ({ text, todo_id }) => {
    log("send_message", { text, todo_id });
    let ref = null;
    if (todo_id) {
      const it = await findItem(todo_id);
      if (!it) return fail("To-do not found.");
      ref = { type: "item", key: it._key, text: it.text };
    }
    const { msg, notify } = await postMessage({ text, ref, pid: "claude" }, CLAUDE);
    await later(context, notify);
    return ok({ sent: true, at: new Date(msg.at).toISOString() });
  });

  server.registerTool("read_messages", {
    title: "Leggi la chat di famiglia",
    description: "Recent messages from the family chat (oldest first).",
    inputSchema: { limit: z.number().int().min(1).max(100).optional() },
    annotations: { readOnlyHint: true },
  }, async ({ limit }) => {
    const msgs = await recentMessages(limit || 20);
    return ok(msgs.map((m) => ({ from: m.by, at: new Date(m.at).toISOString(), text: m.text || undefined, todo: m.ref?.text })));
  });

  server.registerTool("add_receipt", {
    title: "Registra scontrino",
    description:
      "Record a shopping receipt, usually from a photo the user shares. Read every line item. Use short generic Italian product names, lowercase, " +
      "without brands, sizes or codes (e.g. 'latte', 'pane', 'mele', 'pannolini', 'detersivo piatti') so the same product matches across receipts. " +
      "price = what was paid for that line in euros, after line discounts. category, one of: frutta e verdura, carne e pesce, latticini, pane e forno, " +
      "dispensa, surgelati, bevande, casa e pulizia, igiene, bimbi, altro. Matching open items on the Spesa list are ticked automatically. " +
      "Afterwards tell the user what was ticked and mention any shopping suggestions.",
    inputSchema: {
      store: z.string().max(80).optional(),
      date: DATE.optional().describe("Receipt date; defaults to today"),
      total: z.number().optional().describe("Total paid in euros"),
      items: z.array(z.object({
        name: z.string().min(1).max(80),
        quantity: z.number().optional(),
        price: z.number().optional(),
        category: z.string().max(40).optional(),
      })).min(1).max(200),
    },
  }, async (a) => {
    log("add_receipt", { store: a.store, date: a.date, items: a.items.length });
    try {
      const today = todayIn(await familyTz());
      const { receipt, checked } = await saveReceipt({ ...a, by: "Claude" }, today);
      const ins = await shoppingInsights(today);
      return ok({
        saved: true, date: receipt.date, store: receipt.store, total: receipt.total, items: receipt.items.length,
        ticked_on_spesa_list: checked, suggestions: ins.suggestions.slice(0, 5), month_total: ins.month.total,
      });
    } catch (e: any) { return fail(e.message); }
  });

  server.registerTool("shopping_insights", {
    title: "Abitudini di spesa",
    description: "What the family usually buys and how often (from recorded receipts), what is probably running out now (suggestions), and spending this month by category.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => ok(await shoppingInsights(todayIn(await familyTz()))));

  return server;
}

export default async (req: Request, context: Context) => {
  if (!checkToken(req)) return new Response("Unauthorized", { status: 401 });
  // Server senza stato: solo POST (un GET aprirebbe un flusso SSE che una funzione non può tenere aperto)
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
  const server = buildServer(context);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(req);
};

export const config: Config = { path: ["/mcp", "/mcp/*"] };
