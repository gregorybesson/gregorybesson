// Builds the profile README images from public AND private activity.
// Run nightly by .github/workflows/metrics.yml with a personal token
// (GITHUB_TOKEN = secrets.METRICS_TOKEN). Node 20+, no dependencies.
//
// Only totals and language names are written: no private repository
// name, description or code ever reaches the SVGs.

import { mkdir, readFile, writeFile } from "node:fs/promises";

const USER = "gregorybesson";
const TOKEN = process.env.GITHUB_TOKEN;
const OUT = new URL("../assets/", import.meta.url);
if (!TOKEN) throw new Error("GITHUB_TOKEN is required");

const C = {
  bg: "#0d1117", panel: "#161b22", hero: "#10161f", line: "#30363d", grid: "#1f2a37",
  text: "#e6edf3", soft: "#c9d1d9", mute: "#8b949e", accent: "#f0b429",
};
const HEAD = "'Space Grotesk', 'Segoe UI', Helvetica, Arial, sans-serif";
const BODY = "Inter, 'Segoe UI', Helvetica, Arial, sans-serif";
const MONO = "'JetBrains Mono', SFMono-Regular, Menlo, Consolas, monospace";

// ---------- GitHub ----------

async function gh(path, init = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: { authorization: `bearer ${TOKEN}`, accept: "application/vnd.github+json", "user-agent": "profile-build", ...init.headers },
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res.json();
}
// The search API allows 30 calls a minute and refuses bursts: one at a time,
// spaced, and waiting out a secondary rate limit when it comes.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function search(path) {
  for (let attempt = 0; ; attempt++) {
    await sleep(2500);
    try { return await gh(path); } catch (e) {
      if (attempt >= 4 || !/ 40[39] /.test(e.message)) throw e;
      console.warn("search rate limited, waiting 60s");
      await sleep(60000);
    }
  }
}
const gql = async (query) => {
  const r = await gh("/graphql", { method: "POST", body: JSON.stringify({ query }) });
  if (r.errors) throw new Error(JSON.stringify(r.errors));
  return r.data;
};

async function commitsByRepo() {
  // The 1,000 most recent commits authored by me, private repositories included.
  const counts = new Map();
  let total = 0;
  for (let page = 1; page <= 10; page++) {
    const r = await search(`/search/commits?q=author:${USER}&sort=author-date&order=desc&per_page=100&page=${page}`);
    total = r.total_count;
    for (const it of r.items) counts.set(it.repository.full_name, (counts.get(it.repository.full_name) ?? 0) + 1);
    if (r.items.length < 100) break;
  }
  return { counts, total };
}

async function yearByRepo() {
  // My commits of the last 12 months, counted repository by repository in the
  // places I work (GitHub hides private repositories from the contributions
  // API, even to my own token). Default branches only.
  const since = new Date(Date.now() - 365 * 864e5).toISOString();
  const owners = [["user", USER], ["organization", "Foodpilot"], ["organization", "abecms"]];
  const repos = [];
  for (const [kind, login] of owners) {
    const aff = kind === "user" ? ", ownerAffiliations: OWNER" : "";
    const d = await gql(`{ ${kind}(login: ${JSON.stringify(login)}) { repositories(first: 100${aff}, orderBy: {field: PUSHED_AT, direction: DESC}) { nodes { nameWithOwner pushedAt isFork isArchived } } } }`);
    for (const r of d[kind].repositories.nodes) if (!r.isFork && r.pushedAt >= since) repos.push(r.nameWithOwner);
  }
  const counts = new Map();
  for (const full of repos) {
    const res = await fetch(`https://api.github.com/repos/${full}/commits?author=${USER}&since=${since}&per_page=1`, {
      headers: { authorization: `bearer ${TOKEN}`, accept: "application/vnd.github+json", "user-agent": "profile-build" },
    });
    if (!res.ok) continue; // empty repository (409) or no access
    const body = await res.json();
    if (!body.length) continue;
    const last = res.headers.get("link")?.match(/[?&]page=(\d+)>; rel="last"/);
    counts.set(full, last ? Number(last[1]) : body.length);
  }
  const seen = [...counts.values()].reduce((a, b) => a + b, 0);
  console.log(`year by repo: ${seen} commits in ${counts.size} of ${repos.length} recently pushed repositories`);
  return { counts, complete: seen >= 100 };
}

