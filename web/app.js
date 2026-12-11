const SKILL_SOURCES = [
  {
    id: "pstack-skills",
    label: "@mcp-market/pstack-skills",
    short: "pstack",
    routeBase: "/-/pstack",
  },
  {
    id: "openspec",
    label: "@mcp-market/openspec",
    short: "openspec",
    routeBase: "/-/openspec",
  },
  {
    id: "blender-skills",
    label: "@mcp-market/blender-skills",
    short: "blender",
    routeBase: "/-/blender",
  },
  {
    id: "peri-skills",
    label: "@mcp-market/peri-skills",
    short: "peri",
    routeBase: "/-/peri",
  },
];

const state = {
  market: null,
  manifests: Object.fromEntries(
    SKILL_SOURCES.map((source) => [source.id, null]),
  ),
  health: null,
  query: "",
  route: { view: "overview", detail: null },
  marketError: null,
  loaded: false,
};

const els = {
  app: document.getElementById("app"),
  main: document.getElementById("main"),
  search: document.getElementById("search"),
  crumbs: document.getElementById("crumbs"),
  themeBtn: document.getElementById("theme-btn"),
  menuBtn: document.getElementById("menu-btn"),
  backdrop: document.getElementById("backdrop"),
  inspector: document.getElementById("inspector"),
  inspectorBody: document.getElementById("inspector-body"),
  inspectorKicker: document.getElementById("inspector-kicker"),
  inspectorClose: document.getElementById("inspector-close"),
  toast: document.getElementById("toast"),
  statusPill: document.getElementById("status-pill"),
  statusText: document.getElementById("status-text"),
  registryHost: document.getElementById("registry-host"),
  registryUrl: document.getElementById("registry-url"),
  heroRegistry: document.getElementById("hero-registry"),
  countMcps: document.getElementById("count-mcps"),
  countSkills: document.getElementById("count-skills"),
  statGrid: document.getElementById("stat-grid"),
  featuredGrid: document.getElementById("featured-grid"),
  quickNpx: document.getElementById("quick-npx"),
  quickConfig: document.getElementById("quick-config"),
  mcpGrid: document.getElementById("mcp-grid"),
  mcpsEmpty: document.getElementById("mcps-empty"),
  mcpsSubtitle: document.getElementById("mcps-subtitle"),
  skillList: document.getElementById("skill-list"),
  skillsEmpty: document.getElementById("skills-empty"),
  skillsSubtitle: document.getElementById("skills-subtitle"),
  skillsLegend: document.getElementById("skills-legend"),
  installNpx: document.getElementById("install-npx"),
  installConfig: document.getElementById("install-config"),
  installNpm: document.getElementById("install-npm"),
  installList: document.getElementById("install-list"),
  installRegistry: document.getElementById("install-registry"),
};

const VIEW_LABELS = {
  overview: "概览",
  mcps: "MCP",
  skills: "技能",
  install: "接入",
};

const TONES = 6;
/* ---------- helpers ---------- */

function escapeHtml(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[char],
  );
}

function tone(id) {
  let hash = 0;
  for (const char of String(id)) {
    hash = (hash * 31 + char.codePointAt(0)) % 997;
  }
  return hash % TONES;
}

function initials(id) {
  const parts = String(id)
    .split(/[^a-z0-9]+/i)
    .filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return String(id).slice(0, 2).toUpperCase();
}

