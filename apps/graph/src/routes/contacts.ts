// Kontakte im Schema von Microsoft Graph (contact, contactFolder, delta) über SOGo-CardDAV.
import type { FastifyInstance, FastifyRequest } from "fastify";
import { BadRequest, GraphError, NotFound } from "../errors.js";
import { page, parseOData, pick } from "../lib/odata.js";
import type { DavCollection, DavObject } from "../dav/backend.js";
import { body, q, route, type DavCtx } from "../dav/context.js";
import {
  applyContactInput, graphContact, imageSize, newContact, parseCard, photoOf, serializeCard, setPhoto, type ContactInput, type GraphContact,
} from "../dav/contact.js";
import { collectionId, decodeToken, DeltaTokenInvalid, encodeToken, objectId, parseCollectionId, parseObjectId } from "../dav/ids.js";
import { applyQuery } from "../dav/query.js";
import { personSearch } from "../dav/search.js";
import { registerSearchProvider } from "../lib/search.js";

const TAG = "Contacts";

const defaultOf = (books: DavCollection[]) => books.find((b) => /\/personal$/.test(b.path)) ?? books[0];
const folderOut = (b: DavCollection) => ({ id: collectionId(b.path), displayName: b.displayName, parentFolderId: "", wellKnownName: /\/personal$/.test(b.path) ? "contacts" : null });

async function bookPath(req: FastifyRequest, ctx: DavCtx) {
  const books = await ctx.backend.listCollections("addressbook");
  const id = (req.params as Record<string, string | undefined>).folderId;
  if (id) {
    const p = parseCollectionId(id);
    if (!books.some((b) => b.path === p)) throw NotFound("contacts.folderNotFound");
    return p;
  }
  const d = defaultOf(books);
  if (!d) throw NotFound("contacts.noAddressBook");
  return d.path;
}

function contacts(path: string, objs: DavObject[]): GraphContact[] {
  const out: GraphContact[] = [];
  for (const obj of objs) {
    try {
      const card = parseCard(obj.data);
      if (card.name === "VCARD") out.push(graphContact(card, { path, obj, folderId: collectionId(path) }));
    } catch { /* überspringen */ }
  }
  return out;
}

async function load(ctx: DavCtx, id: string) {
  const ref = parseObjectId(id);
  // Der Pfad in der ID kommt vom Aufrufer: nur Adressbücher dieses Postfachs ("Contacts/../…" verließe es sonst)
  if (!(await ctx.backend.listCollections("addressbook")).some((b) => b.path === ref.path)) throw NotFound("contacts.notFound");
  const obj = await ctx.backend.getObject(ref.path, ref.name);
  if (!obj) throw NotFound("contacts.notFound");
  return { ref, obj, card: parseCard(obj.data) };
}