async function languages(counts) {
  // Each repository's language mix, weighted by how many of my commits it holds.
  const names = [...counts.keys()];
  const weight = new Map();
  for (let i = 0; i < names.length; i += 40) {
    const chunk = names.slice(i, i + 40);
    const q = chunk.map((full, j) => {
      const [owner, name] = full.split("/");
      return `r${j}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { languages(first: 10, orderBy: {field: SIZE, direction: DESC}) { totalSize edges { size node { name color } } } }`;
    }).join("\n");
    const d = await gql(`{ ${q} }`);
    chunk.forEach((full, j) => {
      const l = d[`r${j}`]?.languages;
      if (!l?.totalSize) return;
      for (const e of l.edges) {
        const w = (e.size / l.totalSize) * counts.get(full);
        const cur = weight.get(e.node.name) ?? { w: 0, color: e.node.color ?? C.mute };
        cur.w += w;
        weight.set(e.node.name, cur);
      }
    });
  }
  const sum = [...weight.values()].reduce((a, b) => a + b.w, 0);
  return [...weight.entries()]
    .map(([name, v]) => ({ name, color: v.color, pct: (v.w / sum) * 100 }))
    .sort((a, b) => b.pct - a.pct);
}

async function calendar() {
  const d = await gql(`{ viewer { contributionsCollection { contributionCalendar { totalContributions weeks { contributionDays { contributionCount date } } } } } }`);
  const cal = d.viewer.contributionsCollection.contributionCalendar;
  const days = cal.weeks.flatMap((w) => w.contributionDays);
  let best = 0, run = 0, max = 0;
  for (const day of days) {
    run = day.contributionCount ? run + 1 : 0;
    best = Math.max(best, run);
    max = Math.max(max, day.contributionCount);
  }
  // Current streak: today may still be empty, so start from yesterday then.
  let current = 0;
  let i = days.length - 1;
  if (!days[i].contributionCount) i--;
  for (; i >= 0 && days[i].contributionCount; i--) current++;
  const active = days.filter((x) => x.contributionCount).length;
  return { total: cal.totalContributions, weeks: cal.weeks, best, current, max, perActiveDay: cal.totalContributions / Math.max(active, 1) };
}

async function grade() {
  // The rank github-readme-stats computed earlier in the same job.
  try {
    const svg = await readFile(new URL("../stats-card.svg", import.meta.url), "utf8");
    return svg.match(/Rank:\s*([SABC][+-]?)/)?.[1] ?? null;
  } catch { return null; }
}

// ---------- fonts (subset, embedded: an <img> SVG cannot load web fonts) ----------