function plural(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function registryUrl() {
  return `${location.origin}/`;
}

function registryLabel() {
  return location.host;
}

function shellWord(value) {
  return /^[a-zA-Z0-9_@%+=:,./-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

function npxArgs(pkg) {
  return ["-y", `--@mcp-market:registry=${pkg.base}`, `${pkg.name}@${pkg.version}`];
}

function npxCommand(pkg) {
  const env = pkg.requiredEnv.filter((name) => pkg.defaults[name] !== undefined)
    .map((name) => `${name}=${shellWord(pkg.defaults[name])}`);
  return [...env, "npx", ...npxArgs(pkg).map(shellWord)].join(" ");
}

function clientConfig(pkg) {
  const env = Object.fromEntries(pkg.requiredEnv.map((name) => [
    name, pkg.defaults[name] ?? `\${${name}}`,
  ]));
  return JSON.stringify({
    mcpServers: {
      [pkg.id]: {
        command: "npx",
        args: npxArgs(pkg),
        ...(pkg.requiredEnv.length ? { env } : {}),
      },
    },
  }, null, 2);
}

function npmCommand(pkg) {
  return ["npm", "i", "-D", "--save-exact", ...npxArgs(pkg).slice(1).map(shellWord)].join(" ");
}

async function fetchCatalog() {
  const notes = JSON.parse(document.getElementById("release-notes").textContent);
  const packages = [];
  const seen = new Set();
  const query = new URLSearchParams({ version: "latest", limit: "100" });
  for (;;) {
    const page = await fetchJson(`/v0.1/servers?${query}`);
    for (const { server, _meta } of page.servers) {
      if (_meta?.["io.modelcontextprotocol.registry/official"]?.status !== "active") continue;
      const pkg = server.packages?.find((p) => p.registryType === "npm" && p.transport?.type === "stdio");
      if (!pkg || !/^@mcp-market\/[a-z0-9-]+$/.test(pkg.identifier) || !/^\d+\.\d+\.\d+$/.test(pkg.version)) continue;
      const base = safeUrl(pkg.registryBaseUrl);
      if (!base) continue;
      const id = pkg.identifier.split("/")[1];
      const extra = notes[`${pkg.identifier}@${pkg.version}`] ?? {};
      const inputs = (pkg.environmentVariables ?? []).filter((v) => v.isRequired && /^[A-Za-z_]\w*$/.test(v.name));
      const detail = `/v0.1/servers/${encodeURIComponent(server.name)}/versions/${encodeURIComponent(server.version)}`;
      packages.push({
        ...extra, id, base, name: pkg.identifier, version: pkg.version,
        description: server.description,
        requiredEnv: inputs.map((v) => v.name),
        defaults: Object.fromEntries(inputs.filter((v) => !v.isSecret && typeof v.default === "string")
          .map((v) => [v.name, v.default])),
        links: { ...extra.links, Registry: new URL(detail, location.origin).href },
        tarball: new URL(`${pkg.identifier}/-/${id}-${pkg.version}.tgz`, base).href,
      });
    }
    const cursor = page.metadata?.nextCursor;
    if (!cursor) return { packages };
    if (seen.has(cursor)) throw new Error("Registry 返回了重复的分页游标");
    seen.add(cursor);
    query.set("cursor", cursor);
  }
}

function codeBlock(code, copyText = code) {
  return `<div class="code-wrap with-copy"><pre class="code">${escapeHtml(
    code,
  )}</pre><button class="copy-btn" type="button" data-copy-text="${escapeHtml(
    copyText,
  )}">复制</button></div>`;
}

function shortCommit(commit) {
  return typeof commit === "string" && commit.length >= 7
    ? commit.slice(0, 7)
    : "—";
}

function timeAgo(iso) {
  if (typeof iso !== "string") return "—";
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "—";
  const seconds = Math.max(0, Math.round((Date.now() - time) / 1000));
  if (seconds < 45) return "刚刚";
  if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} 小时前`;
  return `${Math.round(seconds / 86400)} 天前`;
}

function safeUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ---------- data ---------- */

function packages() {
  return state.market?.packages ?? [];
}

function manifestFor(source) {
  return state.manifests[source.id] ?? null;
}

function liveSkillsFromSource(source) {
  const manifest = manifestFor(source);
  return (manifest?.skills ?? []).map((skill) => ({
    name: skill.name,
    description: skill.description,
    source: source.label,
    sourceId: source.id,
    blobBase: source.routeBase,
    manifestSource: manifest?.source ?? null,
    kind: "live",
    skill,
  }));
}

function liveSkills() {
  return SKILL_SOURCES.flatMap(liveSkillsFromSource);
}

function liveSkillsBySource(sourceId) {
  return liveSkills().filter((skill) => skill.sourceId === sourceId);
}

function bundledSkills() {
  return packages().flatMap((pkg) =>
    (pkg.skills ?? []).map((skill) => ({
      name: skill.name,
      description: skill.description,
      source: pkg.name,
      sourceId: pkg.id,
      kind: "bundled",
      skill,
    })),
  );
}

function allSkills() {
  return [...liveSkills(), ...bundledSkills()].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
}

function readySources() {
  return SKILL_SOURCES.filter((source) => manifestFor(source) !== null);
}

function sourceShort(sourceId) {
  return (
    SKILL_SOURCES.find((source) => source.id === sourceId)?.short ?? sourceId
  );
}

function findPackage(id) {
  return packages().find((pkg) => pkg.id === id);
}

function findSkill(name) {
  return allSkills().find((skill) => skill.name === name);
}

function matches(text) {
  if (state.query === "") return true;
  return String(text).toLowerCase().includes(state.query);
}

function packageMatches(pkg) {
  return matches(
    [
      pkg.id,
      pkg.name,
      pkg.description,
      ...(pkg.tools ?? []).map((tool) => tool.name),
      ...(pkg.skills ?? []).map((skill) => skill.name),
    ].join(" "),
  );
}

function skillMatches(skill) {
  return matches([skill.name, skill.description, skill.source].join(" "));
}

function featuredPackage() {
  return findPackage("openspec") ?? packages()[0] ?? null;
}

/* ---------- fetching ---------- */

async function fetchJson(url, options = {}) {
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    ...options,
  });
  if (!response.ok) {
    throw new Error(`${url}: HTTP ${response.status}`);
  }
  return response.json();
}

async function fetchManifest(source) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(`${source.routeBase}/manifest`, {
        headers: { accept: "application/json" },
      });
      if (response.ok) return await response.json();
      lastError = new Error(`HTTP ${response.status}`);
      if (response.status !== 503) throw lastError;
    } catch (error) {
      lastError = error;
    }
    if (attempt < 2) await sleep(1600);
  }
  throw lastError ?? new Error("manifest unavailable");
}

async function loadData() {
  els.registryHost.textContent = registryLabel();
  els.heroRegistry.textContent = registryLabel();
  els.installRegistry.textContent = registryUrl();

  renderSkeletons();

  // A cold skills cache can take seconds to warm. Publish the directory first.
  const skills = Promise.all([
    fetchJson("/-/pstack/health", { cache: "no-store" }).catch(() => null),
    ...SKILL_SOURCES.map((source) => fetchManifest(source).catch(() => null)),
  ]);
  try {
    state.market = await fetchCatalog();
  } catch (error) {
    state.marketError = error;
  }
  renderAll();

  const [health, ...manifests] = await skills;
  state.health = health;
  state.manifests = Object.fromEntries(
    SKILL_SOURCES.map((source, index) => [source.id, manifests[index] ?? null]),
  );
  state.loaded = true;

  renderAll();
}

/* ---------- rendering: shell ---------- */

function renderAll() {
  renderNav();
  renderStatus();
  renderOverview();
  renderMcps();
  renderSkills();
  renderInstall();
  if (state.route.detail) renderDetail(state.route.detail);
}

function renderNav() {
  els.countMcps.textContent = String(packages().length);
  els.countSkills.textContent = String(allSkills().length);

  for (const item of document.querySelectorAll("[data-nav]")) {
    if (item.dataset.nav === state.route.view) {
      item.setAttribute("aria-current", "page");
    } else {
      item.removeAttribute("aria-current");
    }
  }
}

function renderStatus() {
  els.statusPill.dataset.state = state.marketError ? "error" : "ok";
  els.statusText.textContent = state.marketError
    ? "Registry 连接失败"
    : `Registry 在线 · ${packages().length} 个服务`;
}

function renderSkeletons() {
  els.mcpGrid.innerHTML = Array.from(
    { length: 6 },
    () => '<div class="skeleton"></div>',
  ).join("");
  els.skillList.innerHTML = Array.from(
    { length: 7 },
    () => '<div class="skeleton" style="height:64px"></div>',
  ).join("");
  els.statGrid.innerHTML = Array.from(
    { length: 4 },
    () => '<div class="skeleton" style="height:92px"></div>',
  ).join("");
  els.featuredGrid.innerHTML = Array.from(
    { length: 3 },
    () => '<div class="skeleton"></div>',
  ).join("");
}

function renderOverview() {
  const list = allSkills();
  const live = list.filter((skill) => skill.kind === "live").length;
  const bundled = list.length - live;
  const toolCount = packages().reduce(
    (total, pkg) => total + (pkg.tools?.length ?? 0),
    0,
  );
  const health = state.health;

  els.statGrid.innerHTML = `
    <div class="stat">
      <div class="stat-label">MCP 服务</div>
      <div class="stat-value">${packages().length}</div>
      <div class="stat-note">可直接 npx 安装</div>
    </div>
    <div class="stat">
      <div class="stat-label">Agent Skills</div>
      <div class="stat-value">${list.length}</div>
      <div class="stat-note">${live} live · ${bundled} bundled</div>
    </div>
    <div class="stat">
      <div class="stat-label">Tools</div>
      <div class="stat-value">${toolCount}</div>
      <div class="stat-note">stdio 工具</div>
    </div>
    <div class="stat">
      <div class="stat-label">pstack 缓存</div>
      <div class="stat-value">${health?.status === "ok" ? "Live" : "—"}</div>
      <div class="stat-note">${health ? timeAgo(health.checkedAt) : "未连接"}</div>
    </div>
  `;

  const featured = packages().slice(0, 6);
  els.featuredGrid.innerHTML =
    featured.length > 0
      ? featured.map(mcpCard).join("")
      : state.marketError
        ? errorCard("无法加载 MCP Registry", "请刷新页面或检查部署。")
        : state.market ? "暂无可安装服务" : skeletons(3);

  const featuredPkg = featuredPackage();
  if (featuredPkg) {
    els.quickNpx.innerHTML = codeBlock(npxCommand(featuredPkg));
    els.quickConfig.innerHTML = codeBlock(clientConfig(featuredPkg));
  } else {
    els.quickNpx.innerHTML = "";
    els.quickConfig.innerHTML = "";
  }
}

function mcpCard(pkg) {
  const skills = pkg.skills ?? [];
  const tools = pkg.tools ?? [];
  const env = pkg.requiredEnv ?? [];
  const skillChip =
    skills.length > 0
      ? `<span class="chip chip-skill">${plural(skills.length, "skill")}</span>`
      : pkg.hasSkills
        ? '<span class="chip chip-skill">远程技能</span>'
        : "";
  return `
    <article class="mcp-card" data-mcp="${escapeHtml(pkg.id)}">
      <div class="mcp-card-head">
        <span class="glyph tone-${tone(pkg.id)}">${escapeHtml(initials(pkg.id))}</span>
        <div class="mcp-card-title">
          <span class="mcp-name">${escapeHtml(pkg.name)}</span>
          <span class="mcp-version">v${escapeHtml(pkg.version)}</span>
        </div>
      </div>
      <p class="mcp-desc">${escapeHtml(pkg.description || "—")}</p>
      <div class="mcp-meta">
        <span class="chip">${plural(tools.length, "tool")}</span>
        ${skillChip}
        ${env.length > 0 ? `<span class="chip chip-env">${env.length} env</span>` : ""}
      </div>
      <div class="mcp-card-actions">
        <button class="btn" type="button" data-copy-text="${escapeHtml(npxCommand(pkg))}">复制安装</button>
        <button class="btn btn-ghost" type="button" data-open-mcp="${escapeHtml(pkg.id)}">详情 →</button>
      </div>
    </article>
  `;
}

function skeletons(count) {
  return Array.from(
    { length: count },
    () => '<div class="skeleton"></div>',
  ).join("");
}

function errorCard(title, detail) {
  return `<div class="empty" style="grid-column:1/-1"><strong>${escapeHtml(title)}</strong><span>${escapeHtml(detail)}</span></div>`;
}

/* ---------- rendering: MCP list ---------- */

function renderMcps() {
  if (state.market === null && state.marketError === null) return;
  if (state.marketError) {
    els.mcpsSubtitle.textContent = "加载失败";
    els.mcpGrid.innerHTML = errorCard(
      "无法加载 MCP Registry",
      "静态数据文件缺失或被拦截。",
    );
    els.mcpsEmpty.hidden = true;
    return;
  }

  const list = packages().filter(packageMatches);
  els.mcpsSubtitle.textContent = state.query
    ? `匹配 ${list.length} / ${packages().length} 个包`
    : `${packages().length} 个包 · registry ${registryLabel()}`;
  els.mcpGrid.innerHTML = list.map(mcpCard).join("");
  els.mcpsEmpty.hidden = list.length > 0;
}

/* ---------- rendering: skills ---------- */

function renderSkills() {
  const all = allSkills();
  const list = all.filter(skillMatches);
  const bundled = all.filter((skill) => skill.kind === "bundled").length;
  const sourceChips = SKILL_SOURCES.map((source) => {
    if (manifestFor(source) === null) {
      return `<span class="chip chip-warn">${escapeHtml(source.short)} 不可用</span>`;
    }
    return `<span class="chip chip-accent">${escapeHtml(source.short)} ${
      liveSkillsBySource(source.id).length
    }</span>`;
  }).join("");

  els.skillsLegend.innerHTML = `${sourceChips}<span class="chip chip-skill">bundled ${bundled}</span>`;
  els.skillsSubtitle.textContent = state.query
    ? `匹配 ${list.length} / ${all.length} 个技能`
    : `${all.length} 个技能 · ${
        readySources().length > 0
          ? readySources()
              .map(
                (source) =>
                  `${source.short} @${shortCommit(manifestFor(source)?.source?.commit)}`,
              )
              .join(" · ")
          : "等待技能 manifest"
      }`;

  if (!state.loaded) {
    els.skillList.innerHTML = Array.from(
      { length: 7 },
      () => '<div class="skeleton" style="height:64px"></div>',
    ).join("");
    els.skillsEmpty.hidden = true;
    return;
  }

  els.skillList.innerHTML = list.map(skillRow).join("");
  els.skillsEmpty.hidden = list.length > 0;
}

function skillRow(skill) {
  const isLive = skill.kind === "live";
  const fileCount = isLive ? (skill.skill.files?.length ?? 0) : 0;
  return `
    <button class="skill-row" type="button" data-open-skill="${escapeHtml(skill.name)}">
      <span class="skill-row-main">
        <span class="skill-name">
          ${escapeHtml(skill.name)}
          <span class="chip ${isLive ? "chip-accent" : "chip-skill"}">${isLive ? "live" : "bundled"}</span>
        </span>
        <span class="skill-desc">${escapeHtml(skill.description || "—")}</span>
      </span>
      <span class="skill-row-side">
        ${isLive ? `<span class="chip">${plural(fileCount, "file")}</span>` : ""}
        <span class="chip">${escapeHtml(sourceShort(skill.sourceId))}</span>
      </span>
    </button>
  `;
}

/* ---------- rendering: install ---------- */

function renderInstall() {
  const pkg = featuredPackage();
  if (!pkg) {
    els.installNpx.innerHTML = "";
    els.installConfig.innerHTML = "";
    els.installNpm.innerHTML = "";
    els.installList.innerHTML = "";
    return;
  }

  els.installNpx.innerHTML = codeBlock(npxCommand(pkg));
  els.installConfig.innerHTML = codeBlock(clientConfig(pkg));
  els.installNpm.innerHTML = codeBlock(npmCommand(pkg));

  els.installList.innerHTML = packages()
    .map((item) => {
      const env = item.requiredEnv ?? [];
      return `
        <div class="install-item">
          <span class="glyph tone-${tone(item.id)}">${escapeHtml(initials(item.id))}</span>
          <div style="min-width:0">
            <div class="install-item-name">${escapeHtml(item.name)}</div>
            <div class="install-item-cmd">${escapeHtml(npxCommand(item))}</div>
            ${
              env.length > 0
                ? `<div class="install-item-cmd">env: ${env.map(escapeHtml).join(", ")}</div>`
                : ""
            }
          </div>
          <button class="btn" type="button" data-copy-text="${escapeHtml(npxCommand(item))}">复制</button>
        </div>
      `;
    })
    .join("");
}

/* ---------- routing ---------- */

function parseRoute() {
  const raw = location.hash.replace(/^#\/?/, "");
  const parts = raw
    .split("/")
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
  const head = parts[0];

  if (head === "mcp" && parts[1]) {
    return { view: "mcps", detail: { type: "mcp", id: parts[1] } };
  }
  if (head === "skill" && parts[1]) {
    return { view: "skills", detail: { type: "skill", id: parts.slice(1).join("/") } };
  }
  if (head in VIEW_LABELS) {
    return { view: head, detail: null };
  }
  return { view: "overview", detail: null };
}

function renderRoute() {
  const route = parseRoute();
  state.route = route;

  for (const view of document.querySelectorAll(".view")) {
    view.classList.toggle("is-active", view.dataset.view === route.view);
  }

  renderNav();

  if (route.detail) {
    const label = route.detail.type === "mcp" ? "MCP" : "技能";
    els.crumbs.innerHTML = `<span>${label}</span><span class="sep">/</span><strong>${escapeHtml(
      route.detail.id,
    )}</strong>`;
    renderDetail(route.detail);
    document.title = `${route.detail.id} · Peri MCP Market`;
  } else {
    els.crumbs.innerHTML = `<span>${VIEW_LABELS[route.view]}</span>`;
    closeDetail();
    document.title = `${VIEW_LABELS[route.view]} · Peri MCP Market`;
  }

  els.main.scrollTop = 0;
}

function renderDetail(detail) {
  const html =
    detail.type === "mcp" ? mcpDetail(detail.id) : skillDetail(detail.id);
  if (html === null) {
    closeDetail();
    return;
  }

  els.inspectorKicker.textContent = detail.type === "mcp" ? "MCP" : "SKILL";
  els.inspectorBody.innerHTML = html;
  els.inspectorBody.scrollTop = 0;
  els.app.classList.add("detail-open");
  els.inspector.setAttribute("aria-hidden", "false");

  if (window.matchMedia("(max-width: 880px)").matches) {
    els.backdrop.hidden = false;
  }

  if (detail.type === "skill") {
    const skill = findSkill(detail.id);
    if (skill?.kind === "live") void loadPreview(skill, detail.id);
  }
}

function closeDetail() {
  els.app.classList.remove("detail-open");
  els.inspector.setAttribute("aria-hidden", "true");
  els.backdrop.hidden = true;
}

function mcpDetail(id) {
  const pkg = findPackage(id);
  if (!pkg) return null;

  const tools = pkg.tools ?? [];
  const skills = pkg.skills ?? [];
  const env = pkg.requiredEnv ?? [];
  const links = Object.entries(pkg.links ?? {})
    .map(([label, href]) => {
      const url = safeUrl(href);
      return url
        ? `<a class="detail-link" href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${escapeHtml(label)} ↗</a>`
        : "";
    })
    .filter(Boolean)
    .join(" ");

  return `
    <div class="detail-head">
      <span class="glyph tone-${tone(pkg.id)}">${escapeHtml(initials(pkg.id))}</span>
      <div>
        <h1 class="detail-title">${escapeHtml(pkg.name)}</h1>
        <div class="detail-sub">v${escapeHtml(pkg.version)} · ${escapeHtml(pkg.id)}</div>
      </div>
    </div>
    <p class="detail-desc">${escapeHtml(pkg.description || "—")}</p>
    <div class="detail-tags">
      <span class="chip">${plural(tools.length, "tool")}</span>
      ${skills.length > 0 ? `<span class="chip chip-skill">${plural(skills.length, "skill")}</span>` : pkg.hasSkills ? '<span class="chip chip-skill">远程技能</span>' : ""}
      ${env.length > 0 ? `<span class="chip chip-env">${env.length} env</span>` : ""}
    </div>

    <div class="detail-section">
      <h3>安装</h3>
      ${codeBlock(npxCommand(pkg))}
    </div>

    <div class="detail-section">
      <h3>MCP 客户端配置</h3>
      ${codeBlock(clientConfig(pkg))}
    </div>

    <div class="detail-section">
      <h3>工具</h3>
      ${
        tools.length > 0
          ? `<ul class="detail-list">${tools
              .map(
                (tool) =>
                  `<li><span class="name">${escapeHtml(tool.name)}</span><span class="desc">${escapeHtml(tool.description || "—")}</span></li>`,
              )
              .join("")}</ul>`
          : '<p class="muted">无工具（skills-only）。</p>'
      }
    </div>

    ${
      skills.length > 0
        ? `<div class="detail-section">
            <h3>随包技能</h3>
            <ul class="detail-list">${skills
              .map(
                (skill) =>
                  `<li><button class="detail-link" type="button" data-open-skill="${escapeHtml(skill.name)}">${escapeHtml(skill.name)}</button><span class="desc">${escapeHtml(skill.description || "")}</span></li>`,
              )
              .join("")}</ul>
          </div>`
        : pkg.hasSkills
          ? `<div class="detail-section">
              <h3>技能</h3>
              <p class="muted">技能目录由远程服务提供，打开「技能」页查看实时列表。</p>
              <div class="detail-actions"><a class="btn" href="#/skills">打开技能目录</a></div>
            </div>`
          : ""
    }

    ${
      env.length > 0
        ? `<div class="detail-section">
            <h3>环境变量</h3>
            <ul class="detail-list">${env
              .map((name) => {
                const hint = pkg.defaults[name] ?? "必填";
                return `<li><span class="name">${escapeHtml(name)}</span><span class="desc">${escapeHtml(hint)}</span></li>`;
              })
              .join("")}</ul>
          </div>`
        : ""
    }

    ${
      links !== "" || pkg.tarball
        ? `<div class="detail-section">
            <h3>链接</h3>
            <div class="detail-actions">
              ${links}
              ${
                pkg.tarball
                  ? `<a class="detail-link" href="${escapeHtml(pkg.tarball)}" target="_blank" rel="noreferrer">tarball ↗</a>`
                  : ""
              }
            </div>
          </div>`
        : ""
    }
  `;
}

function skillDetail(name) {
  const skill = findSkill(name);
  if (!skill) return null;

  if (skill.kind === "live") {
    const entry = skill.skill;
    const files = entry.files ?? [];
    const frontmatter = entry.frontmatter ?? {};
    const manifestSource = skill.manifestSource;
    const extras = Object.entries(frontmatter).filter(
      ([key]) => !["name", "description"].includes(key),
    );
    return `
      <div class="detail-head">
        <div>
          <h1 class="detail-title">${escapeHtml(entry.name)}</h1>
          <div class="detail-sub">${escapeHtml(skill.source)} · ${escapeHtml(entry.uri)}/SKILL.md</div>
        </div>
      </div>
      <p class="detail-desc">${escapeHtml(entry.description || "—")}</p>
      <div class="detail-tags">
        <span class="chip chip-accent">live</span>
        <span class="chip">${escapeHtml(sourceShort(skill.sourceId))}</span>
        <span class="chip">${plural(files.length, "file")}</span>
      </div>

      <div class="detail-section">
        <h3>文件</h3>
        <div class="file-list">${files
          .map((file) => `<span class="file-pill">${escapeHtml(file.path)}</span>`)
          .join("")}</div>
      </div>

      <div class="detail-section">
        <h3>SKILL.md 预览</h3>
        <pre class="skill-preview" id="skill-preview">加载中…</pre>
      </div>

      ${
        extras.length > 0
          ? `<div class="detail-section"><h3>Frontmatter</h3><ul class="detail-list">${extras
              .map(
                ([key, value]) =>
                  `<li><span class="name">${escapeHtml(key)}</span><span class="desc">${escapeHtml(
                    typeof value === "object" ? JSON.stringify(value) : value,
                  )}</span></li>`,
              )
              .join("")}</ul></div>`
          : ""
      }

      <div class="detail-section">
        <h3>来源</h3>
        <p class="muted">${escapeHtml(manifestSource?.repo ?? "—")} · ${escapeHtml(shortCommit(manifestSource?.commit))} · ${escapeHtml(manifestSource?.license ?? "—")}</p>
        <div class="detail-actions"><a class="btn" href="#/skills">返回技能目录</a></div>
      </div>
    `;
  }

  const pkg = findPackage(skill.sourceId);
  return `
    <div class="detail-head">
      <div>
        <h1 class="detail-title">${escapeHtml(skill.name)}</h1>
        <div class="detail-sub">bundled · ${escapeHtml(skill.sourceId)}</div>
      </div>
    </div>
    <p class="detail-desc">${escapeHtml(skill.description || "—")}</p>
    <div class="detail-tags">
      <span class="chip chip-skill">bundled</span>
      <span class="chip">${escapeHtml(skill.source)}</span>
    </div>

    <div class="detail-section">
      <h3>随包分发</h3>
      <p class="muted">该技能的文件随 npm 包一起发布，安装后由 MCP 客户端通过官方 Skills 扩展读取；market 页面不额外托管其内容。</p>
      ${pkg ? codeBlock(npxCommand(pkg)) : ""}
    </div>

    <div class="detail-section">
      <h3>来源包</h3>
      <div class="detail-actions">
        ${
          pkg
            ? `<button class="btn" type="button" data-open-mcp="${escapeHtml(pkg.id)}">查看 ${escapeHtml(pkg.name)}</button>`
            : ""
        }
        <a class="btn btn-ghost" href="#/skills">返回技能目录</a>
      </div>
    </div>
  `;
}

async function loadPreview(skill, expectedName) {
  const el = document.getElementById("skill-preview");
  if (!el) return;
  const file = (skill.skill.files ?? []).find(
    (item) => item.path === "SKILL.md",
  );
  if (!file) {
    el.textContent = "找不到 SKILL.md";
    return;
  }
  const digest = typeof file.digest === "string" ? file.digest : "";
  const hex = digest.startsWith("sha256:")
    ? digest.slice("sha256:".length)
    : digest;
  if (!/^[0-9a-f]{64}$/i.test(hex)) {
    el.textContent = "SKILL.md digest 无效";
    return;
  }
  try {
    const response = await fetch(
      `${skill.blobBase}/blobs/${encodeURIComponent(hex)}`,
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = await response.text();
    if (state.route.detail?.id !== expectedName) return;
    el.textContent = text;
  } catch (error) {
    if (state.route.detail?.id !== expectedName) return;
    el.textContent = `预览加载失败：${error instanceof Error ? error.message : String(error)}`;
  }
}

/* ---------- interactions ---------- */

let toastTimer;

function toast(message) {
  els.toast.textContent = message;
  els.toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove("show"), 1700);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("已复制");
    return;
  } catch {
    // Fall through to the legacy path for non-secure contexts.
  }

  const area = document.createElement("textarea");
  area.value = text;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  try {
    document.execCommand("copy");
    toast("已复制");
  } catch {
    toast("复制失败，请手动选择");
  } finally {
    area.remove();
  }
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem("mcp-market-theme", theme);
  } catch {}
}

function bindEvents() {
  window.addEventListener("hashchange", renderRoute);

  els.themeBtn.addEventListener("click", () => {
    const current = document.documentElement.dataset.theme;
    applyTheme(current === "dark" ? "light" : "dark");
  });

  els.menuBtn.addEventListener("click", () => {
    els.app.classList.toggle("nav-open");
  });

  els.search.addEventListener("input", () => {
    state.query = els.search.value.trim().toLowerCase();
    renderMcps();
    renderSkills();
    if (state.query && state.route.view !== "skills") {
      if (state.route.view !== "mcps") {
        location.hash = "#/mcps";
      }
    }
  });

  els.inspectorClose.addEventListener("click", () => {
    location.hash = `#/${state.route.view}`;
  });

  els.backdrop.addEventListener("click", () => {
    els.app.classList.remove("nav-open");
    if (state.route.detail) location.hash = `#/${state.route.view}`;
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (els.app.classList.contains("detail-open")) {
        location.hash = `#/${state.route.view}`;
      }
      els.app.classList.remove("nav-open");
      return;
    }

    if (
      event.key === "/" &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !["INPUT", "TEXTAREA", "SELECT"].includes(
        document.activeElement?.tagName ?? "",
      )
    ) {
      event.preventDefault();
      els.search.focus();
    }
  });

  document.addEventListener("click", (event) => {
    const target = event.target.closest("[data-copy-text]");
    if (target) {
      event.preventDefault();
      void copyText(target.getAttribute("data-copy-text") ?? "");
      return;
    }

    if (
      event.target.closest("#registry-url") ||
      event.target.closest("#hero-copy-registry") ||
      event.target.closest("#mcps-copy-registry") ||
      event.target.closest("#install-copy-registry")
    ) {
      void copyText(registryUrl());
      return;
    }

    const openMcp = event.target.closest("[data-open-mcp]");
    if (openMcp) {
      event.preventDefault();
      location.hash = `#/mcp/${encodeURIComponent(openMcp.dataset.openMcp)}`;
      return;
    }

    const openSkill = event.target.closest("[data-open-skill]");
    if (openSkill) {
      event.preventDefault();
      location.hash = `#/skill/${encodeURIComponent(openSkill.dataset.openSkill)}`;
      return;
    }

    const card = event.target.closest(".mcp-card[data-mcp]");
    if (card && !event.target.closest("button, a")) {
      location.hash = `#/mcp/${encodeURIComponent(card.dataset.mcp)}`;
      return;
    }

    const navTablet = event.target.closest("[data-nav]");
    if (navTablet) {
      els.app.classList.remove("nav-open");
    }
  });
}

/* ---------- boot ---------- */

bindEvents();
renderRoute();
void loadData();