export async function contactRoutes(app: FastifyInstance) {
  // Personensuche (persönliche Kontakte) für POST /v1.0/search/query
  registerSearchProvider(personSearch);
  // Kontaktfotos kommen roh (PUT .../photo/$value)
  app.addContentTypeParser(/^(image\/|application\/octet-stream)/, { parseAs: "buffer", bodyLimit: 5 * 1024 * 1024 }, (_req, b, done) => done(null, b));
  route(app, "GET", "/contactFolders", TAG, async (req, _r, ctx) => {
    const query = parseOData(q(req));
    const { items, nextSkip } = applyQuery((await ctx.backend.listCollections("addressbook")).map(folderOut), query, 100);
    return page({ baseUrl: ctx.base, path: req.url.split("?")[0], items, query, nextSkip, context: `${ctx.base}/v1.0/$metadata#Collection(microsoft.graph.contactFolder)` });
  });
  route(app, "GET", "/contactFolders/:folderId", TAG, async (req, _r, ctx) => {
    const p = await bookPath(req, ctx);
    return folderOut((await ctx.backend.listCollections("addressbook")).find((b) => b.path === p)!);
  });
  route(app, "POST", "/contactFolders", TAG, async (req, reply, ctx) => {
    const b = body<{ displayName?: string }>(req);
    if (!b.displayName) throw BadRequest("request.required", { name: "displayName" });
    reply.status(201);
    return folderOut(await ctx.backend.createCollection("addressbook", b.displayName));
  });
  route(app, "PATCH", "/contactFolders/:folderId", TAG, async (req, _r, ctx) => {
    const p = await bookPath(req, ctx);
    return folderOut(await ctx.backend.updateCollection(p, { displayName: body<{ displayName?: string }>(req).displayName }));
  });
  route(app, "DELETE", "/contactFolders/:folderId", TAG, async (req, reply, ctx) => {
    const p = await bookPath(req, ctx);
    if (defaultOf(await ctx.backend.listCollections("addressbook"))?.path === p) throw BadRequest("contacts.defaultFolderDelete");
    await ctx.backend.deleteCollection(p);
    return reply.status(204).send();
  });

  for (const scope of ["", "/contactFolders/:folderId"]) {
    route(app, "GET", `${scope}/contacts`, TAG, async (req, _r, ctx) => {
      const path = await bookPath(req, ctx);
      const query = parseOData(q(req));
      const all = contacts(path, await ctx.backend.listObjects(path));
      const { items, nextSkip, total } = applyQuery(all, query, 10, (a, b) => a.displayName.localeCompare(b.displayName));
      return page({ baseUrl: ctx.base, path: req.url.split("?")[0], items, query, nextSkip, total, context: `${ctx.base}/v1.0/$metadata#Collection(microsoft.graph.contact)` });
    });
    route(app, "POST", `${scope}/contacts`, TAG, async (req, reply, ctx) => {
      const path = await bookPath(req, ctx);
      const { card, uid } = newContact(body<ContactInput>(req));
      const obj = await ctx.backend.putObject(path, `${uid}.vcf`, serializeCard(card), null);
      reply.status(201);
      return graphContact(parseCard(obj.data), { path, obj, folderId: collectionId(path) });
    });
    route(app, "GET", `${scope}/contacts/delta`, TAG, async (req, _r, ctx) => {
      const qs = q(req);
      const t = qs.$deltatoken ?? qs.$skiptoken;
      const tok = t ? decodeToken<{ p: string; s: string }>(t) : { p: await bookPath(req, ctx), s: "" };
      // signiert (dav/ids.ts) und trotzdem geprüft: nur Adressbücher dieses Postfachs
      if (t && !(await ctx.backend.listCollections("addressbook")).some((b) => b.path === tok.p)) throw DeltaTokenInvalid();
      const res = await ctx.backend.sync(tok.p, tok.s || undefined);
      const value: unknown[] = [...contacts(tok.p, res.changed)];
      for (const n of res.deleted) value.push({ "@odata.type": "#microsoft.graph.contact", id: objectId(tok.p, n), "@removed": { reason: "deleted" } });
      const link = new URL(req.url.split("?")[0], ctx.base);
      link.searchParams.set("$deltatoken", encodeToken({ p: tok.p, s: res.token }));
      return { "@odata.context": `${ctx.base}/v1.0/$metadata#Collection(contact)`, value, "@odata.deltaLink": link.toString() };
    });
  }

  for (const scope of ["", "/contactFolders/:folderId"]) {
    route(app, "GET", `${scope}/contacts/:id`, TAG, async (req, _r, ctx) => {
      const { ref, obj, card } = await load(ctx, (req.params as { id: string }).id);
      const c = graphContact(card, { path: ref.path, obj, folderId: collectionId(ref.path) });
      const sel = parseOData(q(req)).select;
      return sel ? pick(c as unknown as Record<string, unknown>, sel) : c;
    });
    route(app, "PATCH", `${scope}/contacts/:id`, TAG, async (req, _r, ctx) => {
      const { ref, obj, card } = await load(ctx, (req.params as { id: string }).id);
      applyContactInput(card, body<ContactInput>(req));
      const saved = await ctx.backend.putObject(ref.path, obj.name, serializeCard(card), obj.etag || undefined);
      return graphContact(parseCard(saved.data), { path: ref.path, obj: saved, folderId: collectionId(ref.path) });
    });
    route(app, "DELETE", `${scope}/contacts/:id`, TAG, async (req, reply, ctx) => {
      const { ref, obj } = await load(ctx, (req.params as { id: string }).id);
      await ctx.backend.deleteObject(ref.path, obj.name, obj.etag || undefined);
      return reply.status(204).send();
    });

    // --- Kontaktfoto (profilePhoto) aus vCard PHOTO
    route(app, "GET", `${scope}/contacts/:id/photo`, TAG, async (req, _r, ctx) => {
      const { ref, obj, card } = await load(ctx, (req.params as { id: string }).id);
      const ph = photoOf(card);
      if (!ph) throw NoPhoto();
      const size = imageSize(ph.data);
      return {
        "@odata.context": `${ctx.base}${ctx.prefix}/contacts('${objectId(ref.path, obj.name)}')/photo/$entity`,
        "@odata.mediaContentType": ph.type,
        "@odata.mediaEtag": `W/"${obj.etag.replace(/^W\//, "").replace(/"/g, "")}"`,
        id: size ? `${size.width}X${size.height}` : "default",
        width: size?.width ?? null,
        height: size?.height ?? null,
      };
    });
    route(app, "GET", `${scope}/contacts/:id/photo/$value`, TAG, async (req, reply, ctx) => {
      const { card } = await load(ctx, (req.params as { id: string }).id);
      const ph = photoOf(card);
      if (!ph) throw NoPhoto();
      // Der Typ steht in der vCard (auch aus fremden Quellen): nur Bildtypen ausliefern, und der Browser rät nicht selbst
      const type = /^image\/(jpeg|png|gif|bmp|webp)$/i.test(ph.type.trim()) ? ph.type.trim().toLowerCase() : "application/octet-stream";
      return reply.header("X-Content-Type-Options", "nosniff").type(type).send(ph.data);
    });
    route(app, "PUT", `${scope}/contacts/:id/photo/$value`, TAG, async (req, reply, ctx) => {
      const { ref, obj, card } = await load(ctx, (req.params as { id: string }).id);
      const data = req.body;
      if (!Buffer.isBuffer(data) || !data.length) throw BadRequest("contacts.photoDataMissing");
      const type = String(req.headers["content-type"] ?? "image/jpeg").split(";")[0].trim().toLowerCase();
      if (!/^image\/(jpeg|png|gif|bmp)$/.test(type)) throw BadRequest("contacts.photoType");
      if (data.length > 4 * 1024 * 1024) throw BadRequest("contacts.photoTooLarge");
      setPhoto(card, { type, data });
      await ctx.backend.putObject(ref.path, obj.name, serializeCard(card), obj.etag || undefined);
      return reply.status(200).send();
    });
    route(app, "DELETE", `${scope}/contacts/:id/photo/$value`, TAG, async (req, reply, ctx) => {
      const { ref, obj, card } = await load(ctx, (req.params as { id: string }).id);
      if (!photoOf(card)) throw NoPhoto();
      setPhoto(card, undefined);
      await ctx.backend.putObject(ref.path, obj.name, serializeCard(card), obj.etag || undefined);
      return reply.status(204).send();
    });
  }
}

const NoPhoto = () => new GraphError(404, "ImageNotFound", "contacts.noPhoto");
