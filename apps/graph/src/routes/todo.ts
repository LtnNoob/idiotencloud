// Microsoft To Do (todoTaskList, todoTask, delta) über VTODO-Kalender in SOGo.
import type { FastifyInstance, FastifyRequest } from "fastify";
import { BadRequest, NotFound } from "../errors.js";
import { page, parseOData } from "../lib/odata.js";
import { isTaskCollection, type DavCollection, type DavObject } from "../dav/backend.js";
import { body, q, route, type DavCtx } from "../dav/context.js";
import { finishCal, parseCal } from "../dav/event.js";
import { collectionId, decodeToken, DeltaTokenInvalid, encodeToken, objectId, parseCollectionId, parseObjectId } from "../dav/ids.js";
import { applyQuery } from "../dav/query.js";
import { applyTaskInput, graphTask, newTask, type GraphTask, type TaskInput } from "../dav/todo.js";

const TAG = "To Do";

async function taskLists(ctx: DavCtx) {
  return (await ctx.backend.listCollections("calendar")).filter(isTaskCollection);
}
const isDefault = (c: DavCollection) => /\/personal$/.test(c.path);
const listOut = (c: DavCollection) => ({
  "@odata.etag": `W/"${c.ctag ?? ""}"`,
  id: collectionId(c.path),
  displayName: c.displayName,
  isOwner: true,
  isShared: false,
  wellknownListName: isDefault(c) ? "defaultList" : "none",
});

async function listPath(req: FastifyRequest, ctx: DavCtx) {
  const p = parseCollectionId((req.params as { listId: string }).listId);
  if (!(await taskLists(ctx)).some((c) => c.path === p)) throw NotFound("todo.listNotFound");
  return p;
}

function tasks(ctx: DavCtx, path: string, objs: DavObject[]): GraphTask[] {
  const out: GraphTask[] = [];
  for (const obj of objs) {
    try {
      const pc = parseCal(obj.data, "VTODO");
      if (pc.master) out.push(graphTask(pc.master, { path, obj, tz: ctx.tz }));
    } catch { /* überspringen */ }
  }
  return out;
}

async function load(ctx: DavCtx, req: FastifyRequest) {
  const path = await listPath(req, ctx);
  const ref = parseObjectId((req.params as { taskId: string }).taskId);
  if (ref.path !== path) throw NotFound("todo.taskNotFound");
  const obj = await ctx.backend.getObject(path, ref.name);
  if (!obj) throw NotFound("todo.taskNotFound");
  const pc = parseCal(obj.data, "VTODO");
  if (!pc.master) throw NotFound("todo.taskNotFound");
  return { path, obj, pc, vt: pc.master };
}

export async function todoRoutes(app: FastifyInstance) {
  route(app, "GET", "/todo/lists", TAG, async (req, _r, ctx) => {
    const query = parseOData(q(req));
    const { items, nextSkip } = applyQuery((await taskLists(ctx)).map(listOut), query, 100);
    return page({ baseUrl: ctx.base, path: req.url.split("?")[0], items, query, nextSkip, context: `${ctx.base}/v1.0/$metadata#Collection(microsoft.graph.todoTaskList)` });
  });
  route(app, "GET", "/todo/lists/:listId", TAG, async (req, _r, ctx) => {
    const p = await listPath(req, ctx);
    return listOut((await taskLists(ctx)).find((c) => c.path === p)!);
  });
  route(app, "POST", "/todo/lists", TAG, async (req, reply, ctx) => {
    const b = body<{ displayName?: string }>(req);
    if (!b.displayName) throw BadRequest("request.required", { name: "displayName" });
    reply.status(201);
    return listOut(await ctx.backend.createCollection("calendar", b.displayName, { components: ["VTODO"] }));
  });
  route(app, "PATCH", "/todo/lists/:listId", TAG, async (req, _r, ctx) => {
    const p = await listPath(req, ctx);
    return listOut(await ctx.backend.updateCollection(p, { displayName: body<{ displayName?: string }>(req).displayName }));
  });
  route(app, "DELETE", "/todo/lists/:listId", TAG, async (req, reply, ctx) => {
    const p = await listPath(req, ctx);
    if (isDefault({ path: p } as DavCollection)) throw BadRequest("todo.defaultListDelete");
    await ctx.backend.deleteCollection(p);
    return reply.status(204).send();
  });

  route(app, "GET", "/todo/lists/:listId/tasks", TAG, async (req, _r, ctx) => {
    const p = await listPath(req, ctx);
    const query = parseOData(q(req));
    const { items, nextSkip, total } = applyQuery(tasks(ctx, p, await ctx.backend.listObjects(p, { comp: "VTODO" })),query, 100);
    return page({ baseUrl: ctx.base, path: req.url.split("?")[0], items, query, nextSkip, total, context: `${ctx.base}/v1.0/$metadata#Collection(microsoft.graph.todoTask)` });
  });
  route(app, "POST", "/todo/lists/:listId/tasks", TAG, async (req, reply, ctx) => {
    const p = await listPath(req, ctx);
    const b = body<TaskInput>(req);
    if (!b.title) throw BadRequest("request.required", { name: "title" });
    const { cal, uid } = newTask(b);
    const obj = await ctx.backend.putObject(p, `${uid}.ics`, finishCal(cal), null);
    reply.status(201);
    return graphTask(parseCal(obj.data, "VTODO").master!, { path: p, obj, tz: ctx.tz });
  });
  route(app, "GET", "/todo/lists/:listId/tasks/delta", TAG, async (req, _r, ctx) => {
    const qs = q(req);
    const t = qs.$deltatoken ?? qs.$skiptoken;
    // Die Liste aus dem Pfad wird immer geprüft; ein Token (signiert, dav/ids.ts) gilt nur für genau diese Liste
    const lp = await listPath(req, ctx);
    const tok = t ? decodeToken<{ p: string; s: string }>(t) : { p: lp, s: "" };
    if (tok.p !== lp) throw DeltaTokenInvalid();
    const res = await ctx.backend.sync(tok.p, tok.s || undefined);
    const value: unknown[] = [...tasks(ctx, tok.p, res.changed)];
    for (const n of res.deleted) value.push({ "@odata.type": "#microsoft.graph.todoTask", id: objectId(tok.p, n), "@removed": { reason: "deleted" } });
    const link = new URL(req.url.split("?")[0], ctx.base);
    link.searchParams.set("$deltatoken", encodeToken({ p: tok.p, s: res.token }));
    return { "@odata.context": `${ctx.base}/v1.0/$metadata#Collection(todoTask)`, value, "@odata.deltaLink": link.toString() };
  });
  route(app, "GET", "/todo/lists/:listId/tasks/:taskId", TAG, async (req, _r, ctx) => {
    const { path, obj, vt } = await load(ctx, req);
    return graphTask(vt, { path, obj, tz: ctx.tz });
  });
  route(app, "PATCH", "/todo/lists/:listId/tasks/:taskId", TAG, async (req, _r, ctx) => {
    const { path, obj, pc, vt } = await load(ctx, req);
    applyTaskInput(vt, body<TaskInput>(req));
    const saved = await ctx.backend.putObject(path, obj.name, finishCal(pc.cal), obj.etag || undefined);
    return graphTask(parseCal(saved.data, "VTODO").master!, { path, obj: saved, tz: ctx.tz });
  });
  route(app, "DELETE", "/todo/lists/:listId/tasks/:taskId", TAG, async (req, reply, ctx) => {
    const { path, obj } = await load(ctx, req);
    await ctx.backend.deleteObject(path, obj.name, obj.etag || undefined);
    return reply.status(204).send();
  });
}