async function fontFaces(families, text) {
  const chars = encodeURIComponent([...new Set(text)].join(""));
  const url = `https://fonts.googleapis.com/css2?${families.map((f) => `family=${f}`).join("&")}&text=${chars}&display=swap`;
  try {
    const css = await (await fetch(url, { headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36" } })).text();
    const urls = [...new Set(css.match(/https:\/\/[^)]+/g) ?? [])];
    let out = css;
    for (const u of urls) {
      const b = Buffer.from(await (await fetch(u)).arrayBuffer()).toString("base64");
      out = out.replaceAll(u, `data:font/woff2;base64,${b}`);
    }
    return out;
  } catch (e) {
    console.warn("fonts skipped:", e.message);
    return "";
  }
}

// ---------- SVG helpers ----------

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const fmt = (n) => n >= 10000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : n.toLocaleString("en-US");
const allText = (svg) => svg.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, "").replace(/&[a-z]+;/g, "");

function wrap(text, max) {
  const lines = [];
  let line = "";
  for (const word of text.split(" ")) {
    if ((line + " " + word).trim().length > max) { lines.push(line); line = word; } else line = (line + " " + word).trim();
  }
  if (line) lines.push(line);
  return lines;
}

async function svg(name, w, h, body, title, extraCss = "") {
  const families = ["Space+Grotesk:wght@500;700", "Inter:wght@400;600", "JetBrains+Mono:wght@500"];
  const fonts = await fontFaces(families, allText(body) + title);
  const doc = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(title)}">
<title>${esc(title)}</title>
<style>${fonts}
${extraCss}
@media (prefers-reduced-motion: reduce){*{animation:none!important}}</style>
${body}
</svg>
`;
  await writeFile(new URL(name, OUT), doc);
  console.log(`${name}: ${(doc.length / 1024).toFixed(0)} KB`);
}

const W = 880;

// ---------- cards ----------

// The askinu.com inus (their real renders, from art/), bobbing in turn, with a
// bubble that walks through the job: analysis, pull request, shipped.
const INUS_CSS = `.bob{transform-box:fill-box;transform-origin:50% 100%;animation:bob 3.6s ease-in-out infinite}
@keyframes bob{0%,100%{transform:none}20%{transform:translateY(-9px) scale(.98,1.02)}38%{transform:translateY(0) scale(1.03,.97)}50%{transform:none}}
.shadow{transform-box:fill-box;transform-origin:center;animation:shadow 3.6s ease-in-out infinite}@keyframes shadow{20%{transform:scale(.8);opacity:.25}}
.say{opacity:0;animation:say 12s infinite}@keyframes say{0%,2%{opacity:0;transform:translateY(4px)}5%,30%{opacity:1;transform:none}33%,100%{opacity:0}}`;

const SAYS = ["Ticket analysed. Plan ready.", "Pull request open. Your turn to review.", "Approved. Shipped to develop."];

// back to front: mint (back left), lavender (back right), yellow (front)
const PLACES = [
  { key: "mint", x: 562, y: 140, w: 125, h: 157, d: 0 },
  { key: "lavender", x: 726, y: 116, w: 135, h: 171, d: -1.2 },
  { key: "yellow", x: 612, y: 222, w: 200, h: 114, d: -2.4 },
];

function inus(images, { glow, bubble, bubbleText, font }) {
  const one = ({ key, x, y, w, h, d }) => `<ellipse class="shadow" style="animation-delay:${d}s" cx="${x + w / 2}" cy="${y + h - 2}" rx="${w * 0.4}" ry="6" fill="#000" opacity=".5" filter="url(#soft)"/>
<image class="bob" style="animation-delay:${d}s" href="data:image/webp;base64,${images[key]}" x="${x}" y="${y}" width="${w}" height="${h}"/>`;
  return `<defs><filter id="soft" x="-20%" y="-200%" width="140%" height="500%"><feGaussianBlur stdDeviation="4"/></filter>
<radialGradient id="lime"><stop offset="0" stop-color="${glow}" stop-opacity=".2"/><stop offset="1" stop-color="${glow}" stop-opacity="0"/></radialGradient></defs>
<ellipse cx="712" cy="240" rx="210" ry="130" fill="url(#lime)"/>
${PLACES.map(one).join("\n")}
<rect x="582" y="34" width="262" height="34" rx="17" fill="${bubble}"/>
<path d="M696 67l8 9 6-9Z" fill="${bubble}"/>
${SAYS.map((t, i) => `<text class="say" style="animation-delay:${i * 4 - 1}s" x="713" y="56" text-anchor="middle" font-family="${font}" font-weight="600" font-size="12.5" fill="${bubbleText}">${t}</text>`).join("")}`;
}

async function inuImages() {
  const read = async (name) => (await readFile(new URL(`../art/inu-${name}.webp`, import.meta.url))).toString("base64");
  return { mint: await read("mint"), lavender: await read("lavender"), yellow: await read("yellow") };
}

async function hero() {
  const grid = [];
  for (let y = 60; y < 360; y += 60) grid.push(`M0 ${y}H${W}`);
  for (let x = 110; x < W; x += 110) grid.push(`M${x} 0V360`);
  const body = `
<rect x="0.5" y="0.5" width="${W - 1}" height="359" rx="16" fill="${C.hero}" stroke="${C.line}"/>
<path d="${grid.join("")}" stroke="${C.grid}" stroke-width="1" opacity=".7"/>
<text x="48" y="78" font-family="${MONO}" font-size="14" fill="${C.mute}">~/${USER} <tspan fill="${C.accent}">$</tspan> whoami<tspan class="caret" fill="${C.accent}">▌</tspan></text>
<text x="44" y="168" font-family="${HEAD}" font-weight="700" font-size="76" letter-spacing="-2" fill="${C.text}">Greg Besson</text>
<text font-family="${HEAD}" font-weight="500" font-size="28" fill="${C.soft}">
  <tspan x="48" y="222">CTO. I build platforms where</tspan>
  <tspan x="48" y="258"><tspan fill="${C.accent}">AI agents ship real work.</tspan></tspan>
</text>
${chips([["Paris", 48], ["14 years on GitHub", 0], ["FoodPilot · INU · VisualQ", 0]], 300)}
${inus(await inuImages(), { glow: "#e2f27a", bubble: "#f4f8e4", bubbleText: "#111", font: BODY })}`;
  await svg("hero.svg", W, 360, body, "Greg Besson, CTO. I build platforms where AI agents ship real work.",
    `.caret{animation:blink 1.1s steps(1) infinite}@keyframes blink{50%{opacity:0}}
${INUS_CSS}`);
}

function chips(items, y) {
  let x = 48;
  return items.map(([label]) => {
    const w = Math.round(label.length * 7.6 + 26);
    const out = `<rect x="${x}" y="${y}" width="${w}" height="30" rx="15" fill="none" stroke="${C.line}"/><text x="${x + w / 2}" y="${y + 20}" text-anchor="middle" font-family="${BODY}" font-size="14" fill="${C.soft}">${esc(label)}</text>`;
    x += w + 10;
    return out;
  }).join("");
}

async function numbers({ rank, total, contributions, prs }) {
  const cells = [
    [rank ?? "—", "github-readme-stats grade,", "private work included", true],
    [fmt(contributions), "contributions", "in the last 12 months"],
    [fmt(total), "commits", "public and private"],
    [fmt(prs), "pull requests", "opened"],
  ];
  const cw = (W - 3 * 12) / 4;
  const body = cells.map(([big, l1, l2, hot], i) => {
    const x = i * (cw + 12);
    return `<rect x="${x + 0.5}" y="0.5" width="${cw - 1}" height="119" rx="12" fill="${C.panel}" stroke="${C.line}"/>
<text x="${x + 20}" y="58" font-family="${HEAD}" font-weight="700" font-size="40" fill="${hot ? C.accent : C.text}">${esc(big)}</text>
<text font-family="${BODY}" font-size="13" fill="${C.mute}"><tspan x="${x + 20}" y="84">${esc(l1)}</tspan><tspan x="${x + 20}" y="102">${esc(l2)}</tspan></text>`;
  }).join("\n");
  await svg("numbers.svg", W, 120, body, `Grade ${rank}, ${contributions} contributions in 12 months, ${total} commits, ${prs} pull requests`);
}

async function now({ abecmsStars, abecmsForks, foodpilotCommits }) {
  const rows = [
    { title: "Building now", h: 235, wrapAt: 34, cards: [
      { tag: "CO-FOUNDER", title: "INU", hot: true, text: "Orchestrates coding agents (Claude Code, Cursor, opencode) on an agency's Jira tickets, from diagnosis to delivery.", foot: "Electron · TypeScript · askinu.com" },
      { tag: "CTO", title: "FoodPilot", hot: true, text: `${fmt(foodpilotCommits)} commits to Positive Solutions' private repositories.`, foot: "Private · Python · TypeScript" },
      { tag: "CREATOR", title: "VisualQ", hot: true, text: "Quality gates for the web in CI: visual regression, performance, SEO, accessibility, security.", foot: "visualq.ai · GitHub Action · MCP" },
    ] },
    { title: "Built before", h: 175, wrapAt: 58, cards: [
      { tag: "CREATOR · OPEN SOURCE", title: "AbeCMS", text: "The lightning fast CMS. Open source, written in JavaScript for Node.js.", foot: `★ ${abecmsStars} · ${abecmsForks} forks · MIT` },
      { tag: "CREATOR · OPEN SOURCE", title: "Playground", text: "A game platform for brand campaigns: contests, missions, rewards and wallets, in 20+ PHP modules.", foot: "PHP · Zend Framework · 2013–2023" },
    ] },
  ];
  let y = 0;
  const body = rows.map((row) => {
    const n = row.cards.length, cw = (W - (n - 1) * 12) / n, top = y;
    y += 44 + row.h + 36;
    return `<text x="0" y="${top + 24}" font-family="${HEAD}" font-weight="700" font-size="22" fill="${C.text}">${row.title}</text>
` + row.cards.map((c, i) => {
      const x = i * (cw + 12), t = top + 44;
      const lines = wrap(c.text, row.wrapAt);
      return `<rect x="${x + 0.5}" y="${t + 0.5}" width="${cw - 1}" height="${row.h}" rx="12" fill="${C.panel}" stroke="${c.hot ? C.accent : C.line}"/>
<text x="${x + 22}" y="${t + 34}" font-family="${MONO}" font-weight="500" font-size="12" fill="${c.hot ? C.accent : C.mute}">${esc(c.tag)}</text>
<text x="${x + 22}" y="${t + 72}" font-family="${HEAD}" font-weight="700" font-size="26" fill="${C.text}">${esc(c.title)}</text>
<text font-family="${BODY}" font-size="14" fill="${C.soft}">${lines.map((l, j) => `<tspan x="${x + 22}" y="${t + 102 + j * 21}">${esc(l)}</tspan>`).join("")}</text>
<text x="${x + 22}" y="${t + row.h - 23}" font-family="${BODY}" font-size="13" fill="${C.mute}">${esc(c.foot)}</text>`;
    }).join("\n");
  }).join("\n");
  await svg("now.svg", W, y - 36, body, "Building now: INU, FoodPilot, VisualQ. Built before: AbeCMS, Playground");
}

