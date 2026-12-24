// Rendert die Claude-Design-Vorlagen (design/workspace/project/*.dc.html) zu statischem HTML,
// damit sie mit Playwright als Vergleichsbild fotografiert werden können.
// Ersetzt die Laufzeit support.js: {{ausdruck}}, <sc-for list as>, <sc-if value>, <helmet>.
// Aufruf: node scripts/render-vorlagen.mjs <quellordner> <zielordner>
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { join, basename } from "node:path";

const [src = "../../design/workspace/project", out = "docs/vorlagen-html"] = process.argv.slice(2);
mkdirSync(out, { recursive: true });

class DCLogic {
  constructor() { this.state = undefined; this.props = {}; }
  setState(s) { this.state = { ...(this.state ?? {}), ...s }; }
}

function lookup(scope, expr) {
  expr = expr.trim();
  if (expr === "true") return true;
  if (expr === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(expr)) return Number(expr);
  if (/^'.*'$/.test(expr)) return expr.slice(1, -1);
  let v = scope;
  for (const k of expr.split(".")) v = v == null ? undefined : v[k];
  return v;
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function interpolate(text, scope) {
  return text.replace(/\{\{([^}]*)\}\}/g, (_, e) => {
    const v = lookup(scope, e);
    if (typeof v === "function" || v === undefined || v === null) return "";
    return esc(v);
  });
}

/** Passendes schliessendes Tag für <tag ...> ab Position i finden (verschachtelt). */
function findClose(html, tag, from) {
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, "g");
  re.lastIndex = from;
  let depth = 1;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return { start: m.index, end: m.index + m[0].length };
  }
  throw new Error(`</${tag}> fehlt`);
}

function render(html, scope) {
  let outS = "";
  let i = 0;
  const re = /<sc-(for|if)\b([^>]*)>/g;
  for (;;) {
    re.lastIndex = i;
    const m = re.exec(html);
    if (!m) break;
    outS += interpolate(html.slice(i, m.index), scope);
    const tag = `sc-${m[1]}`;
    const bodyStart = m.index + m[0].length;
    const close = findClose(html, tag, bodyStart);
    const body = html.slice(bodyStart, close.start);
    const attr = (n) => new RegExp(`${n}="([^"]*)"`).exec(m[2])?.[1];
    const expr = (a) => /^\{\{(.*)\}\}$/.exec(a ?? "")?.[1] ?? a;
    if (m[1] === "for") {
      const list = lookup(scope, expr(attr("list"))) ?? [];
      const as = attr("as") ?? "item";
      list.forEach((item, idx) => { outS += render(body, { ...scope, [as]: item, $index: idx }); });
    } else {
      const v = lookup(scope, expr(attr("value")));
      if (v) outS += render(body, scope);
    }
    i = close.end;
  }
  return outS + interpolate(html.slice(i), scope);
}

for (const f of readdirSync(src).filter((x) => x.endsWith(".dc.html"))) {
  const raw = readFileSync(join(src, f), "utf8");
  const tpl = /<x-dc>([\s\S]*)<\/x-dc>/.exec(raw)?.[1] ?? "";
  const script = /<script type="text\/x-dc"[^>]*>([\s\S]*?)<\/script>/.exec(raw)?.[1] ?? "";
  const props = /data-props='([^']*)'/.exec(raw)?.[1];
  const preview = props ? JSON.parse(props).$preview ?? {} : {};
  const Component = new Function("DCLogic", `${script}\nreturn Component;`)(DCLogic);
  const c = new Component();
  const vals = c.renderVals();
  const helmet = /<helmet>([\s\S]*?)<\/helmet>/.exec(tpl)?.[1] ?? "";
  const bodyTpl = tpl.replace(/<helmet>[\s\S]*?<\/helmet>/, "");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${helmet}</head><body>${render(bodyTpl, vals)}</body></html>`;
  const name = basename(f, ".dc.html");
  writeFileSync(join(out, `${name}.html`), html);
  writeFileSync(join(out, `${name}.json`), JSON.stringify({ width: preview.width ?? 1440, height: preview.height ?? 1080 }));
  console.log(`${name} ${preview.width ?? 1440}x${preview.height ?? 1080}`);
}
