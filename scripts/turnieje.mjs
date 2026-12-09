// Pobiera kalendarz turniejów PZST i skrutinerów przypisanych do każdego turnieju.
// Uruchamiany automatycznie przez GitHub Actions (.github/workflows/turnieje.yml).
// Wynik: data/turnieje.json – czyta go aplikacja „Turnieje i skrutinerzy”.
import { writeFile, mkdir, readFile } from "node:fs/promises";

const CAL = "https://baza.polskitaniec.org/cal/";
const UA = { "User-Agent": "Mozilla/5.0 (aplikacja Turnieje i skrutinerzy; GitHub Actions)" };
const sleep = ms => new Promise(r => setTimeout(r, ms));

export function clean(s) {
  return String(s)
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/\s+/g, " ").trim();
}

export function parseScrutineers(html) {
  const i = html.search(/>\s*Skrutinerzy\s*<\/h4>/i);
  if (i < 0) return null; // brak sekcji
  let s = html.slice(i);
  const cut = s.slice(1).search(/<\/main>|<h4[\s>]/i);
  if (cut > 0) s = s.slice(0, cut + 1);
  const out = [];
  for (const m of s.matchAll(/<li>([\s\S]*?)<\/li>/gi)) {
    let li = m[1];
    const lic = [...li.matchAll(/<span[^>]*badge[^>]*>([\s\S]*?)<\/span>/gi)].map(x => clean(x[1])).filter(Boolean).join(", ");
    li = li.replace(/<span[^>]*>[\s\S]*?<\/span>/gi, " ");
    const rm = li.match(/<strong>([\s\S]*?)<\/strong>/i);
    const role = rm ? clean(rm[1]).replace(/^\(|\)$/g, "") : "";
    li = li.replace(/<strong>[\s\S]*?<\/strong>/gi, " ");
    const t = clean(li);
    const mm = t.match(/^(.*?)\s+-\s*(.*?)\s*(?:\[([^\]]*)\])?\s*$/);
    out.push({
      name: (mm ? mm[1] : t).trim(),
      role,
      city: mm ? mm[2].trim() : "",
      org: mm && mm[3] ? mm[3].trim() : "",
      lic
    });
  }
  return out;
}

export function parseCalendar(html) {
  const m = html.match(/window\.APP_PROPS\s*=\s*(\{[\s\S]*?\})\s*;\s*<\/script>/);
  if (!m) throw new Error("Nie znaleziono danych kalendarza (APP_PROPS) – strona mogła się zmienić.");
  const props = JSON.parse(m[1]);
  return (props.itemOptions && props.itemOptions.comps) || [];
}

export function judgesUrl(c) {
  const reg = c.urls && c.urls.registration;
  if (!reg || !/\/reg\/\d+/.test(reg)) return null;
  return reg.replace(/\/+$/, "") + "/judges";
}

export function toItem(c, scr, err) {
  return {
    id: c.id,
    source: c.source || "",
    name: c.competitionName || "",
    dateStart: c.dateStart || "",
    dateEnd: c.dateEnd || c.dateStart || "",
    city: (c.city && c.city.name) || "",
    venues: (c.venues || []).map(v => ({ name: v.name || "", address: v.address || "", zip: v.zipCode || "", city: v.city || "" })),
    url: (c.urls && (c.urls.registration || c.urls.website)) || "",
    judgesUrl: judgesUrl(c) || "",
    scrutineers: scr || [],
    status: err ? "błąd" : scr === null ? "nie opublikowano" : scr.length ? "ok" : "nie przypisano"
  };
}

// Położenie sal (OpenStreetMap Nominatim, max 1 zapytanie na sekundę). Wyniki zapamiętywane w data/geo.json.
async function geocode(cache, v, city) {
  const cl = x => String(x || "").replace(/\s+k\.\s+.*/, "").trim(); // „Rusiec k. Warszawy” → „Rusiec”
  const vc = cl(v.city || city);
  const tries = [...new Set([[v.address, [v.zip, vc].filter(Boolean).join(" ")].filter(Boolean).join(", "), [v.zip, vc].filter(Boolean).join(" "), v.zip ? [v.zip, cl(city)].join(" ") : "", cl(city)].filter(Boolean))];
  for (const q of tries) {
    if (q in cache) { if (cache[q]) return cache[q]; continue; }
    try {
      const r = await fetch("https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=pl&q=" + encodeURIComponent(q), { headers: { ...UA, "Accept-Language": "pl" } });
      const j = r.ok ? await r.json() : [];
      cache[q] = j[0] ? { lat: +(+j[0].lat).toFixed(5), lng: +(+j[0].lon).toFixed(5) } : null;
    } catch (e) { cache[q] = null; }
    await sleep(1100);
    if (cache[q]) return cache[q];
  }
  return null;
}

async function readJson(f, def) { try { return JSON.parse(await readFile(f, "utf8")); } catch (e) { return def; } }
function localToday() { const d = new Date(Date.now() + 3600e3); return d.toISOString().slice(0, 10); }

async function main() {
  const res = await fetch(CAL, { headers: UA });
  if (!res.ok) throw new Error("Kalendarz: HTTP " + res.status);
  const comps = parseCalendar(await res.text());
  const cache = await readJson("data/geo.json", {});
  const old = await readJson("data/turnieje.json", { comps: [] });
  const items = [];
  for (const c of comps) {
    const ju = judgesUrl(c);
    let scr = null, err = null;
    if (ju) {
      try {
        const r = await fetch(ju, { headers: UA });
        if (!r.ok) throw new Error("HTTP " + r.status);
        scr = parseScrutineers(await r.text());
      } catch (e) { err = String(e.message || e); }
      await sleep(700);
    }
    const it = toItem(c, scr, err);
    const prev = (old.comps || []).find(o => o.id === it.id);
    // gdy chwilowo nie udało się pobrać sędziów – zostaw poprzednią obsadę
    if (err && prev && prev.scrutineers && prev.scrutineers.length) { it.scrutineers = prev.scrutineers; it.status = "ok"; }
    for (const v of it.venues) { const g = await geocode(cache, v, it.city); if (g) { v.lat = g.lat; v.lng = g.lng; } }
    if (!it.venues.length) { const g = await geocode(cache, {}, it.city); if (g) it.venues.push({ name: "", address: "", zip: "", city: it.city, lat: g.lat, lng: g.lng }); }
    items.push(it);
    console.log(c.dateStart, it.city, "→", scr ? scr.map(s => s.name).join(", ") || "—" : err || "brak");
  }
  // Turnieje, które zniknęły z kalendarza, bo już się odbyły – zostają jako historia.
  const ids = new Set(items.map(i => i.id)), t = localToday();
  for (const o of old.comps || []) if (!ids.has(o.id) && (o.dateEnd || o.dateStart) < t) items.push(o);
  items.sort((a, b) => a.dateStart.localeCompare(b.dateStart));
  await mkdir("data", { recursive: true });
  await writeFile("data/geo.json", JSON.stringify(cache, null, 1));
  await writeFile("data/turnieje.json", JSON.stringify({ updated: new Date().toISOString(), source: CAL, comps: items }, null, 1));
  console.log("Zapisano", items.length, "turniejów.");
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  main().catch(e => { console.error(e); process.exit(1); });
}