async function expertise({ abecmsStars, repos }) {
  const tiles = [
    { tag: "AI AGENTS", techs: ["Claude Code", "Cursor", "MCP", "LLM orchestration"], proof: "Built INU and the VisualQ MCP server: agents that ship real tickets." },
    { tag: "E-COMMERCE", techs: ["Shopify", "Magento 2", "Liquid"], proof: "15+ Shopify apps, sales channels and themes since 2017." },
    { tag: "CMS", techs: ["Drupal", "AbeCMS", "headless"], proof: `Creator of AbeCMS (★ ${abecmsStars}). Drupal builds and modules since 2019.` },
    { tag: "BACKEND & APIS", techs: ["Symfony", "API Platform", "Node.js", "FastAPI"], proof: "PHP since 2013, Python and TypeScript in production today." },
    { tag: "WEB, MOBILE, DESKTOP", techs: ["React", "Next.js", "Vue", "React Native", "Electron"], proof: "iOS and Android apps in React Native, a desktop app in Electron." },
    { tag: "SEARCH & CLOUD", techs: ["Elasticsearch", "Algolia", "AWS"], proof: "Search engines and AWS infrastructure, from prototype to production." },
  ];
  const cols = 3, gap = 12, cw = (W - (cols - 1) * gap) / cols, th = 186;
  const body = `<text x="0" y="24" font-family="${HEAD}" font-weight="700" font-size="22" fill="${C.text}">What teams hire me for</text>
<text x="${W}" y="24" text-anchor="end" font-family="${MONO}" font-size="12" fill="${C.mute}">14 years · ${repos} repositories</text>
` + tiles.map((t, i) => {
    const x = (i % cols) * (cw + gap), y = 44 + Math.floor(i / cols) * (th + gap);
    const proof = wrap(t.proof, 38);
    let px = x + 22, py = y + 52;
    const pills = t.techs.map((name) => {
      const w = Math.round(name.length * 7 + 22);
      if (px + w > x + cw - 18) { px = x + 22; py += 34; }
      const out = `<rect x="${px}" y="${py}" width="${w}" height="26" rx="13" fill="${C.bg}" stroke="${C.line}"/><text x="${px + w / 2}" y="${py + 17.5}" text-anchor="middle" font-family="${BODY}" font-weight="600" font-size="13" fill="${C.text}">${esc(name)}</text>`;
      px += w + 8;
      return out;
    }).join("");
    return `<rect x="${x + 0.5}" y="${y + 0.5}" width="${cw - 1}" height="${th}" rx="12" fill="${C.panel}" stroke="${C.line}"/>
<text x="${x + 22}" y="${y + 34}" font-family="${MONO}" font-weight="500" font-size="12" fill="${C.accent}">${esc(t.tag)}</text>
${pills}
<text font-family="${BODY}" font-size="13" fill="${C.mute}">${proof.map((l, j) => `<tspan x="${x + 22}" y="${y + th - 40 + j * 19}">${esc(l)}</tspan>`).join("")}</text>`;
  }).join("\n");
  await svg("expertise.svg", W, 44 + 2 * th + gap, body, "Expertise: AI agents, Shopify, Magento, Drupal, Symfony, Node.js, FastAPI, React, Next.js, React Native, Electron, Elasticsearch, Algolia, AWS");
}

async function stack(langs, scope) {
  const top = langs.filter((l) => l.pct >= 1).slice(0, 7);
  const rest = 100 - top.reduce((a, b) => a + b.pct, 0);
  if (rest > 0.5) top.push({ name: "Other", color: "#484f58", pct: rest });
  const inner = W - 48;
  let x = 24;
  const bar = top.map((l) => {
    const w = Math.max((l.pct / 100) * inner - 2, 2);
    const out = `<rect x="${x}" y="72" width="${w}" height="14" fill="${l.color}"/>`;
    x += w + 2;
    return out;
  }).join("");
  let lx = 24;
  const legend = top.map((l) => {
    const label = `${l.name} ${l.pct.toFixed(0)}%`;
    const out = `<circle cx="${lx + 5}" cy="117" r="5" fill="${l.color}"/><text x="${lx + 16}" y="122" font-family="${BODY}" font-size="14" fill="${C.soft}">${esc(label)}</text>`;
    lx += label.length * 7.4 + 36;
    return out;
  }).join("");
  const body = `<rect x="0.5" y="0.5" width="${W - 1}" height="183" rx="12" fill="${C.panel}" stroke="${C.line}"/>
<text x="24" y="44" font-family="${HEAD}" font-weight="700" font-size="22" fill="${C.text}">What I actually write</text>
<text x="${W - 24}" y="44" text-anchor="end" font-family="${BODY}" font-size="13" fill="${C.mute}">${esc(scope)}</text>
<clipPath id="bar"><rect x="24" y="72" width="${inner}" height="14" rx="7"/></clipPath>
<g clip-path="url(#bar)">${bar}</g>
${legend}
<text x="24" y="160" font-family="${MONO}" font-weight="500" font-size="13" fill="${C.mute}">React · Node · Electron · Next.js · AWS · GCP · MongoDB · MySQL · GraphQL · Tailwind</text>`;
  await svg("stack.svg", W, 184, body, `Languages: ${top.map((l) => `${l.name} ${l.pct.toFixed(0)}%`).join(", ")}`);
}

async function year(cal) {
  const shades = ["#1b2129", "#3d2e0a", "#6b4f0f", "#b07d12", C.accent];
  const q = [...cal.weeks.flatMap((w) => w.contributionDays.map((d) => d.contributionCount)).filter(Boolean)].sort((a, b) => a - b);
  const at = (p) => q[Math.floor(p * (q.length - 1))] ?? 1;
  const cuts = [at(0.25), at(0.5), at(0.75)];
  const level = (n) => (!n ? 0 : n <= cuts[0] ? 1 : n <= cuts[1] ? 2 : n <= cuts[2] ? 3 : 4);
  const step = (W - 48) / cal.weeks.length;
  const size = Math.min(step - 3, 12);
  const cells = cal.weeks.map((w, i) => w.contributionDays.map((d) => {
    const day = new Date(d.date).getUTCDay();
    return `<rect x="${(24 + i * step).toFixed(1)}" y="${150 + day * (size + 3)}" width="${size.toFixed(1)}" height="${size.toFixed(1)}" rx="2" fill="${shades[level(d.contributionCount)]}"/>`;
  }).join("")).join("");
  const facts = [[`${cal.best} days`, "best streak"], [`${cal.max}`, "contributions in a single day"], [`~${cal.perActiveDay.toFixed(1)}`, "contributions per active day"]];
  const fw = (W - 48) / 3;
  const body = `<rect x="0.5" y="0.5" width="${W - 1}" height="${150 + 7 * (size + 3) + 21}" rx="12" fill="${C.panel}" stroke="${C.line}"/>
<text x="24" y="44" font-family="${HEAD}" font-weight="700" font-size="22" fill="${C.text}">A year of code</text>
<text x="${W - 24}" y="44" text-anchor="end" font-family="${BODY}" font-size="13" fill="${C.mute}">${cal.total.toLocaleString("en-US")} contributions · current streak ${cal.current} days</text>
${facts.map(([big, small], i) => `<text x="${24 + i * fw}" y="98" font-family="${HEAD}" font-weight="700" font-size="30" fill="${C.text}">${esc(big)}</text><text x="${24 + i * fw}" y="122" font-family="${BODY}" font-size="13" fill="${C.mute}">${esc(small)}</text>`).join("")}
${cells}`;
  const h = 150 + 7 * (size + 3) + 22;
  await svg("year.svg", W, Math.ceil(h), body, `A year of code: ${cal.total} contributions, best streak ${cal.best} days`);
}

async function buttons() {
  const list = [["cta-inu.svg", "askinu.com", true], ["cta-mail.svg", "Email", false], ["cta-x.svg", "@gregorybesson", false]];
  for (const [file, label, primary] of list) {
    const w = Math.round(label.length * 8.2 + 36);
    const body = `<rect x="0.5" y="0.5" width="${w - 1}" height="43" rx="10" fill="${primary ? C.accent : C.bg}" stroke="${primary ? C.accent : C.line}"/>
<text x="${w / 2}" y="27" text-anchor="middle" font-family="${BODY}" font-weight="600" font-size="14" fill="${primary ? C.bg : C.text}">${esc(label)}</text>`;
    await svg(file, w, 44, body, label);
  }
}

// ---------- main ----------

await mkdir(OUT, { recursive: true });
const { counts, total } = await commitsByRepo();
const prs = (await search(`/search/issues?q=type:pr+author:${USER}&per_page=1`)).total_count;
const fp = (await search(`/search/commits?q=author:${USER}+org:Foodpilot&per_page=1`)).total_count;
const [cal, abecms, rank, me] = await Promise.all([calendar(), gh("/repos/abecms/abecms"), grade(), gql("{viewer{repositories(ownerAffiliations:OWNER){totalCount}}}")]);
const year12 = await yearByRepo();
const langs = await languages(year12.complete ? year12.counts : counts);
const langScope = year12.complete ? "measured on my commits of the last 12 months, public and private" : "measured on my commits, public and private";
console.log("rank", rank, "commits", total, "prs", prs, "contributions", cal.total);
console.log("languages", langs.slice(0, 8).map((l) => `${l.name} ${l.pct.toFixed(1)}`).join(", "));

await hero();
await numbers({ rank, total, contributions: cal.total, prs });
await now({ abecmsStars: abecms.stargazers_count, abecmsForks: abecms.forks_count, foodpilotCommits: fp });
await expertise({ abecmsStars: abecms.stargazers_count, repos: me.viewer.repositories.totalCount });
await stack(langs, langScope);
await year(cal);
await buttons();
