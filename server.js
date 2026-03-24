const path = require("path");
const fs = require("fs");
const express = require("express");
const Twig = require("twig");
const crypto = require("crypto");

function resolveEnvPath(key, fallbackPath) {
  const raw = typeof process.env[key] === "string" ? process.env[key].trim() : "";
  if (!raw) return fallbackPath;
  try {
    return path.resolve(raw);
  } catch {
    return fallbackPath;
  }
}

const PROJECT_ROOT = resolveEnvPath("TEBEX_RENDER_PROJECT_ROOT", __dirname);
const THEMES_ROOT = resolveEnvPath("TEBEX_RENDER_THEMES_ROOT", path.join(PROJECT_ROOT, "themes"));
const LEGACY_THEME_ROOT = resolveEnvPath("TEBEX_RENDER_THEME_ROOT", path.join(PROJECT_ROOT, "theme"));
const CONFIG_YML_PATH = resolveEnvPath("TEBEX_RENDER_CONFIG_PATH", path.join(PROJECT_ROOT, "config.yml"));
const UPLOADS_DIR = resolveEnvPath("TEBEX_RENDER_UPLOADS_DIR", path.join(PROJECT_ROOT, "uploads"));

const DEBUG =
  String(process.env.TEBEX_RENDER_DEBUG ?? process.env.DEBUG ?? "0").toLowerCase() !== "0" &&
  String(process.env.TEBEX_RENDER_DEBUG ?? process.env.DEBUG ?? "0").toLowerCase() !== "false";

function debugLog(...args) {
  if (!DEBUG) return;
  const msg = args.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" ");
  process.stdout.write(`[debug] ${msg}\n`);
}

function sanitizeTwigSource(input) {
  const text = String(input ?? "");
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  return normalized.replace(/[^\x09\x0A\x20-\uD7FF\uE000-\uFFFD]/g, "");
}

function resolveSchemaPath(themeRoot) {
  const preferred = path.join(themeRoot, "schema.json");
  const legacy = path.join(themeRoot, "schama.json");
  if (fs.existsSync(preferred)) return preferred;
  if (fs.existsSync(legacy)) return legacy;
  return preferred;
}

function parseConfigYml(text) {
  const out = {};
  const lines = String(text || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n");

  const stack = [{ indent: -1, obj: out }];

  for (let rawLine of lines) {
    const hash = rawLine.indexOf("#");
    if (hash !== -1) rawLine = rawLine.slice(0, hash);
    const line = rawLine.replace(/\t/g, "  ").replace(/\s+$/g, "");
    if (!line.trim()) continue;

    const indent = line.match(/^ */)?.[0]?.length ?? 0;
    const trimmed = line.trim();
    const idx = trimmed.indexOf(":");
    if (idx === -1) continue;

    const key = trimmed.slice(0, idx).trim();
    let value = trimmed.slice(idx + 1).trim();

    while (stack.length && indent <= stack[stack.length - 1].indent) stack.pop();
    const parent = stack[stack.length - 1].obj;

    if (value === "") {
      parent[key] = parent[key] && typeof parent[key] === "object" ? parent[key] : {};
      stack.push({ indent, obj: parent[key] });
      continue;
    }

    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (value === "true") parent[key] = true;
    else if (value === "false") parent[key] = false;
    else if (/^-?\d+(\.\d+)?$/.test(value)) parent[key] = Number(value);
    else parent[key] = value;
  }

  return out;
}

function loadRuntimeConfig() {
  try {
    if (!fs.existsSync(CONFIG_YML_PATH)) return { baseDomain: "", themes: {}, defaultTheme: "" };
    const raw = fs.readFileSync(CONFIG_YML_PATH, "utf8");
    const parsed = parseConfigYml(raw);
    const themes = parsed && typeof parsed.themes === "object" && parsed.themes ? parsed.themes : {};
    return {
      baseDomain: typeof parsed.baseDomain === "string" ? parsed.baseDomain.trim() : "",
      themes,
      defaultTheme: typeof parsed.defaultTheme === "string" ? parsed.defaultTheme.trim() : ""
    };
  } catch (error) {
    debugLog("config_load_failed", { path: CONFIG_YML_PATH, error: String(error?.message ?? error) });
    return { baseDomain: "", themes: {}, defaultTheme: "" };
  }
}

const runtimeConfig = loadRuntimeConfig();

function discoverThemeFolders() {
  const themes = {};
  if (fs.existsSync(THEMES_ROOT)) {
    try {
      const entries = fs.readdirSync(THEMES_ROOT, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const name = ent.name;
        themes[name] = path.join(THEMES_ROOT, name);
      }
    } catch {
      // ignore
    }
  }
  if (!Object.keys(themes).length && fs.existsSync(LEGACY_THEME_ROOT)) {
    themes.default = LEGACY_THEME_ROOT;
  }
  if (fs.existsSync(LEGACY_THEME_ROOT) && !themes.legacy) {
    themes.legacy = LEGACY_THEME_ROOT;
  }
  return themes;
}

const THEME_FOLDERS = discoverThemeFolders();
const DEFAULT_THEME_FOLDER =
  runtimeConfig.defaultTheme && THEME_FOLDERS[runtimeConfig.defaultTheme]
    ? runtimeConfig.defaultTheme
    : THEME_FOLDERS.default
      ? "default"
      : Object.keys(THEME_FOLDERS)[0] || "legacy";

function getThemeDirs(themeFolder) {
  const root = THEME_FOLDERS[themeFolder] || THEME_FOLDERS[DEFAULT_THEME_FOLDER] || LEGACY_THEME_ROOT;
  return {
    themeFolder,
    root,
    webstoreDir: path.join(root, "webstore"),
    assetsDir: path.join(root, "assets"),
    schemaPath: resolveSchemaPath(root)
  };
}

const DEFAULT_THEME_DIRS = getThemeDirs(DEFAULT_THEME_FOLDER);
const WEBSTORE_DIR = DEFAULT_THEME_DIRS.webstoreDir;
const ASSETS_DIR = DEFAULT_THEME_DIRS.assetsDir;

function loadSchemaConfigDefaults(schemaPath) {
  try {
    if (!fs.existsSync(schemaPath)) return {};
    const raw = fs.readFileSync(schemaPath, "utf8");
    const parsed = JSON.parse(raw);
    const groups = Array.isArray(parsed?.config)
      ? parsed.config
      : Array.isArray(parsed?.settings)
        ? parsed.settings
        : [];

    const defaults = {};
    for (const group of groups) {
      const options = Array.isArray(group?.options) ? group.options : [];
      for (const opt of options) {
        const id = typeof opt?.id === "string" ? opt.id : "";
        if (!id) continue;
        defaults[id] = opt?.default ?? "";
      }
    }
    debugLog("schema_loaded", { path: schemaPath, keys: Object.keys(defaults).length });
    return defaults;
  } catch (error) {
    debugLog("schema_load_failed", { path: schemaPath, error: String(error?.message ?? error) });
    return {};
  }
}

function loadSchemaConfigMeta(schemaPath) {
  try {
    if (!fs.existsSync(schemaPath)) return {};
    const raw = fs.readFileSync(schemaPath, "utf8");
    const parsed = JSON.parse(raw);
    const groups = Array.isArray(parsed?.config)
      ? parsed.config
      : Array.isArray(parsed?.settings)
        ? parsed.settings
        : [];

    const meta = {};
    for (const group of groups) {
      const header = typeof group?.header === "string" ? group.header : "";
      const options = Array.isArray(group?.options) ? group.options : [];
      for (const opt of options) {
        const id = typeof opt?.id === "string" ? opt.id : "";
        if (!id) continue;
        meta[id] = {
          id,
          header,
          name: typeof opt?.name === "string" ? opt.name : id,
          type: typeof opt?.type === "string" ? opt.type : "text",
          description: typeof opt?.description === "string" ? opt.description : "",
          default: opt?.default ?? "",
          values: Array.isArray(opt?.values) ? opt.values : null
        };
      }
    }

    return meta;
  } catch (error) {
    debugLog("schema_meta_failed", { path: schemaPath, error: String(error?.message ?? error) });
    return {};
  }
}
function buildThemeSchemaIndex() {
  const out = {};
  for (const folder of Object.keys(THEME_FOLDERS)) {
    const dirs = getThemeDirs(folder);
    out[folder] = {
      defaults: loadSchemaConfigDefaults(dirs.schemaPath),
      meta: loadSchemaConfigMeta(dirs.schemaPath)
    };
  }
  return out;
}

let THEME_SCHEMA = buildThemeSchemaIndex();

const PREVIEW_STATE_COOKIE = "tebex_preview_state";
const PREVIEW_STATE_ID_COOKIE = "tebex_preview_state_id";

const PREVIEW_STATE_MAX_ENTRIES = 250;
const PREVIEW_STATE_TTL_MS = 1000 * 60 * 60 * 6;
const previewStateStore = new Map();

function cleanupPreviewStateStore() {
  const now = Date.now();
  for (const [key, entry] of previewStateStore.entries()) {
    if (!entry || typeof entry !== "object") {
      previewStateStore.delete(key);
      continue;
    }
    if (typeof entry.expiresAt === "number" && entry.expiresAt < now) {
      previewStateStore.delete(key);
    }
  }
  if (previewStateStore.size <= PREVIEW_STATE_MAX_ENTRIES) return;
  const entries = Array.from(previewStateStore.entries()).sort((a, b) => {
    const at = typeof a[1]?.touchedAt === "number" ? a[1].touchedAt : 0;
    const bt = typeof b[1]?.touchedAt === "number" ? b[1].touchedAt : 0;
    return at - bt;
  });
  const toRemove = previewStateStore.size - PREVIEW_STATE_MAX_ENTRIES;
  for (let i = 0; i < toRemove; i++) {
    previewStateStore.delete(entries[i]?.[0]);
  }
}

function putPreviewStateInStore(state) {
  cleanupPreviewStateStore();
  const id = crypto.randomUUID();
  const now = Date.now();
  previewStateStore.set(id, {
    state: normalizePreviewState(state),
    touchedAt: now,
    expiresAt: now + PREVIEW_STATE_TTL_MS
  });
  return id;
}

function getPreviewStateFromStore(id) {
  const key = typeof id === "string" ? id.trim() : "";
  if (!key) return null;
  const entry = previewStateStore.get(key);
  if (!entry || typeof entry !== "object") return null;
  const now = Date.now();
  if (typeof entry.expiresAt === "number" && entry.expiresAt < now) {
    previewStateStore.delete(key);
    return null;
  }
  entry.touchedAt = now;
  return normalizePreviewState(entry.state);
}

function parseCookieHeader(cookieHeader) {
  const header = typeof cookieHeader === "string" ? cookieHeader : "";
  const parts = header.split(";").map((p) => p.trim()).filter(Boolean);
  const out = {};
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const rawKey = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!rawKey) continue;
    try {
      out[rawKey] = decodeURIComponent(rawVal);
    } catch {
      out[rawKey] = rawVal;
    }
  }
  return out;
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function decodeBase64UrlToUtf8(input) {
  const raw = typeof input === "string" ? input : "";
  if (!raw) return null;
  const normalized = raw.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const buf = Buffer.from(normalized, "base64");
    const asText = buf.toString("utf8");
    return asText || null;
  } catch {
    return null;
  }
}

function defaultPreviewState() {
  return {
    configOverrides: {},
    store: {},
    categories: null,
    pages: null,
    indexDescription: null,
    sidebarModules: [],
    tebexToken: ""
  };
}

function normalizePreviewState(input) {
  const base = defaultPreviewState();
  const obj = typeof input === "object" && input ? input : {};

  const configOverrides =
    typeof obj.configOverrides === "object" && obj.configOverrides
      ? Object.fromEntries(
          Object.entries(obj.configOverrides).map(([k, v]) => [String(k), v == null ? "" : String(v)])
        )
      : {};

  const store = typeof obj.store === "object" && obj.store ? obj.store : {};

  const categories = Array.isArray(obj.categories) ? obj.categories : null;
  const pages = Array.isArray(obj.pages) ? obj.pages : null;
  const indexDescription = typeof obj.indexDescription === "string" ? obj.indexDescription : null;
  const tebexToken = typeof obj.tebexToken === "string" ? obj.tebexToken.trim() : "";

  const sidebarModules = Array.isArray(obj.sidebarModules)
    ? obj.sidebarModules
        .map((m) => (typeof m === "object" && m ? m : null))
        .filter(Boolean)
        .map((m) => {
          const type = String(m.type || "").trim();
          if (!type) return null;
          if (type === "html") {
            return { type, html: String(m.html || "") };
          }
          if (type === "featuredpackage") {
            return { type, header: String(m.header || "Featured"), package: String(m.package || "") };
          }
          if (type === "payments") {
            return {
              type,
              header: String(m.header || "Recent payments"),
              payments: Array.isArray(m.payments) ? m.payments : []
            };
          }
          if (type === "topdonator") {
            return {
              type,
              header: String(m.header || "Top donator"),
              ign: String(m.ign || ""),
              skin: String(m.skin || ""),
              total: Number(m.total || 0) || 0,
              period: String(m.period || "weekly"),
              displayAmount: !!m.displayAmount
            };
          }
          const out = { type };
          for (const [k, v] of Object.entries(m)) {
            if (k === "type") continue;
            out[String(k)] = v;
          }
          return out;
        })
        .filter(Boolean)
    : [];

  return {
    ...base,
    configOverrides,
    store,
    categories,
    pages,
    indexDescription,
    sidebarModules,
    tebexToken
  };
}

function getPreviewState(req) {
  const cookies = parseCookieHeader(req.headers.cookie || "");
  const raw = cookies[PREVIEW_STATE_COOKIE];
  if (raw) {
    const decoded = decodeBase64UrlToUtf8(raw);
    if (decoded) {
      const parsed = safeJsonParse(decoded);
      if (parsed) return normalizePreviewState(parsed);
    }
  }
  const id = cookies[PREVIEW_STATE_ID_COOKIE];
  const fromStore = getPreviewStateFromStore(id);
  return fromStore || defaultPreviewState();
}

let TwigInternal;
Twig.extend((internalTwig) => {
  TwigInternal = internalTwig;

  const originalParsePath = internalTwig.path.parsePath;
  internalTwig.path.parsePath = function (template, file) {
    const resolved = originalParsePath(template, file);
    const isSimpleName = typeof file === "string" && !/[\\/]/.test(file);

    if (!isSimpleName) return resolved;

    try {
      if (fs.existsSync(resolved)) return resolved;
    } catch {
      // ignore
    }

    const id = typeof template?.id === "string" ? template.id : "";
    const themeFolder = id.includes("::") ? id.split("::")[0] : DEFAULT_THEME_FOLDER;
    const dirs = getThemeDirs(themeFolder);

    const assetCandidate = path.join(dirs.assetsDir, file);
    if (fs.existsSync(assetCandidate)) return assetCandidate;

    const webstoreCandidate = path.join(dirs.webstoreDir, file);
    if (fs.existsSync(webstoreCandidate)) return webstoreCandidate;

    return resolved;
  };

  if (!internalTwig.Templates.isRegisteredLoader("fs_sanitized")) {
    internalTwig.Templates.registerLoader("fs_sanitized", function (location, params, callback, errorCallback) {
      let template;
      let data = null;
      const { precompiled } = params;
      const parser = this.parsers[params.parser] || this.parser.twig;

      const loadTemplateFn = (err, loaded) => {
        if (err) {
          if (typeof errorCallback === "function") {
            errorCallback(err);
          }
          return;
        }

        if (precompiled === true) {
          loaded = JSON.parse(loaded);
        }

        const sanitized = typeof loaded === "string" ? sanitizeTwigSource(loaded) : loaded;
        params.data = sanitized;
        params.path = params.path || location;

        template = parser.call(this, params);

        if (typeof callback === "function") {
          callback(template);
        }
      };

      params.path = params.path || location;

      if (params.async) {
        fs.stat(params.path, (err, stats) => {
          if (err || !stats.isFile()) {
            if (typeof errorCallback === "function") {
              errorCallback(new Twig.Error("Unable to find template file " + params.path));
            }
            return;
          }
          fs.readFile(params.path, "utf8", loadTemplateFn);
        });
        return true;
      }

      try {
        if (!fs.statSync(params.path).isFile()) {
          throw new Twig.Error("Unable to find template file " + params.path);
        }
      } catch (error) {
        throw new Twig.Error("Unable to find template file " + params.path + ". " + error);
      }

      data = fs.readFileSync(params.path, "utf8");
      loadTemplateFn(undefined, data);
      return template;
    });
  }
});

function listFiles(dirPath) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFiles(fullPath));
      continue;
    }
    results.push(fullPath);
  }
  return results;
}

function fileExists(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function loadTemplates() {
  resetTemplateRegistry();
  const templateFiles = [
    ...listFiles(WEBSTORE_DIR),
    ...listFiles(ASSETS_DIR)
  ].filter((filePath) => {
    const ext = path.extname(filePath).toLowerCase();
    return ext === ".html" || ext === ".twig";
  });

  for (const filePath of templateFiles) {
    const id = path.basename(filePath);
    if (TwigInternal?.Templates?.registry?.[id]) continue;
    try {
      Twig.twig({
        id,
        path: filePath,
        method: "fs_sanitized",
        async: false,
        cache: false,
        allowInlineIncludes: true
      });
      debugLog("template_loaded", { id, filePath });
    } catch (error) {
      debugLog("template_failed", { id, filePath, error: String(error?.message ?? error) });
    }
  }

  debugLog("templates_total", templateFiles.length);
  return templateFiles;
}

function resetTemplateRegistry() {
  if (TwigInternal?.Templates?.registry && typeof TwigInternal.Templates.registry === "object") {
    TwigInternal.Templates.registry = {};
  }
}

function translate(input, variables) {
  const text = typeof input === "string" ? input : String(input ?? "");
  if (!variables || typeof variables !== "object") return text;
  return Object.entries(variables).reduce((acc, [key, value]) => {
    const replacement = value == null ? "" : String(value);
    return acc.replaceAll(`:${key}`, replacement);
  }, text);
}

function money(value) {
  if (value == null || value === "") return "0.00";
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) return String(value);
  return numeric.toFixed(2);
}

Twig.extendFilter("money", (value) => money(value));

function createDefaultData() {
  const samplePackages = [
    {
      id: 1,
      identifier: "starter",
      name: "Starter Rank",
      type: "single",
      price: 5,
      customPrice: false,
      purchasable: true,
      reason: "",
      basket: false,
      discount: { applied: false, original: 0 },
      description: "<p>A starter package description.</p>",
      media: [{ url: "/assets/img/empty.png" }],
      countdownEnds: null
    },
    {
      id: 2,
      identifier: "vip",
      name: "VIP Rank",
      type: "both",
      price: 15,
      customPrice: false,
      purchasable: true,
      reason: "",
      basket: false,
      discount: { applied: true, original: 20 },
      description: "<p>VIP package description.</p>",
      media: [{ url: "/assets/img/empty.png" }],
      countdownEnds: null
    }
  ];

  const categories = [
    {
      id: 10,
      slug: "ranks",
      name: "Ranks",
      image: "/assets/img/empty.png",
      active: false,
      description: "<p>Ranks category description.</p>",
      displayType: "grid",
      subcategories: [],
      packages: samplePackages
    }
  ];

  return {
    store: {
      name: "Tebex Store",
      locale: "en_US",
      favicon: "https://webstore-template-assets.tebex.io/images/favicon.png",
      logo: "",
      css: "",
      currency: "USD",
      noLogin: false,
      categories,
      pages: [
        { slug: "about", title: "About", active: false }
      ]
    },
    basket: {
      id: "local-preview",
      ident: "local-preview",
      username: "",
      ign: "",
      uuid: "",
      currency: "USD",
      price: "20.00",
      packages: [
        {
          id: 101,
          identifier: "starter",
          name: "Starter Rank",
          type: "single",
          price: 5,
          quantity: 1,
          disableQuantity: false,
          expiryPeriod: "0",
          options: []
        }
      ],
      coupons: []
    },
    index: {
      description: "<p>Local preview description.</p>"
    },
    page: {
      title: "Home",
      category: "index",
      metaData: { content: "<p>Local preview CMS content.</p>" },
      message: { type: "info", display: false, text: "" }
    },
    modules: ""
  };
}

const CONFIG_FALLBACKS = {
  "nav-style": "Horizontal Nav in Header",
  "sidebar-position": "Left",
  "home-categories": "On",
  "home-sidebar": "On",
  "primary-colour": "#000000",
  "primary-colour-hover": "#000000",
  "primary-text-colour": "#000000",
  "primary-text-colour-hover": "#000000",
  "sale-banner-colour-text": "#000000",
  "sale-banner-colour-bg": "#000000",
  "sale-banner-text": "",
  "bg-image": "",
  "checkout-theme": "default",
  "server-url": "",
  "server-text": "",
  "discord-link": ""
};

function createConfigValues(configOverrides, themeFolder) {
  const overrides = typeof configOverrides === "object" && configOverrides ? configOverrides : {};
  const schemaDefaults =
    (themeFolder && THEME_SCHEMA[themeFolder] && THEME_SCHEMA[themeFolder].defaults) || THEME_SCHEMA[DEFAULT_THEME_FOLDER]?.defaults || {};
  return { ...CONFIG_FALLBACKS, ...schemaDefaults, ...overrides };
}

function buildContext({ req, templateId, routeInfo }) {
  const data = createDefaultData();
  const previewState = req.previewState || getPreviewState(req);
  const themeFolder = req.theme?.themeFolder || DEFAULT_THEME_FOLDER;
  const storeOverrides = previewState?.store && typeof previewState.store === "object" ? previewState.store : null;
  if (storeOverrides) {
    data.store = {
      ...data.store,
      ...storeOverrides
    };
  }
  if (Array.isArray(previewState?.categories)) {
    data.store.categories = previewState.categories;
  }
  if (Array.isArray(previewState?.pages)) {
    data.store.pages = previewState.pages;
  }
  if (typeof previewState?.indexDescription === "string") {
    data.index.description = previewState.indexDescription;
  }
  const configValues = createConfigValues(previewState?.configOverrides, themeFolder);

  const pageTitle = routeInfo?.title ?? data.page.title;
  const pageCategory = routeInfo?.category ?? data.page.category;

  data.page = {
    ...data.page,
    title: pageTitle,
    category: pageCategory
  };

  if (routeInfo?.activeCategorySlug) {
    data.store.categories = data.store.categories.map((c) => ({
      ...c,
      active: c.slug === routeInfo.activeCategorySlug
    }));
  }

  if (routeInfo?.activePageSlug) {
    data.store.pages = data.store.pages.map((p) => ({
      ...p,
      active: p.slug === routeInfo.activePageSlug
    }));
  }

  if (routeInfo?.categorySlugOrId) {
    const key = routeInfo.categorySlugOrId;
    const category = data.store.categories.find(
      (c) => String(c.id) === String(key) || c.slug === key
    );
    data.category =
      category ??
      {
        id: key,
        slug: key,
        name: "Category",
        image: "/assets/img/empty.png",
        active: true,
        description: "",
        displayType: "grid",
        subcategories: [],
        packages: []
      };
  }

  if (routeInfo?.packageIdentifier) {
    const key = routeInfo.packageIdentifier;
    const allPackages = data.store.categories.flatMap((c) => c.packages);
    const pkg = allPackages.find(
      (p) => String(p.id) === String(key) || p.identifier === key
    );
    data.package =
      pkg ??
      {
        id: key,
        identifier: key,
        name: "Package",
        type: "single",
        price: 0,
        customPrice: false,
        purchasable: true,
        reason: "",
        basket: false,
        discount: { applied: false, original: 0 },
        description: "",
        media: [{ url: "/assets/img/empty.png" }],
        countdownEnds: null
      };
  }

  const contextBase = {
    ...data,
    template: templateId,
    asset: (fileName) => `/assets/${fileName}`,
    config: (key) => {
      const normalizedKey = String(key ?? "");
      const value = Object.hasOwn(configValues, normalizedKey) ? configValues[normalizedKey] : "";
      if (value === "") {
        debugLog("config_get", { key: normalizedKey, hit: Object.hasOwn(configValues, normalizedKey) });
      }
      return value;
    },
    query: (key) => {
      const value = req.query?.[key];
      return value == null ? null : value;
    },
    __: (text, variables) => translate(text, variables),
    __themeFolder: themeFolder
  };

  contextBase.modules = buildModulesHTML(contextBase, previewState?.sidebarModules);
  return contextBase;
}

function resolveTemplateId(req) {
  const pathname = req.path;
  const themeFolder = req.theme?.themeFolder || DEFAULT_THEME_FOLDER;
  const webstoreDir = req.theme?.webstoreDir || WEBSTORE_DIR;
  const themeRef = (file) => `${themeFolder}::${file}`;

  if (pathname === "/" || pathname === "") {
    return {
      templateId: themeRef("index.html"),
      routeInfo: { title: "Home", category: "index" }
    };
  }

  if (pathname === "/tier/quote") {
    return {
      templateId: themeRef("quote.html"),
      routeInfo: { title: "Quote", category: "tier" }
    };
  }

  if (pathname === "/login") {
    return {
      templateId: themeRef("username.html"),
      routeInfo: { title: "Login", category: "login", activePageSlug: "login" }
    };
  }

  const categoryMatch = pathname.match(/^\/category\/([^/]+)$/);
  if (categoryMatch) {
    const categorySlugOrId = decodeURIComponent(categoryMatch[1]);
    return {
      templateId: themeRef("category.html"),
      routeInfo: {
        title: "Category",
        category: "category",
        categorySlugOrId,
        activeCategorySlug: categorySlugOrId
      }
    };
  }

  const packageMatch = pathname.match(/^\/package\/([^/]+)$/);
  if (packageMatch) {
    const packageIdentifier = decodeURIComponent(packageMatch[1]);
    return {
      templateId: themeRef("package.html"),
      routeInfo: {
        title: "Package",
        category: "package",
        packageIdentifier
      }
    };
  }

  const slug = pathname.replace(/^\/+/, "");
  if (slug) {
    const candidate = path.join(webstoreDir, `${slug}.html`);
    if (fileExists(candidate)) {
      return {
        templateId: themeRef(`${slug}.html`),
        routeInfo: { title: slug, category: slug, activePageSlug: slug }
      };
    }
    const cmsMatch = /^[a-z0-9-]+$/i.test(slug);
    if (cmsMatch) {
      return {
        templateId: themeRef("cms-page.html"),
        routeInfo: { title: slug, category: "page", activePageSlug: slug }
      };
    }
  }

  return { templateId: null, routeInfo: null };
}

async function renderTemplate(templateId, context) {
  debugLog("render_start", {
    templateId,
    storeName: context?.store?.name,
    basket: {
      id: context?.basket?.id,
      ident: context?.basket?.ident,
      ign: context?.basket?.ign,
      uuid: context?.basket?.uuid,
      username: context?.basket?.username
    },
    page: {
      title: context?.page?.title,
      category: context?.page?.category,
      message: context?.page?.message
    }
  });
  const requestedId = String(templateId || "");
  if (!requestedId) {
    throw new Error("Missing template id");
  }

  let template = Twig.twig({ ref: requestedId });
  let fallbackId = "";
  if (!template && requestedId.includes("::")) {
    fallbackId = requestedId.split("::").slice(1).join("::");
    if (fallbackId) template = Twig.twig({ ref: fallbackId });
  }

  if (!template) {
    const parts = requestedId.split("::");
    const themeFolder = parts.length > 1 ? parts[0] : DEFAULT_THEME_FOLDER;
    const file = parts.length > 1 ? parts.slice(1).join("::") : requestedId;
    const dirs = getThemeDirs(themeFolder);
    const candidates = [path.join(dirs.webstoreDir, file), path.join(dirs.assetsDir, file)];
    const found = candidates.find((p) => {
      try {
        return fs.existsSync(p) && fs.statSync(p).isFile();
      } catch {
        return false;
      }
    });
    if (found) {
      try {
        Twig.twig({
          id: requestedId,
          path: found,
          method: "fs_sanitized",
          async: false,
          cache: false,
          allowInlineIncludes: true
        });
      } catch {
      }
      template = Twig.twig({ ref: requestedId });
      if (!template && fallbackId) template = Twig.twig({ ref: fallbackId });
    }
  }

  if (!template) {
    throw new Error(`Template not found: ${requestedId}`);
  }

  const html = await template.renderAsync(context);
  return String(html);
}

const app = express();

app.use(express.urlencoded({ extended: true }));
app.use(express.json({ limit: "2mb" }));

app.use((req, res, next) => {
  debugLog("req", { method: req.method, url: req.originalUrl });
  res.on("finish", () => {
    debugLog("res", { method: req.method, url: req.originalUrl, status: res.statusCode });
  });
  next();
});

function stripPort(host) {
  return String(host || "").split(":")[0].toLowerCase();
}

function resolveThemeFolderForRequest(req) {
  const queryTheme = typeof req.query?.theme === "string" ? req.query.theme.trim() : "";
  if (queryTheme && THEME_FOLDERS[queryTheme]) return queryTheme;

  const host = stripPort(req.headers?.host || req.hostname || "");
  const baseDomain = typeof runtimeConfig.baseDomain === "string" ? runtimeConfig.baseDomain.trim().toLowerCase() : "";

  let sub = "";
  if (baseDomain) {
    if (host === baseDomain) sub = "";
    else if (host.endsWith("." + baseDomain)) sub = host.slice(0, -(baseDomain.length + 1));
    else sub = "";
  }

  const themesMap =
    runtimeConfig.themes && typeof runtimeConfig.themes === "object" && runtimeConfig.themes ? runtimeConfig.themes : {};

  const mappedFolder =
    (sub && typeof themesMap[sub] === "string" && themesMap[sub].trim()) ||
    (!sub && typeof themesMap.default === "string" && themesMap.default.trim()) ||
    "";

  if (mappedFolder && THEME_FOLDERS[mappedFolder]) return mappedFolder;
  if (sub && THEME_FOLDERS[sub]) return sub;
  return DEFAULT_THEME_FOLDER;
}

app.use((req, _res, next) => {
  req.theme = getThemeDirs(resolveThemeFolderForRequest(req));
  next();
});

app.get("/assets/:file(*)", (req, res) => {
  const rel = String(req.params.file || "").replace(/\\/g, "/");
  const safeRel = path.posix.normalize(rel).replace(/^(\.\.(\/|\\|$))+/, "");
  const base = req.theme?.assetsDir || ASSETS_DIR;
  const full = path.join(base, safeRel);
  if (!full.startsWith(base)) {
    res.status(400).type("text").send("Bad path");
    return;
  }
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
    res.status(404).type("text").send("Not found");
    return;
  }
  res.sendFile(full);
});

app.use("/uploads", express.static(UPLOADS_DIR));

function mapTebexAccountToStoreOverrides(account) {
  const data = account && typeof account === "object" ? account : {};
  const lang = typeof data.lang === "string" ? data.lang.trim() : "";
  const locale = lang && /^[a-z]{2}$/i.test(lang) ? `${lang.toLowerCase()}_US` : null;
  return {
    name: typeof data.name === "string" ? data.name : "",
    currency: typeof data.currency === "string" ? data.currency : "",
    logo: typeof data.logo === "string" ? data.logo : "",
    locale: locale || undefined
  };
}

function mapTebexPackage(pkg) {
  const p = pkg && typeof pkg === "object" ? pkg : {};
  const id = Number(p.id);
  const basePrice = Number(p.base_price);
  const totalPrice = Number(p.total_price);
  const discount = Number(p.discount);
  const image =
    typeof p.image === "string"
      ? p.image
      : p.image && typeof p.image === "object" && typeof p.image.url === "string"
        ? p.image.url
        : "";

  return {
    id: Number.isFinite(id) ? id : String(p.id || ""),
    identifier: String(p.identifier || p.id || ""),
    name: typeof p.name === "string" ? p.name : "Package",
    type: typeof p.type === "string" ? p.type : "single",
    price: Number.isFinite(totalPrice) ? totalPrice : Number.isFinite(basePrice) ? basePrice : 0,
    customPrice: false,
    purchasable: true,
    reason: "",
    basket: false,
    discount: {
      applied: Number.isFinite(discount) ? discount > 0 : false,
      original: Number.isFinite(basePrice)
        ? basePrice
        : Number.isFinite(totalPrice)
          ? totalPrice
          : 0
    },
    description: typeof p.description === "string" ? p.description : "",
    media: Array.isArray(p.media) && p.media.length ? p.media : [{ url: image || "/assets/img/empty.png" }],
    countdownEnds: null
  };
}

function mapTebexCategoriesToStoreCategories(categories) {
  const list = Array.isArray(categories) ? categories : [];
  return list.map((cat) => {
    const c = cat && typeof cat === "object" ? cat : {};
    const id = Number(c.id);
    const slug = typeof c.slug === "string" && c.slug ? c.slug : normalizeSlug(c.name || c.id);
    const displayType = typeof c.display_type === "string" ? c.display_type : "grid";
    const packages = Array.isArray(c.packages) ? c.packages.map(mapTebexPackage) : [];
    const image = typeof c.image === "string" ? c.image : "/assets/img/empty.png";
    return {
      id: Number.isFinite(id) ? id : String(c.id || slug),
      slug,
      name: typeof c.name === "string" ? c.name : "Category",
      image,
      active: false,
      description: typeof c.description === "string" ? c.description : "",
      displayType,
      subcategories: [],
      packages
    };
  });
}

async function fetchTebexJson(url) {
  const resp = await fetch(url, { headers: { Accept: "*/*" } });
  const bodyText = await resp.text();
  if (!resp.ok) {
    throw new Error(`Tebex ${resp.status}: ${bodyText.slice(0, 200)}`);
  }
  return safeJsonParse(bodyText);
}

app.use(async (req, _res, next) => {
  try {
    const previewState = getPreviewState(req);
    req.previewState = previewState;

    if (!previewState.tebexToken) return next();
    if (req.path.startsWith("/admin")) return next();
    if (req.path.startsWith("/assets")) return next();
    if (req.path.startsWith("/uploads")) return next();
    if (req.path.startsWith("/__")) return next();

    const token = previewState.tebexToken;
    const base = `https://headless.tebex.io/api/accounts/${encodeURIComponent(token)}`;
    const [accountResp, catsResp] = await Promise.all([
      fetchTebexJson(base),
      fetchTebexJson(`${base}/categories?includePackages=1`)
    ]);

    const account = accountResp && typeof accountResp === "object" ? accountResp.data : null;
    const categories = catsResp && typeof catsResp === "object" ? catsResp.data : null;

    const storeOverrides = mapTebexAccountToStoreOverrides(account);
    const mappedCategories = mapTebexCategoriesToStoreCategories(categories);

    req.previewState = normalizePreviewState({
      ...previewState,
      store: { ...(previewState.store || {}), ...storeOverrides },
      indexDescription:
        account && typeof account.description === "string" ? account.description : previewState.indexDescription,
      categories: mappedCategories
    });
    next();
  } catch (error) {
    debugLog("tebex_preview_failed", { error: String(error?.message ?? error) });
    next();
  }
});

app.get("/admin/tebex/account", async (req, res) => {
  try {
    const token = String(req.query.token ?? "").trim();
    if (!token) {
      res.status(400).json({ error: "Missing token" });
      return;
    }
    const url = `https://headless.tebex.io/api/accounts/${encodeURIComponent(token)}`;
    const resp = await fetch(url, { headers: { Accept: "*/*" } });
    const text = await resp.text();
    res.status(resp.status).type(resp.headers.get("content-type") || "application/json").send(text);
  } catch (error) {
    res.status(502).json({ error: String(error?.message ?? error) });
  }
});

app.get("/admin/tebex/categories", async (req, res) => {
  try {
    const token = String(req.query.token ?? "").trim();
    if (!token) {
      res.status(400).json({ error: "Missing token" });
      return;
    }
    const url = `https://headless.tebex.io/api/accounts/${encodeURIComponent(token)}/categories?includePackages=1`;
    const resp = await fetch(url, { headers: { Accept: "*/*" } });
    const text = await resp.text();
    res.status(resp.status).type(resp.headers.get("content-type") || "application/json").send(text);
  } catch (error) {
    res.status(502).json({ error: String(error?.message ?? error) });
  }
});

app.post("/admin/preview-state", (req, res) => {
  try {
    const normalized = normalizePreviewState(req.body);
    const id = putPreviewStateInStore(normalized);
    res.status(200).json({ id });
  } catch (error) {
    res.status(500).json({ error: String(error?.message ?? error) });
  }
});

let loadedTemplateFiles = loadTemplates();

app.get("/__templates", (_req, res) => {
  const entries = loadedTemplateFiles
    .map((filePath) => ({
      id: path.basename(filePath),
      path: filePath
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  res.json(entries);
});

app.get("/__reload", (_req, res) => {
  resetTemplateRegistry();
  loadedTemplateFiles = loadTemplates();
  THEME_SCHEMA = buildThemeSchemaIndex();
  res.json({ ok: true, templates: loadedTemplateFiles.length });
});

app.get("/__render/:templateId", async (req, res) => {
  const templateId = req.params.templateId;
  try {
    const context = buildContext({ req, templateId, routeInfo: null });
    const html = await renderTemplate(templateId, context);
    res.status(200).type("html").send(html);
  } catch (error) {
    res
      .status(500)
      .type("text")
      .send(error && error.stack ? error.stack : String(error));
  }
});

function normalizeSlug(input) {
  const raw = String(input ?? "").trim().toLowerCase();
  const cleaned = raw.replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return cleaned || "category";
}

function nextNumericId(items) {
  let max = 0;
  for (const item of items) {
    const n = Number(item?.id);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max + 1;
}

function getAllPackages(categories) {
  return categories.flatMap((c) => (Array.isArray(c?.packages) ? c.packages : []));
}

function renderTwigSync(templateId, ctx) {
  const t = Twig.twig({ ref: templateId });
  const html = t.render(ctx, undefined, false);
  return String(html);
}

function buildModulesHTML(context, inputModules) {
  try {
    const modules = Array.isArray(inputModules) ? inputModules : [];
    let html = "";
    for (const mod of modules) {
      const type = String(mod?.type || "");
      if (type === "html") {
        html += String(mod?.html || "");
        continue;
      }
      if (type === "featuredpackage") {
        const key = String(mod?.package ?? "");
        const categories = context.store.categories || [];
        const all = getAllPackages(categories);
        const pkg = all.find((p) => String(p.id) === key || String(p.identifier) === key);
        if (!pkg) continue;
        const moduleCtx = {
          ...context,
          module: {
            display: true,
            header: String(mod?.header || "Featured"),
            package: { ...pkg, currency: context.basket?.currency || context.store?.currency || "USD" }
          }
        };
        html += renderTwigSync("module.featuredpackage.html", moduleCtx);
        continue;
      }
      if (type === "payments") {
        const payments = Array.isArray(mod?.payments) ? mod.payments : [];
        const moduleCtx = {
          ...context,
          module: {
            header: String(mod?.header || "Recent payments"),
            display: true,
            displayPackage: mod?.displayPackage == null ? true : !!mod.displayPackage,
            displayPrice: mod?.displayPrice == null ? true : !!mod.displayPrice,
            displayTime: mod?.displayTime == null ? true : !!mod.displayTime,
            payments
          }
        };
        html += renderTwigSync("module.payments.html", moduleCtx);
        continue;
      }
      if (type === "topdonator") {
        const ign = String(mod?.ign || "");
        const moduleCtx = {
          ...context,
          module: {
            header: String(mod?.header || "Top donator"),
            display: true,
            donor: ign !== "",
            ign,
            skin: String(mod?.skin || ""),
            total: Number(mod?.total || 0) || 0,
            period: String(mod?.period || "weekly"),
            displayAmount: !!mod?.displayAmount
          }
        };
        html += renderTwigSync("module.topdonator.html", moduleCtx);
        continue;
      }
      if (type === "giftcard") {
        const search = typeof mod?.search === "string" ? mod.search : String(mod?.search || "");
        const giftcard =
          mod?.giftcard === false
            ? false
            : mod?.giftcard && typeof mod.giftcard === "object"
              ? mod.giftcard
              : false;
        const moduleCtx = {
          ...context,
          module: {
            display: true,
            header: String(mod?.header || "Gift card balance")
          },
          search,
          giftcard
        };
        html += renderTwigSync("module.giftcard.html", moduleCtx);
        continue;
      }
      const fileName = `module.${type}.html`;
      const fullPath = path.join(WEBSTORE_DIR, fileName);
      if (!fs.existsSync(fullPath)) continue;
      const moduleCtx = {
        ...context,
        module: (() => {
          const { type: _t, ...rest } = mod || {};
          const display = rest.display == null ? true : !!rest.display;
          return { display, ...rest };
        })()
      };
      try {
        html += renderTwigSync(fileName, moduleCtx);
      } catch {
        continue;
      }
      continue;
    }
    return html;
  } catch (error) {
    debugLog("modules_build_failed", { error: String(error?.message ?? error) });
    return "";
  }
}

app.get("/admin/panel", (req, res) => {
  const themeFolder = req.theme?.themeFolder || DEFAULT_THEME_FOLDER;
  const schema = THEME_SCHEMA[themeFolder] || THEME_SCHEMA[DEFAULT_THEME_FOLDER] || { defaults: {}, meta: {} };
  const schemaMeta = Object.values(schema.meta || {}).sort((a, b) => a.id.localeCompare(b.id));
  const configDefaults = { ...CONFIG_FALLBACKS, ...(schema.defaults || {}) };
  const moduleTypes = (() => {
    try {
      const files = fs.readdirSync(req.theme?.webstoreDir || WEBSTORE_DIR);
      return files
        .filter((f) => /^module\..+\.html$/i.test(f))
        .map((f) => f.slice("module.".length, -".html".length))
        .sort((a, b) => a.localeCompare(b));
    } catch {
      return [];
    }
  })();

  const escapeHtml = (s) =>
    String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");

  const prettyModuleType = (type) => {
    const t = String(type || "");
    const special = {
      featuredpackage: "Featured Package",
      topdonator: "Top Donator",
      communitygoal: "Community Goal",
      serverstatus: "Server Status",
      giftcard: "Gift Card",
      textbox: "Text Box"
    };
    if (special[t]) return special[t];
    return t
      .replace(/[-_]+/g, " ")
      .replace(/\b\w/g, (m) => m.toUpperCase());
  };

  const moduleOptionsHtml = moduleTypes
    .map((t) => `<option value="${escapeHtml(t)}">${escapeHtml(prettyModuleType(t))}</option>`)
    .join("");

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Admin Panel</title>
  <script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4"></script>
  <style>
    :root { color-scheme: dark; }
    body { font-family: system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif; }
    .shadow-soft { box-shadow: 0 10px 30px rgba(0,0,0,.35); }
    .ring-soft { box-shadow: 0 0 0 1px rgba(148,163,184,.12); }
    .select-custom { appearance: none; -webkit-appearance: none; -moz-appearance: none; padding-right: 2.5rem; }
    .dd { position: relative; }
    .dd-btn { display:flex; align-items:center; justify-content:space-between; width:100%; border-radius:0.75rem; padding:0.5rem 0.75rem; background:rgba(255,255,255,.05); color:#fff; box-shadow:0 0 0 1px rgba(148,163,184,.12) inset; }
    .dd-btn:hover { background:rgba(255,255,255,.08); }
    .dd-menu { position:absolute; z-index:50; top:calc(100% + .4rem); left:0; right:0; border-radius:0.75rem; background:#0b1220; box-shadow:0 10px 30px rgba(0,0,0,.35), 0 0 0 1px rgba(148,163,184,.12); max-height:240px; overflow:auto; }
    .dd-item { padding:0.5rem 0.75rem; color:#e2e8f0; cursor:pointer; }
    .dd-item:hover { background:rgba(255,255,255,.08); color:#fff; }
    .bg-grid {
      background-image:
        radial-gradient(circle at 0 0, rgba(99,102,241,.14), transparent 40%),
        radial-gradient(circle at 100% 0, rgba(34,211,238,.12), transparent 45%),
        radial-gradient(circle at 50% 100%, rgba(244,114,182,.10), transparent 42%),
        linear-gradient(to bottom, rgba(2,6,23,.85), rgba(2,6,23,1));
    }
  </style>
</head>
<body class="bg-grid min-h-screen text-slate-200">
  <div id="toastHost" class="fixed bottom-5 right-5 z-50 flex w-[360px] max-w-[calc(100vw-2.5rem)] flex-col gap-2"></div>
  <div class="flex min-h-screen">
    <aside class="w-[270px] shrink-0 border-r border-white/5 bg-slate-950/50 backdrop-blur">
      <div class="px-5 py-5">
        <div class="flex items-center gap-3">
          <div class="h-10 w-10 rounded-xl bg-indigo-600/20 ring-soft grid place-items-center">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
              <path d="M4 13.5V7.8c0-.6.3-1.2.8-1.5l6-3.5c.7-.4 1.7-.4 2.4 0l6 3.5c.5.3.8.9.8 1.5v5.7c0 .6-.3 1.2-.8 1.5l-6 3.5c-.7.4-1.7.4-2.4 0l-6-3.5c-.5-.3-.8-.9-.8-1.5Z" stroke="currentColor" stroke-width="1.6"/>
              <path d="M12 7v10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
              <path d="M7.5 10.2 12 7l4.5 3.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          </div>
          <div class="leading-tight">
            <div class="text-sm font-semibold tracking-wide text-white">Tebex Admin</div>
            <div class="text-xs text-slate-400">Local renderer</div>
          </div>
        </div>
      </div>

      <nav class="px-3 pb-6">
        <a data-nav="store" href="#store" class="nav-link group mt-1 flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm text-slate-300 hover:bg-white/5">
          <span class="h-8 w-8 rounded-lg bg-white/5 grid place-items-center ring-soft">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
              <path d="M4 10h16l-1.6 10.5a2 2 0 0 1-2 1.5H7.6a2 2 0 0 1-2-1.5L4 10Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>
              <path d="M8 10a4 4 0 0 1 8 0" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
            </svg>
          </span>
          <span class="flex-1">Store</span>
        </a>

        <a data-nav="packages" href="#packages" class="nav-link group mt-1 flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm text-slate-300 hover:bg-white/5">
          <span class="h-8 w-8 rounded-lg bg-white/5 grid place-items-center ring-soft">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
              <path d="M4 7h16M4 12h16M4 17h10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
            </svg>
          </span>
          <span class="flex-1">Packages</span>
        </a>

        <a data-nav="homepage" href="#homepage" class="nav-link group mt-1 flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm text-slate-300 hover:bg-white/5">
          <span class="h-8 w-8 rounded-lg bg-white/5 grid place-items-center ring-soft">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
              <path d="M4 10.5 12 4l8 6.5V20a2 2 0 0 1-2 2h-4v-6H10v6H6a2 2 0 0 1-2-2v-9.5Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>
            </svg>
          </span>
          <span class="flex-1">Homepage</span>
        </a>

        <a data-nav="modules" href="#modules" class="nav-link group mt-1 flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm text-slate-300 hover:bg-white/5">
          <span class="h-8 w-8 rounded-lg bg-white/5 grid place-items-center ring-soft">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
              <path d="M4 6h16M4 12h16M4 18h12" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
            </svg>
          </span>
          <span class="flex-1">Sidebar Modules</span>
        </a>

        <a data-nav="theme" href="#theme" class="nav-link group mt-1 flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm text-slate-300 hover:bg-white/5">
          <span class="h-8 w-8 rounded-lg bg-white/5 grid place-items-center ring-soft">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
              <path d="M12 3a9 9 0 1 0 9 9h-9V3Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>
              <path d="M12 3v9h9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
            </svg>
          </span>
          <span class="flex-1">Theme</span>
        </a>

        <div class="mt-6 px-3">
          <div class="rounded-xl bg-white/5 p-3 ring-soft">
            <div class="text-xs text-slate-400">State</div>
            <div id="stateBadge" class="mt-1 text-sm font-medium text-white">Browser only</div>
            <div class="mt-3 flex gap-2">
              <button id="btnPreview" class="flex-1 rounded-lg bg-indigo-600 px-3 py-2 text-xs font-medium text-white hover:bg-indigo-500">Preview</button>
              <button id="btnReset" class="rounded-lg bg-white/10 px-3 py-2 text-xs font-medium text-white hover:bg-white/15">Reset</button>
            </div>
          </div>
        </div>
      </nav>
    </aside>

    <main class="flex-1">
      <header class="sticky top-0 z-20 border-b border-white/5 bg-slate-950/35 backdrop-blur">
        <div class="px-6 py-4">
          <div class="flex items-center gap-4">
            <div class="flex-1">
              <div class="text-sm text-slate-400">Admin</div>
              <div id="pageTitle" class="text-xl font-semibold text-white">Store</div>
            </div>
            <div class="hidden md:block w-[340px]">
              <div class="flex items-center gap-2 rounded-xl bg-white/5 px-3 py-2 ring-soft">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" class="text-slate-400">
                  <path d="M10.5 18a7.5 7.5 0 1 1 0-15 7.5 7.5 0 0 1 0 15Z" stroke="currentColor" stroke-width="1.6"/>
                  <path d="M21 21l-4.2-4.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
                </svg>
                <input id="searchInput" class="w-full bg-transparent text-sm text-white placeholder:text-slate-500 outline-none" placeholder="Search settings…" />
              </div>
            </div>
            <button id="btnSave" class="rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500">Save</button>
          </div>
        </div>
      </header>

      <div class="px-6 py-6">
        <section id="view-store" class="view">
          <div class="grid grid-cols-1 gap-5 xl:grid-cols-2">
            <div class="rounded-2xl bg-white/5 p-5 ring-soft shadow-soft">
              <div class="flex items-center justify-between">
                <div>
                  <div class="text-sm font-semibold text-white">Store</div>
                  <div class="text-xs text-slate-400">Applied via browser cookie</div>
                </div>
              </div>
              <div class="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
                <div>
                  <div class="text-xs text-slate-400">Store name</div>
                  <input id="storeName" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none placeholder:text-slate-500" placeholder="My Store" />
                </div>
                <div>
                  <div class="text-xs text-slate-400">Currency</div>
                  <input id="storeCurrency" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none placeholder:text-slate-500" placeholder="USD" />
                </div>
                <div class="md:col-span-2">
                  <div class="text-xs text-slate-400">Logo URL</div>
                  <input id="storeLogo" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none placeholder:text-slate-500" placeholder="https://..." />
                </div>
                <div class="md:col-span-2">
                  <div class="text-xs text-slate-400">Favicon URL</div>
                  <input id="storeFavicon" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none placeholder:text-slate-500" placeholder="https://..." />
                </div>
              </div>

              <div class="mt-6 border-t border-white/5 pt-5">
                <div class="flex items-center justify-between">
                  <div>
                    <div class="text-sm font-semibold text-white">Tebex integration</div>
                    <div class="text-xs text-slate-400">Import store + categories via webstore id</div>
                  </div>
                  <div id="tebexStatus" class="text-xs text-slate-400"></div>
                </div>

                <div class="mt-4">
                  <div class="text-xs text-slate-400">Webstore ID</div>
                  <input id="tebexToken" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none placeholder:text-slate-500" placeholder="1" />
                </div>

                <div class="mt-4 flex flex-wrap gap-2">
                  <button id="btnTebexConnect" class="rounded-xl bg-white/10 px-4 py-2 text-sm font-medium text-white hover:bg-white/15">Connect</button>
                  <button id="btnTebexImportCategories" class="rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500">Import categories</button>
                </div>

                <div id="tebexInfo" class="mt-4 hidden rounded-2xl bg-slate-950/40 p-4 text-sm text-slate-200 ring-soft"></div>
              </div>
            </div>

            <div class="rounded-2xl bg-white/5 p-5 ring-soft shadow-soft">
              <div class="text-sm font-semibold text-white">Preview</div>
              <div class="mt-4 rounded-2xl bg-slate-950/40 p-5 ring-soft">
                <div class="flex items-center gap-3">
                  <div id="previewLogoWrap" class="h-12 w-12 rounded-xl bg-white/5 ring-soft grid place-items-center overflow-hidden"></div>
                  <div class="leading-tight">
                    <div id="previewStoreName" class="text-sm font-semibold text-white">Tebex Store</div>
                    <div class="text-xs text-slate-400">Logo + name from your browser</div>
                  </div>
                </div>
                <div class="mt-4 flex gap-2">
                  <a href="/" class="rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500">Open store</a>
                  <a href="/__reload" class="rounded-xl bg-white/10 px-4 py-2 text-sm font-medium text-white hover:bg-white/15">Reload templates</a>
                </div>
              </div>
            </div>
          </div>
        </section>

        <section id="view-homepage" class="view hidden">
          <div class="rounded-2xl bg-white/5 p-5 ring-soft shadow-soft">
            <div class="flex items-center justify-between">
              <div>
                <div class="text-sm font-semibold text-white">Homepage</div>
                <div class="text-xs text-slate-400">Index description (HTML allowed)</div>
              </div>
            </div>
            <textarea id="indexDescription" class="mt-4 h-[220px] w-full rounded-2xl bg-slate-950/40 px-4 py-3 text-sm text-white ring-soft outline-none placeholder:text-slate-500" placeholder="<p>Welcome…</p>"></textarea>
          </div>
        </section>

        <section id="view-packages" class="view hidden">
          <div class="grid grid-cols-1 gap-5 xl:grid-cols-2">
            <div class="rounded-2xl bg-white/5 p-5 ring-soft shadow-soft">
              <div class="flex items-center justify-between">
                <div>
                  <div class="text-sm font-semibold text-white">Categories</div>
                  <div class="text-xs text-slate-400">Create, edit, delete categories</div>
                </div>
                <button id="btnAddCategory" class="rounded-xl bg-white/10 px-3 py-2 text-xs font-medium text-white hover:bg-white/15">New</button>
              </div>
              <div id="categoriesList" class="mt-4 space-y-2"></div>
            </div>
            <div class="rounded-2xl bg-white/5 p-5 ring-soft shadow-soft">
              <div class="flex items-center justify-between">
                <div>
                  <div id="packagesHeader" class="text-sm font-semibold text-white">Packages</div>
                  <div class="text-xs text-slate-400">Create, edit, delete packages in selected category</div>
                </div>
                <button id="btnAddPackage" class="rounded-xl bg-white/10 px-3 py-2 text-xs font-medium text-white hover:bg-white/15">New</button>
              </div>
              <div id="packagesList" class="mt-4 space-y-2"></div>
            </div>
          </div>
        </section>

        <section id="view-modules" class="view hidden">
          <div class="grid grid-cols-1 gap-5 xl:grid-cols-2">
            <div class="rounded-2xl bg-white/5 p-5 ring-soft shadow-soft">
              <div class="flex items-center justify-between">
                <div>
                  <div class="text-sm font-semibold text-white">Add module</div>
                  <div class="text-xs text-slate-400">Rendered into {{ modules|raw }}</div>
                </div>
              </div>

              <div class="mt-4">
                <div class="text-xs text-slate-400">Module type</div>
                <div id="moduleTypeDropdown" class="mt-2"></div>
                <input id="moduleType" type="hidden" />
              </div>

              <div id="moduleFormWrap" class="mt-4"></div>
            </div>

            <div class="rounded-2xl bg-white/5 p-5 ring-soft shadow-soft">
              <div class="flex items-center justify-between">
                <div>
                  <div class="text-sm font-semibold text-white">Current modules</div>
                  <div id="modulesCount" class="text-xs text-slate-400">0</div>
                </div>
                <button id="btnClearModules" class="rounded-xl bg-white/10 px-3 py-2 text-xs font-medium text-white hover:bg-white/15">Clear</button>
              </div>
              <div id="modulesList" class="mt-4 space-y-3"></div>
            </div>
          </div>
        </section>

        <section id="view-theme" class="view hidden">
          <div class="rounded-2xl bg-white/5 p-5 ring-soft shadow-soft">
            <div class="flex items-center justify-between">
              <div>
                <div class="text-sm font-semibold text-white">Theme config</div>
                <div class="text-xs text-slate-400">Overrides schema defaults (browser cookie)</div>
              </div>
            </div>
            <div class="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-2">
              <div class="rounded-2xl bg-slate-950/40 p-4 ring-soft">
                <div class="text-xs text-slate-400">Search</div>
                <input id="configSearch" class="mt-2 w-full rounded-xl bg-white/5 px-3 py-2 text-sm text-white ring-soft outline-none placeholder:text-slate-500" placeholder="primary-colour" />
              </div>
              <div class="rounded-2xl bg-slate-950/40 p-4 ring-soft">
                <div class="text-xs text-slate-400">Quick actions</div>
                <div class="mt-3 flex flex-wrap gap-2">
                  <button id="btnResetTheme" class="rounded-xl bg-white/10 px-3 py-2 text-xs font-medium text-white hover:bg-white/15">Reset theme overrides</button>
                </div>
              </div>
            </div>

            <div id="configForm" class="mt-5 grid grid-cols-1 gap-4 xl:grid-cols-2"></div>
          </div>
        </section>
      </div>
    </main>
  </div>

  <script>
    const STORAGE_KEY = 'tebex_preview_state_v1'
    const COOKIE_KEY = ${JSON.stringify(PREVIEW_STATE_COOKIE)}
    const COOKIE_ID_KEY = ${JSON.stringify(PREVIEW_STATE_ID_COOKIE)}
    const SCHEMA_META = ${JSON.stringify(schemaMeta)}
    const CONFIG_DEFAULTS = ${JSON.stringify(configDefaults)}

    function toast(text, kind) {
      const host = document.getElementById('toastHost')
      const el = document.createElement('div')
      el.className = 'rounded-2xl bg-slate-950/80 px-4 py-3 text-sm ring-soft shadow-soft backdrop-blur'
      el.textContent = String(text || '')

      el.classList.toggle('text-emerald-300', kind === 'ok')
      el.classList.toggle('text-rose-300', kind === 'err')
      el.classList.toggle('text-slate-200', !kind)

      host.appendChild(el)
      window.setTimeout(() => {
        el.style.opacity = '0'
        el.style.transform = 'translateY(6px)'
        el.style.transition = 'opacity 200ms ease, transform 200ms ease'
      }, 2400)
      window.setTimeout(() => el.remove(), 2700)
    }

    function safeJsonParse(text) {
      try { return JSON.parse(text) } catch { return null }
    }

    function createDropdown({ mount, items, value, onChange }) {
      const root = document.createElement('div')
      root.className = 'dd'
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'dd-btn'
      const label = document.createElement('span')
      label.textContent = ''
      const icon = document.createElement('span')
      icon.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M7 10l5 5 5-5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>'
      btn.appendChild(label)
      btn.appendChild(icon)
      const menu = document.createElement('div')
      menu.className = 'dd-menu hidden'
      root.appendChild(btn)
      root.appendChild(menu)

      let open = false
      function setOpen(v) {
        open = !!v
        menu.classList.toggle('hidden', !open)
      }
      function setValue(v) {
        const found = items.find(i => String(i.value) === String(v)) || items[0]
        value = found ? found.value : (items[0] && items[0].value)
        label.textContent = (found && found.label) || String(value || '')
      }
      function choose(v) {
        setValue(v)
        setOpen(false)
        if (typeof onChange === 'function') onChange(value)
      }
      btn.addEventListener('click', () => setOpen(!open))
      document.addEventListener('click', (e) => {
        if (!root.contains(e.target)) setOpen(false)
      })
      menu.innerHTML = ''
      items.forEach(i => {
        const it = document.createElement('div')
        it.className = 'dd-item'
        it.textContent = i.label
        it.addEventListener('click', () => choose(i.value))
        menu.appendChild(it)
      })
      setValue(value)
      mount.innerHTML = ''
      mount.appendChild(root)
      return { root, setValue, setOpen }
    }

    function normalizeSlug(text) {
      return String(text || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
    }

    function mapTebexPackageClient(p) {
      p = p && typeof p === 'object' ? p : {}
      const id = Number(p.id)
      const basePrice = Number(p.base_price)
      const totalPrice = Number(p.total_price)
      const discount = Number(p.discount)
      let image = ''
      if (typeof p.image === 'string') image = p.image
      else if (p.image && typeof p.image === 'object' && typeof p.image.url === 'string') image = p.image.url
      return {
        id: Number.isFinite(id) ? id : String(p.id || ''),
        identifier: String(p.identifier || p.id || ''),
        name: typeof p.name === 'string' ? p.name : 'Package',
        type: typeof p.type === 'string' ? p.type : 'single',
        price: Number.isFinite(totalPrice) ? totalPrice : Number.isFinite(basePrice) ? basePrice : 0,
        customPrice: false,
        purchasable: true,
        reason: '',
        basket: false,
        discount: {
          applied: Number.isFinite(discount) ? discount > 0 : false,
          original: Number.isFinite(basePrice) ? basePrice : Number.isFinite(totalPrice) ? totalPrice : 0
        },
        description: typeof p.description === 'string' ? p.description : '',
        media: Array.isArray(p.media) && p.media.length ? p.media : [{ url: image || '/assets/img/empty.png' }],
        countdownEnds: null
      }
    }

    function mapTebexCategoriesClient(categories) {
      const list = Array.isArray(categories) ? categories : []
      return list.map(c => {
        c = c && typeof c === 'object' ? c : {}
        const id = Number(c.id)
        const slug = (typeof c.slug === 'string' && c.slug) ? c.slug : normalizeSlug(c.name || c.id)
        const displayType = typeof c.display_type === 'string' ? c.display_type : 'grid'
        const packages = Array.isArray(c.packages) ? c.packages.map(mapTebexPackageClient) : []
        const image = typeof c.image === 'string' ? c.image : '/assets/img/empty.png'
        return {
          id: Number.isFinite(id) ? id : String(c.id || slug),
          slug,
          name: typeof c.name === 'string' ? c.name : 'Category',
          image,
          active: false,
          description: typeof c.description === 'string' ? c.description : '',
          displayType,
          subcategories: [],
          packages
        }
      })
    }

    function wrapSelect(select) {
      if (!select || select.tagName !== 'SELECT') return select
      const parent = select.parentElement
      if (parent && parent.classList && parent.classList.contains('select-wrap')) return parent

      const wrap = document.createElement('div')
      wrap.className = 'select-wrap relative'
      if (select.parentNode) {
        select.parentNode.insertBefore(wrap, select)
        wrap.appendChild(select)
      } else {
        wrap.appendChild(select)
      }

      const icon = document.createElement('div')
      icon.className = 'pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-slate-400'
      icon.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M7 10l5 5 5-5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>'
      wrap.appendChild(icon)
      return wrap
    }

    function encodeStateToCookie(state) {
      const compact = {
        configOverrides: state.configOverrides || {},
        store: state.store || {},
        categories: Array.isArray(state.categories) ? state.categories : null,
        indexDescription: state.indexDescription || null,
        sidebarModules: state.sidebarModules || [],
        tebexToken: state.tebexToken || ''
      }
      const json = JSON.stringify(compact)
      const b64 = btoa(unescape(encodeURIComponent(json)))
      return b64.replace(/=+$/g,'').replace(/\\+/g,'-').replace(/\\//g,'_')
    }

    function decodeStateFromCookie(value) {
      if (!value) return null
      try {
        const b64 = value.replace(/-/g,'+').replace(/_/g,'/')
        const json = decodeURIComponent(escape(atob(b64)))
        return safeJsonParse(json)
      } catch {
        return null
      }
    }

    function getCookie(name) {
      const parts = document.cookie.split(';').map(s => s.trim()).filter(Boolean)
      for (const part of parts) {
        const idx = part.indexOf('=')
        if (idx === -1) continue
        const k = part.slice(0, idx)
        const v = part.slice(idx + 1)
        if (k === name) return v
      }
      return null
    }

    function setCookie(name, value) {
      document.cookie = name + '=' + value + '; Path=/; Max-Age=31536000; SameSite=Lax'
    }

    function deleteCookie(name) {
      document.cookie = name + '=; Path=/; Max-Age=0; SameSite=Lax'
    }

    function updateStateBadge() {
      const applied = !!getCookie(COOKIE_KEY) || !!getCookie(COOKIE_ID_KEY)
      document.getElementById('stateBadge').textContent = applied ? 'Applied to store' : 'Browser only'
    }

    function defaultState() {
      return {
        configOverrides: {},
        store: {},
        categories: null,
        indexDescription: '',
        sidebarModules: [],
        tebexToken: ''
      }
    }

    function normalizeState(input) {
      const base = defaultState()
      const obj = input && typeof input === 'object' ? input : {}
      const configOverrides = obj.configOverrides && typeof obj.configOverrides === 'object' ? obj.configOverrides : {}
      const store = obj.store && typeof obj.store === 'object' ? obj.store : {}
      const categories = Array.isArray(obj.categories) ? obj.categories : null
      const sidebarModules = Array.isArray(obj.sidebarModules) ? obj.sidebarModules : []
      return {
        ...base,
        configOverrides: Object.fromEntries(Object.entries(configOverrides).map(([k,v]) => [String(k), v == null ? '' : String(v)])),
        store: { ...store },
        categories,
        indexDescription: typeof obj.indexDescription === 'string' ? obj.indexDescription : '',
        sidebarModules: sidebarModules.map(m => m && typeof m === 'object' ? m : null).filter(Boolean),
        tebexToken: typeof obj.tebexToken === 'string' ? obj.tebexToken.trim() : ''
      }
    }

    function loadState() {
      const fromCookie = decodeStateFromCookie(getCookie(COOKIE_KEY))
      const fromStorage = safeJsonParse(localStorage.getItem(STORAGE_KEY) || '')
      const raw = fromStorage || fromCookie || null
      return normalizeState(raw)
    }

    function saveState(state) {
      const normalized = normalizeState(state)
      localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized))
      const encoded = encodeStateToCookie(normalized)
      if (encoded.length > 3600) {
        deleteCookie(COOKIE_KEY)
        ;(async () => {
          try {
            const resp = await fetch('/admin/preview-state', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(normalized)
            })
            const data = safeJsonParse(await resp.text())
            const id = data && typeof data.id === 'string' ? data.id : ''
            if (!resp.ok || !id) throw new Error((data && data.error) || 'Failed to apply state')
            setCookie(COOKIE_ID_KEY, id)
            updateStateBadge()
            toast('Applied to store', 'ok')
          } catch (e) {
            toast('State too large; saved locally only', 'err')
          }
        })()
        return normalized
      }
      deleteCookie(COOKIE_ID_KEY)
      setCookie(COOKIE_KEY, encoded)
      return normalized
    }

    let state = loadState()
    let saveTimer = null

    function queueSave() {
      window.clearTimeout(saveTimer)
      saveTimer = window.setTimeout(() => {
        state = saveState(state)
        updateStateBadge()
      }, 200)
    }

    function setActiveView(view) {
      document.querySelectorAll('.view').forEach(v => v.classList.add('hidden'))
      const el = document.getElementById('view-' + view)
      if (el) el.classList.remove('hidden')
      document.querySelectorAll('.nav-link').forEach(a => {
        const isActive = a.getAttribute('data-nav') === view
        a.classList.toggle('bg-white/10', isActive)
        a.classList.toggle('text-white', isActive)
        a.classList.toggle('text-slate-300', !isActive)
      })
      const titleMap = { store: 'Store', packages: 'Packages', homepage: 'Homepage', modules: 'Sidebar Modules', theme: 'Theme' }
      document.getElementById('pageTitle').textContent = titleMap[view] || 'Admin'
    }

    function routeFromHash() {
      const hash = (location.hash || '#store').replace('#','')
      return ['store','packages','homepage','modules','theme'].includes(hash) ? hash : 'store'
    }

    function renderStore() {
      const name = (state.store && state.store.name) ? String(state.store.name) : ''
      const logo = (state.store && state.store.logo) ? String(state.store.logo) : ''
      const favicon = (state.store && state.store.favicon) ? String(state.store.favicon) : ''
      const currency = (state.store && state.store.currency) ? String(state.store.currency) : ''
      const token = state.tebexToken ? String(state.tebexToken) : ''

      document.getElementById('storeName').value = name
      document.getElementById('storeLogo').value = logo
      document.getElementById('storeFavicon').value = favicon
      document.getElementById('storeCurrency').value = currency
      document.getElementById('tebexToken').value = token
      document.getElementById('tebexStatus').textContent = token ? ('Connected (' + token + ')') : 'Not connected'

      document.getElementById('previewStoreName').textContent = name || 'Tebex Store'
      const wrap = document.getElementById('previewLogoWrap')
      wrap.innerHTML = ''
      if (logo) {
        const img = document.createElement('img')
        img.src = logo
        img.className = 'h-full w-full object-cover'
        wrap.appendChild(img)
      } else {
        wrap.innerHTML = '<span class="text-xs text-slate-400">Logo</span>'
      }
    }

    function renderHomepage() {
      document.getElementById('indexDescription').value = state.indexDescription || ''
    }

    let selectedCategoryId = null

    function nextId(items) {
      let max = 0
      ;(Array.isArray(items) ? items : []).forEach(it => {
        const n = Number(it && it.id)
        if (Number.isFinite(n) && n > max) max = n
      })
      return max + 1
    }

    function getCategoriesState() {
      return Array.isArray(state.categories) ? state.categories : []
    }

    function setCategoriesState(cats) {
      state.categories = Array.isArray(cats) ? cats : null
      queueSave()
    }

    function renderPackages() {
      const cats = getCategoriesState()
      const listEl = document.getElementById('categoriesList')
      const pkListEl = document.getElementById('packagesList')
      const headerEl = document.getElementById('packagesHeader')
      listEl.innerHTML = ''
      pkListEl.innerHTML = ''

      if (!cats.length) {
        headerEl.textContent = 'Packages'
      }
      if (!selectedCategoryId && cats.length) {
        selectedCategoryId = cats[0].id
      }
      const selected = cats.find(c => String(c.id) === String(selectedCategoryId)) || null
      headerEl.textContent = selected ? ('Packages · ' + (selected.name || ('#' + selected.id))) : 'Packages'

      cats.forEach(cat => {
        const row = document.createElement('div')
        row.className = 'flex items-center justify-between rounded-xl bg-slate-950/40 p-3 ring-soft'
        const left = document.createElement('div')
        left.innerHTML = '<div class="text-sm text-white"></div><div class="text-xs text-slate-400"></div>'
        left.querySelector('div.text-sm').textContent = cat.name || ('Category ' + cat.id)
        left.querySelector('div.text-xs').textContent = cat.slug || ''
        const right = document.createElement('div')
        right.className = 'flex items-center gap-2'
        const selectBtn = document.createElement('button')
        selectBtn.className = 'rounded-lg px-2 py-1 text-xs ' + (String(cat.id) === String(selectedCategoryId) ? 'bg-indigo-600 text-white' : 'bg-white/10 text-white hover:bg-white/15')
        selectBtn.textContent = 'Select'
        selectBtn.addEventListener('click', () => { selectedCategoryId = cat.id; renderPackages() })
        const editBtn = document.createElement('button')
        editBtn.className = 'rounded-lg bg-white/10 px-2 py-1 text-xs text-white hover:bg-white/15'
        editBtn.textContent = 'Edit'
        editBtn.addEventListener('click', () => {
          const name = prompt('Category name', cat.name || '') || ''
          const slug = prompt('Slug', cat.slug || '') || ''
          cat.name = name
          cat.slug = slug
          setCategoriesState(cats)
          toast('Category updated', 'ok')
          renderPackages()
        })
        const delBtn = document.createElement('button')
        delBtn.className = 'rounded-lg bg-rose-500/20 px-2 py-1 text-xs text-rose-200 hover:bg-rose-500/30'
        delBtn.textContent = 'Delete'
        delBtn.addEventListener('click', () => {
          if (!confirm('Delete category?')) return
          const idx = cats.findIndex(c => String(c.id) === String(cat.id))
          if (idx !== -1) cats.splice(idx, 1)
          if (String(selectedCategoryId) === String(cat.id)) selectedCategoryId = null
          setCategoriesState(cats)
          toast('Category deleted', 'ok')
          renderPackages()
        })
        right.appendChild(selectBtn)
        right.appendChild(editBtn)
        right.appendChild(delBtn)
        row.appendChild(left)
        row.appendChild(right)
        listEl.appendChild(row)
      })

      if (selected) {
        const pkgs = Array.isArray(selected.packages) ? selected.packages : []
        pkgs.forEach(pkg => {
          const row = document.createElement('div')
          row.className = 'flex items-center justify-between rounded-xl bg-slate-950/40 p-3 ring-soft'
          const left = document.createElement('div')
          left.innerHTML = '<div class="text-sm text-white"></div><div class="text-xs text-slate-400"></div>'
          left.querySelector('div.text-sm').textContent = pkg.name || ('Package ' + pkg.id)
          const subBits = []
          if (pkg.identifier) subBits.push(String(pkg.identifier))
          if (Number.isFinite(Number(pkg.price))) subBits.push('$' + Number(pkg.price))
          left.querySelector('div.text-xs').textContent = subBits.join(' · ')
          const right = document.createElement('div')
          right.className = 'flex items-center gap-2'
          const editBtn = document.createElement('button')
          editBtn.className = 'rounded-lg bg-white/10 px-2 py-1 text-xs text-white hover:bg-white/15'
          editBtn.textContent = 'Edit'
          editBtn.addEventListener('click', () => {
            const name = prompt('Package name', pkg.name || '') || ''
            const identifier = prompt('Identifier (slug)', pkg.identifier || '') || ''
            const price = Number(prompt('Price', String(pkg.price ?? 0)) || '0') || 0
            pkg.name = name
            pkg.identifier = identifier
            pkg.price = price
            pkg.type = pkg.type || 'single'
            setCategoriesState(cats)
            toast('Package updated', 'ok')
            renderPackages()
          })
          const delBtn = document.createElement('button')
          delBtn.className = 'rounded-lg bg-rose-500/20 px-2 py-1 text-xs text-rose-200 hover:bg-rose-500/30'
          delBtn.textContent = 'Delete'
          delBtn.addEventListener('click', () => {
            if (!confirm('Delete package?')) return
            const idx = pkgs.findIndex(p => String(p.id) === String(pkg.id))
            if (idx !== -1) pkgs.splice(idx, 1)
            selected.packages = pkgs
            setCategoriesState(cats)
            toast('Package deleted', 'ok')
            renderPackages()
          })
          right.appendChild(editBtn)
          right.appendChild(delBtn)
          row.appendChild(left)
          row.appendChild(right)
          pkListEl.appendChild(row)
        })
      }

      const addCatBtn = document.getElementById('btnAddCategory')
      addCatBtn.onclick = () => {
        const name = prompt('Category name', '') || ''
        if (!name.trim()) { toast('Name required', 'err'); return }
        const slug = prompt('Slug', name.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'')) || ''
        const id = nextId(cats)
        cats.push({
          id,
          slug: slug || String(id),
          name,
          image: '/assets/img/empty.png',
          active: false,
          description: '',
          displayType: 'grid',
          subcategories: [],
          packages: []
        })
        selectedCategoryId = id
        setCategoriesState(cats)
        toast('Category created', 'ok')
        renderPackages()
      }

      const addPkgBtn = document.getElementById('btnAddPackage')
      addPkgBtn.onclick = () => {
        const cat = cats.find(c => String(c.id) === String(selectedCategoryId))
        if (!cat) { toast('Select a category first', 'err'); return }
        cat.packages = Array.isArray(cat.packages) ? cat.packages : []
        const name = prompt('Package name', '') || ''
        if (!name.trim()) { toast('Name required', 'err'); return }
        const identifier = prompt('Identifier (slug)', name.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'')) || ''
        const price = Number(prompt('Price', '0') || '0') || 0
        const id = nextId(cat.packages)
        cat.packages.push({
          id,
          identifier: identifier || String(id),
          name,
          type: 'single',
          price,
          customPrice: false,
          purchasable: true,
          reason: '',
          basket: false,
          discount: { applied: false, original: 0 },
          description: '',
          media: [],
          countdownEnds: null
        })
        setCategoriesState(cats)
        toast('Package created', 'ok')
        renderPackages()
      }
    }

    async function fetchAdminJson(url) {
      const resp = await fetch(url, { headers: { Accept: '*/*' } })
      const text = await resp.text()
      const parsed = safeJsonParse(text)
      if (!resp.ok) {
        const msg = parsed && typeof parsed.error === 'string' ? parsed.error : (text || String(resp.status))
        throw new Error(msg)
      }
      return parsed
    }

    function setTebexInfo(text) {
      const el = document.getElementById('tebexInfo')
      if (!text) {
        el.classList.add('hidden')
        el.textContent = ''
        return
      }
      el.classList.remove('hidden')
      el.textContent = String(text)
    }

    function moduleFormFeatured() {
      const el = document.createElement('div')
      el.innerHTML = \`
        <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div>
            <div class="text-xs text-slate-400">Header</div>
            <input name="header" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="Featured" />
          </div>
          <div>
            <div class="text-xs text-slate-400">Package</div>
            <div data-pkg-dd class="mt-2"></div>
            <input type="hidden" name="package" value="" />
            <input data-pkg-manual name="packageManual" class="mt-2 hidden w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="starter" />
            <div data-pkg-hint class="mt-2 hidden text-xs text-slate-400"></div>
          </div>
        </div>
        <button data-add class="mt-4 w-full rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500">Add Featured Package</button>
      \`
      const pkgHidden = el.querySelector('input[name="package"]')
      const pkgManual = el.querySelector('[data-pkg-manual]')
      const pkgHint = el.querySelector('[data-pkg-hint]')

      const categories = Array.isArray(state.categories) ? state.categories : []
      const items = [{ value: '', label: 'Select a package…' }]
      categories.forEach(cat => {
        const catName = (cat && typeof cat === 'object' && typeof cat.name === 'string') ? cat.name : ''
        const pkgs = Array.isArray(cat && cat.packages) ? cat.packages : []
        pkgs.forEach(p => {
          const key = (p && typeof p === 'object' && (p.identifier || p.id)) ? String(p.identifier || p.id) : ''
          if (!key) return
          const name = (p && typeof p === 'object' && typeof p.name === 'string') ? p.name : key
          const price = (p && typeof p === 'object' && p.price != null && p.price !== '') ? String(p.price) : ''
          const parts = [name]
          if (catName) parts.push(catName)
          if (price) parts.push(price)
          items.push({ value: key, label: parts.join(' · ') })
        })
      })

      if (items.length > 1) {
        pkgHint.classList.remove('hidden')
        pkgHint.textContent = 'This saves a package key (id/identifier) and resolves the full object automatically.'
        createDropdown({
          mount: el.querySelector('[data-pkg-dd]'),
          items,
          value: '',
          onChange: (val) => { pkgHidden.value = String(val || '') }
        })
      } else {
        pkgManual.classList.remove('hidden')
        pkgHint.classList.remove('hidden')
        pkgHint.textContent = 'No packages found. Import or create packages first, or enter an id/identifier.'
      }

      el.querySelector('[data-add]').addEventListener('click', () => {
        const header = el.querySelector('input[name="header"]').value || 'Featured'
        const pkg = (pkgHidden.value || pkgManual.value || '').trim()
        if (!pkg) { toast('Missing package', 'err'); return }
        state.sidebarModules.push({ type: 'featuredpackage', header: header, package: pkg })
        queueSave()
        toast('Module added', 'ok')
        renderModules()
      })
      return el
    }

    function moduleFormPayments() {
      const el = document.createElement('div')
      el.innerHTML = \`
        <div>
          <div class="text-xs text-slate-400">Header</div>
          <input name="header" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="Recent payments" />
        </div>

        <div class="mt-4 grid grid-cols-1 gap-4 md:grid-cols-3">
          <label class="flex items-center gap-2 text-sm text-slate-300">
            <input name="displayPackage" type="checkbox" class="h-4 w-4 rounded bg-slate-950/40 ring-soft" checked />
            Display package
          </label>
          <label class="flex items-center gap-2 text-sm text-slate-300">
            <input name="displayPrice" type="checkbox" class="h-4 w-4 rounded bg-slate-950/40 ring-soft" checked />
            Display price
          </label>
          <label class="flex items-center gap-2 text-sm text-slate-300">
            <input name="displayTime" type="checkbox" class="h-4 w-4 rounded bg-slate-950/40 ring-soft" checked />
            Display time
          </label>
        </div>

        <div class="mt-4">
          <div class="flex items-center justify-between">
            <div>
              <div class="text-xs text-slate-400">Payments</div>
              <div class="text-xs text-slate-500">Add a few sample payments for preview</div>
            </div>
            <button type="button" data-add-row class="rounded-xl bg-white/10 px-3 py-2 text-xs font-medium text-white hover:bg-white/15">Add payment</button>
          </div>
          <div data-rows class="mt-3 space-y-3"></div>
        </div>

        <button data-add class="mt-4 w-full rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500">Add Recent Payments</button>
      \`
      const rowsHost = el.querySelector('[data-rows]')

      function createRow(data) {
        const row = document.createElement('div')
        row.className = 'rounded-2xl bg-slate-950/40 p-4 ring-soft'
        row.innerHTML = \`
          <div class="flex items-center justify-between">
            <div class="text-sm font-medium text-white">Payment</div>
            <button type="button" data-remove class="rounded-lg bg-rose-500/20 px-2 py-1 text-xs text-rose-200 hover:bg-rose-500/30">Remove</button>
          </div>
          <div class="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
            <div>
              <div class="text-xs text-slate-400">Username (IGN)</div>
              <input name="ign" class="mt-2 w-full rounded-xl bg-white/5 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="Steve" />
            </div>
            <div>
              <div class="text-xs text-slate-400">Skin URL</div>
              <input name="skin" class="mt-2 w-full rounded-xl bg-white/5 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="https://..." />
            </div>
            <div>
              <div class="text-xs text-slate-400">Package name</div>
              <input name="name" class="mt-2 w-full rounded-xl bg-white/5 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="VIP Rank" />
            </div>
            <div>
              <div class="text-xs text-slate-400">Price</div>
              <input name="price" type="number" step="0.01" class="mt-2 w-full rounded-xl bg-white/5 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="15" />
            </div>
            <div class="md:col-span-2">
              <div class="text-xs text-slate-400">Time</div>
              <input name="time" class="mt-2 w-full rounded-xl bg-white/5 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="Just now" />
            </div>
          </div>
        \`
        row.querySelector('[data-remove]').addEventListener('click', () => row.remove())
        const ign = row.querySelector('input[name="ign"]')
        const skin = row.querySelector('input[name="skin"]')
        const name = row.querySelector('input[name="name"]')
        const price = row.querySelector('input[name="price"]')
        const time = row.querySelector('input[name="time"]')
        if (data && typeof data === 'object') {
          if (data.ign) ign.value = String(data.ign)
          if (data.skin) skin.value = String(data.skin)
          if (data.name) name.value = String(data.name)
          if (data.price != null) price.value = String(data.price)
          if (data.time) time.value = String(data.time)
        }
        return row
      }

      function addRow(data) {
        rowsHost.appendChild(createRow(data))
      }

      addRow({ ign: 'Steve', name: 'VIP Rank', price: 15, time: 'Just now', skin: 'https://mc-heads.net/avatar/Steve/64' })
      addRow({ ign: 'Alex', name: 'Starter', price: 5, time: '2 minutes ago', skin: 'https://mc-heads.net/avatar/Alex/64' })

      el.querySelector('[data-add-row]').addEventListener('click', () => addRow(null))

      el.querySelector('[data-add]').addEventListener('click', () => {
        const header = el.querySelector('input[name="header"]').value || 'Recent payments'
        const displayPackage = !!el.querySelector('input[name="displayPackage"]').checked
        const displayPrice = !!el.querySelector('input[name="displayPrice"]').checked
        const displayTime = !!el.querySelector('input[name="displayTime"]').checked

        const currency = ((state.store && state.store.currency) ? String(state.store.currency) : 'USD') || 'USD'
        const payments = Array.from(rowsHost.children).map(row => {
          const ign = (row.querySelector('input[name="ign"]').value || '').trim()
          const skin = (row.querySelector('input[name="skin"]').value || '').trim()
          const name = (row.querySelector('input[name="name"]').value || '').trim()
          const price = Number(row.querySelector('input[name="price"]').value || 0) || 0
          const time = (row.querySelector('input[name="time"]').value || '').trim()
          if (!ign && !skin && !name && !time && price === 0) return null
          return {
            ign: ign || 'Customer',
            skin: skin || '/assets/img/empty.png',
            name: name || 'Package',
            price,
            currency,
            time: time || ''
          }
        }).filter(Boolean)

        state.sidebarModules.push({ type: 'payments', header, payments, displayPackage, displayPrice, displayTime })
        queueSave()
        toast('Module added', 'ok')
        renderModules()
      })
      return el
    }

    function moduleFormTopDonator() {
      const el = document.createElement('div')
      el.innerHTML = \`
        <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div>
            <div class="text-xs text-slate-400">Header</div>
            <input name="header" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="Top Donator" />
          </div>
          <div>
            <div class="text-xs text-slate-400">IGN</div>
            <input name="ign" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="Steve" />
          </div>
          <div>
            <div class="text-xs text-slate-400">Skin URL</div>
            <input name="skin" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="https://..." />
          </div>
          <div>
            <div class="text-xs text-slate-400">Total</div>
            <input name="total" type="number" step="0.01" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="100" />
          </div>
          <div>
            <div class="text-xs text-slate-400">Period</div>
            <div data-dd-period class="mt-2"></div>
            <input type="hidden" name="period" value="weekly" />
          </div>
          <label class="mt-7 flex items-center gap-2 text-sm text-slate-300">
            <input name="displayAmount" type="checkbox" class="h-4 w-4 rounded bg-slate-950/40 ring-soft" />
            Display amount
          </label>
        </div>
        <button data-add class="mt-4 w-full rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500">Add Top Donator</button>
      \`
      const periodMount = el.querySelector('[data-dd-period]')
      const periodHidden = el.querySelector('input[name="period"]')
      const periodItems = ['hourly','daily','weekly','monthly','yearly'].map(v => ({ value:v, label:v }))
      createDropdown({
        mount: periodMount,
        items: periodItems,
        value: periodHidden.value,
        onChange: (val) => { periodHidden.value = String(val) }
      })
      el.querySelector('[data-add]').addEventListener('click', () => {
        const header = el.querySelector('input[name="header"]').value || 'Top donator'
        const ign = el.querySelector('input[name="ign"]').value || ''
        const skin = el.querySelector('input[name="skin"]').value || ''
        const total = Number(el.querySelector('input[name="total"]').value || 0) || 0
        const period = el.querySelector('input[name="period"]').value || 'weekly'
        const displayAmount = !!el.querySelector('input[name="displayAmount"]').checked
        state.sidebarModules.push({ type: 'topdonator', header, ign, skin, total, period, displayAmount })
        queueSave()
        toast('Module added', 'ok')
        renderModules()
      })
      return el
    }

    function moduleFormCommunityGoal() {
      const el = document.createElement('div')
      el.innerHTML = \`
        <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div>
            <div class="text-xs text-slate-400">Header</div>
            <input name="header" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="Community goal" />
          </div>
          <div>
            <div class="text-xs text-slate-400">Goal image URL</div>
            <input name="image" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="https://..." />
          </div>
          <div class="md:col-span-2">
            <div class="text-xs text-slate-400">Description</div>
            <textarea name="description" class="mt-2 h-[90px] w-full rounded-2xl bg-slate-950/40 px-4 py-3 text-sm text-white ring-soft outline-none placeholder:text-slate-500" placeholder="What are you raising for?"></textarea>
          </div>
          <div>
            <div class="text-xs text-slate-400">Bar style</div>
            <div data-dd-style class="mt-2"></div>
            <input type="hidden" name="style" value="striped" />
          </div>
          <div>
            <div class="text-xs text-slate-400">Times achieved</div>
            <input name="times" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="0" />
          </div>
          <div>
            <div class="text-xs text-slate-400">Total</div>
            <input name="total" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="0" />
          </div>
          <div>
            <div class="text-xs text-slate-400">Target</div>
            <input name="target" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="100" />
          </div>
          <div>
            <div class="text-xs text-slate-400">Percentage</div>
            <input name="percentage" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="0" />
          </div>
          <label class="mt-7 flex items-center gap-2 text-sm text-slate-300">
            <input name="repeatable" type="checkbox" class="h-4 w-4 rounded bg-slate-950/40 ring-soft" />
            Repeatable
          </label>
          <label class="mt-7 flex items-center gap-2 text-sm text-slate-300">
            <input name="displayAmount" type="checkbox" class="h-4 w-4 rounded bg-slate-950/40 ring-soft" checked />
            Display amount
          </label>
        </div>
        <button data-add class="mt-4 w-full rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500">Add Community Goal</button>
      \`

      const styleMount = el.querySelector('[data-dd-style]')
      const styleHidden = el.querySelector('input[name="style"]')
      createDropdown({
        mount: styleMount,
        items: [{ value: 'striped', label: 'Striped' }, { value: 'animated', label: 'Animated' }],
        value: styleHidden.value,
        onChange: (val) => { styleHidden.value = String(val) }
      })

      el.querySelector('[data-add]').addEventListener('click', () => {
        const header = el.querySelector('input[name="header"]').value || 'Community goal'
        const image = el.querySelector('input[name="image"]').value || ''
        const description = el.querySelector('textarea[name="description"]').value || ''
        const style = el.querySelector('input[name="style"]').value || 'striped'
        const times_achieved = el.querySelector('input[name="times"]').value || ''
        const total = el.querySelector('input[name="total"]').value || ''
        const target = el.querySelector('input[name="target"]').value || ''
        const percentage = el.querySelector('input[name="percentage"]').value || ''
        const repeatable = !!el.querySelector('input[name="repeatable"]').checked
        const displayAmount = !!el.querySelector('input[name="displayAmount"]').checked

        state.sidebarModules.push({
          type: 'communitygoal',
          header,
          communitygoal: {
            image,
            repeatable,
            times_achieved,
            description
          },
          bar: { style },
          displayAmount,
          total,
          target,
          percentage
        })
        queueSave()
        toast('Module added', 'ok')
        renderModules()
      })
      return el
    }

    function moduleFormGiftCardBalance() {
      const el = document.createElement('div')
      el.innerHTML = \`
        <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div class="md:col-span-2">
            <div class="text-xs text-slate-400">Header</div>
            <input name="header" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="Gift card balance" />
          </div>
          <div class="md:col-span-2">
            <div class="text-xs text-slate-400">Card number (preview)</div>
            <input name="search" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="XXXX-XXXX-XXXX" />
          </div>
          <label class="mt-2 flex items-center gap-2 text-sm text-slate-300">
            <input name="found" type="checkbox" class="h-4 w-4 rounded bg-slate-950/40 ring-soft" checked />
            Card found
          </label>
          <label class="mt-2 flex items-center gap-2 text-sm text-slate-300">
            <input name="void" type="checkbox" class="h-4 w-4 rounded bg-slate-950/40 ring-soft" />
            Voided
          </label>
          <div class="md:col-span-2">
            <div class="text-xs text-slate-400">Remaining balance</div>
            <input name="remaining" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="10.00" />
          </div>
        </div>
        <button data-add class="mt-4 w-full rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500">Add Gift Card Balance</button>
      \`
      el.querySelector('[data-add]').addEventListener('click', () => {
        const header = el.querySelector('input[name="header"]').value || 'Gift card balance'
        const search = (el.querySelector('input[name="search"]').value || '').trim()
        const found = !!el.querySelector('input[name="found"]').checked
        const isVoid = !!el.querySelector('input[name="void"]').checked
        const remaining_balance = (el.querySelector('input[name="remaining"]').value || '').trim()

        state.sidebarModules.push({
          type: 'giftcard',
          header,
          search,
          giftcard: found
            ? {
                card_number: search || false,
                void: isVoid ? 1 : 0,
                remaining_balance: remaining_balance || '0.00'
              }
            : false
        })
        queueSave()
        toast('Module added', 'ok')
        renderModules()
      })
      return el
    }

    function moduleFormGoal() {
      const el = document.createElement('div')
      el.innerHTML = \`
        <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div class="md:col-span-2">
            <div class="text-xs text-slate-400">Header</div>
            <input name="header" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="Goal" />
          </div>
          <div>
            <div class="text-xs text-slate-400">Bar style</div>
            <div data-dd-style class="mt-2"></div>
            <input type="hidden" name="style" value="striped" />
          </div>
          <label class="mt-7 flex items-center gap-2 text-sm text-slate-300">
            <input name="animated" type="checkbox" class="h-4 w-4 rounded bg-slate-950/40 ring-soft" />
            Animated bar
          </label>
          <div>
            <div class="text-xs text-slate-400">Total</div>
            <input name="total" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="0" />
          </div>
          <div>
            <div class="text-xs text-slate-400">Target</div>
            <input name="target" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="100" />
          </div>
          <div>
            <div class="text-xs text-slate-400">Percentage</div>
            <input name="percentage" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="0" />
          </div>
          <label class="mt-7 flex items-center gap-2 text-sm text-slate-300">
            <input name="displayAmount" type="checkbox" class="h-4 w-4 rounded bg-slate-950/40 ring-soft" checked />
            Display amount
          </label>
        </div>
        <button data-add class="mt-4 w-full rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500">Add Goal</button>
      \`
      const styleMount = el.querySelector('[data-dd-style]')
      const styleHidden = el.querySelector('input[name="style"]')
      createDropdown({
        mount: styleMount,
        items: [{ value: 'striped', label: 'Striped' }, { value: 'solid', label: 'Solid' }],
        value: styleHidden.value,
        onChange: (val) => { styleHidden.value = String(val) }
      })
      el.querySelector('[data-add]').addEventListener('click', () => {
        const header = el.querySelector('input[name="header"]').value || 'Goal'
        const style = el.querySelector('input[name="style"]').value || 'striped'
        const animated = !!el.querySelector('input[name="animated"]').checked
        const displayAmount = !!el.querySelector('input[name="displayAmount"]').checked
        const total = el.querySelector('input[name="total"]').value || ''
        const target = el.querySelector('input[name="target"]').value || ''
        const percentage = el.querySelector('input[name="percentage"]').value || ''
        state.sidebarModules.push({
          type: 'goal',
          header,
          bar: { style, animated },
          displayAmount,
          total,
          target,
          percentage
        })
        queueSave()
        toast('Module added', 'ok')
        renderModules()
      })
      return el
    }

    function moduleFormServerStatus() {
      const el = document.createElement('div')
      el.innerHTML = \`
        <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div class="md:col-span-2">
            <div class="text-xs text-slate-400">Header</div>
            <input name="header" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="Server status" />
          </div>
          <label class="mt-2 flex items-center gap-2 text-sm text-slate-300">
            <input name="online" type="checkbox" class="h-4 w-4 rounded bg-slate-950/40 ring-soft" checked />
            Online
          </label>
          <div></div>
          <div>
            <div class="text-xs text-slate-400">IP</div>
            <input name="ip" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="play.example.com" />
          </div>
          <div>
            <div class="text-xs text-slate-400">Port</div>
            <input name="port" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="25565" />
          </div>
          <div>
            <div class="text-xs text-slate-400">Players online</div>
            <input name="playersOnline" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="0" />
          </div>
          <div>
            <div class="text-xs text-slate-400">Players max</div>
            <input name="playersMax" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="100" />
          </div>
        </div>
        <button data-add class="mt-4 w-full rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500">Add Server Status</button>
      \`
      el.querySelector('[data-add]').addEventListener('click', () => {
        const header = el.querySelector('input[name="header"]').value || 'Server status'
        const online = !!el.querySelector('input[name="online"]').checked
        const ip = (el.querySelector('input[name="ip"]').value || '').trim()
        const portRaw = (el.querySelector('input[name="port"]').value || '').trim()
        const port = portRaw ? portRaw : '25565'
        const playersOnline = (el.querySelector('input[name="playersOnline"]').value || '').trim()
        const playersMax = (el.querySelector('input[name="playersMax"]').value || '').trim()
        if (!ip) { toast('Missing IP', 'err'); return }
        state.sidebarModules.push({
          type: 'serverstatus',
          header,
          online,
          ip,
          port,
          players: { online: playersOnline || '0', max: playersMax || '0' },
          display: true
        })
        queueSave()
        toast('Module added', 'ok')
        renderModules()
      })
      return el
    }

    function moduleFormTextbox() {
      const el = document.createElement('div')
      el.innerHTML = \`
        <div>
          <div class="text-xs text-slate-400">Header</div>
          <input name="header" class="mt-2 w-full rounded-xl bg-slate-950/40 px-3 py-2 text-sm text-white ring-soft outline-none" placeholder="Text box" />
        </div>
        <div class="mt-4">
          <div class="text-xs text-slate-400">Text (HTML allowed)</div>
          <textarea name="text" class="mt-2 h-[160px] w-full rounded-2xl bg-slate-950/40 px-4 py-3 text-sm text-white ring-soft outline-none placeholder:text-slate-500"
            placeholder="<p>Hello!</p>"></textarea>
        </div>
        <button data-add class="mt-4 w-full rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500">Add Text Box</button>
      \`
      el.querySelector('[data-add]').addEventListener('click', () => {
        const header = el.querySelector('input[name="header"]').value || 'Text box'
        const text = el.querySelector('textarea[name="text"]').value || ''
        state.sidebarModules.push({ type: 'textbox', header, text })
        queueSave()
        toast('Module added', 'ok')
        renderModules()
      })
      return el
    }

    function moduleFormGeneric(type) {
      const el = document.createElement('div')
      el.innerHTML = \`
        <div>
          <div class="text-xs text-slate-400">Module JSON (becomes the "module" object)</div>
          <textarea name="data" class="mt-2 h-[180px] w-full rounded-2xl bg-slate-950/40 px-4 py-3 text-sm text-white ring-soft outline-none placeholder:text-slate-500"
            placeholder='{"header":"My module","display":true}'></textarea>
        </div>
        <button data-add class="mt-4 w-full rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500">Add module</button>
      \`
      el.querySelector('[data-add]').addEventListener('click', () => {
        const raw = el.querySelector('textarea[name="data"]').value || '{}'
        const parsed = safeJsonParse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { toast('Module JSON must be an object', 'err'); return }
        const obj = { ...parsed }
        delete obj.type
        state.sidebarModules.push({ type: String(type || ''), ...obj })
        queueSave()
        toast('Module added', 'ok')
        renderModules()
      })
      return el
    }

    function renderModuleForm() {
      const type = document.getElementById('moduleType').value
      const wrap = document.getElementById('moduleFormWrap')
      wrap.innerHTML = ''
      if (type === 'featuredpackage') wrap.appendChild(moduleFormFeatured())
      if (type === 'payments') wrap.appendChild(moduleFormPayments())
      if (type === 'topdonator') wrap.appendChild(moduleFormTopDonator())
      if (type === 'communitygoal') wrap.appendChild(moduleFormCommunityGoal())
      if (type === 'giftcard') wrap.appendChild(moduleFormGiftCardBalance())
      if (type === 'goal') wrap.appendChild(moduleFormGoal())
      if (type === 'serverstatus') wrap.appendChild(moduleFormServerStatus())
      if (type === 'textbox') wrap.appendChild(moduleFormTextbox())
      if (type !== 'featuredpackage' && type !== 'payments' && type !== 'topdonator' && type !== 'communitygoal' && type !== 'giftcard' && type !== 'goal' && type !== 'serverstatus' && type !== 'textbox') wrap.appendChild(moduleFormGeneric(type))
    }

    function prettyModuleType(type) {
      const t = String(type || '')
      const special = {
        featuredpackage: 'Featured Package',
        payments: 'Recent Payments',
        topdonator: 'Top Donator',
        communitygoal: 'Community Goal',
        serverstatus: 'Server Status',
        giftcard: 'Gift Card Balance',
        goal: 'Goal',
        textbox: 'Text Box'
      }
      if (special[t]) return special[t]
      return t.replace(/[-_]+/g,' ').replace(/\\b\\w/g, m => m.toUpperCase())
    }

    function moduleLabel(mod) {
      return prettyModuleType(mod && mod.type ? mod.type : '')
    }

    function renderModules() {
      const list = document.getElementById('modulesList')
      list.innerHTML = ''
      const mods = Array.isArray(state.sidebarModules) ? state.sidebarModules : []
      document.getElementById('modulesCount').textContent = mods.length + ' module(s)'
      mods.forEach((mod, idx) => {
        const row = document.createElement('div')
        row.className = 'flex items-center justify-between rounded-xl bg-slate-950/40 p-3 ring-soft'
        const left = document.createElement('div')
        left.innerHTML = '<div class="text-sm text-white">' + moduleLabel(mod) + '</div><div class="text-xs text-slate-400"></div>'
        const sub = left.querySelector('div.text-xs')
        if (mod.type === 'featuredpackage') {
          const key = String(mod.package || '')
          let name = ''
          const cats = Array.isArray(state.categories) ? state.categories : []
          for (const c of cats) {
            const pkgs = Array.isArray(c && c.packages) ? c.packages : []
            for (const p of pkgs) {
              if (!p) continue
              if (String(p.id) === key || String(p.identifier) === key) {
                name = String(p.name || '')
                break
              }
            }
            if (name) break
          }
          sub.textContent = (mod.header || 'Featured') + ' · ' + (name ? (name + ' · ' + key) : key)
        }
        if (mod.type === 'payments') sub.textContent = (mod.header || 'Recent payments') + ' · ' + ((mod.payments && mod.payments.length) ? mod.payments.length : 0) + ' payments'
        if (mod.type === 'topdonator') sub.textContent = (mod.header || 'Top donator') + ' · ' + (mod.ign || '(none)')
        if (mod.type === 'communitygoal') sub.textContent = (mod.header || 'Community goal') + ' · ' + ((mod.total || '0') + '/' + (mod.target || '0'))
        if (mod.type === 'giftcard') sub.textContent = (mod.header || 'Gift card balance') + ' · ' + (mod.search || '')
        if (mod.type === 'goal') sub.textContent = (mod.header || 'Goal') + ' · ' + ((mod.total || '0') + '/' + (mod.target || '0'))
        if (mod.type === 'serverstatus') sub.textContent = (mod.header || 'Server status') + ' · ' + ((mod.ip || '') + (mod.port ? (':' + mod.port) : ''))
        if (mod.type === 'textbox') sub.textContent = (mod.header || 'Text box').toString()
        if (mod.type !== 'featuredpackage' && mod.type !== 'payments' && mod.type !== 'topdonator' && mod.type !== 'communitygoal' && mod.type !== 'giftcard' && mod.type !== 'goal' && mod.type !== 'serverstatus' && mod.type !== 'textbox') sub.textContent = (mod.header || mod.title || mod.name || '').toString()
        const right = document.createElement('div')
        right.className = 'flex items-center gap-2'
        const up = document.createElement('button')
        up.className = 'rounded-lg bg-white/10 px-2 py-1 text-xs text-white hover:bg-white/15'
        up.textContent = 'Up'
        up.disabled = idx === 0
        up.addEventListener('click', () => {
          const tmp = state.sidebarModules[idx - 1]
          state.sidebarModules[idx - 1] = state.sidebarModules[idx]
          state.sidebarModules[idx] = tmp
          queueSave()
          renderModules()
        })
        const down = document.createElement('button')
        down.className = 'rounded-lg bg-white/10 px-2 py-1 text-xs text-white hover:bg-white/15'
        down.textContent = 'Down'
        down.disabled = idx === state.sidebarModules.length - 1
        down.addEventListener('click', () => {
          const tmp = state.sidebarModules[idx + 1]
          state.sidebarModules[idx + 1] = state.sidebarModules[idx]
          state.sidebarModules[idx] = tmp
          queueSave()
          renderModules()
        })
        const del = document.createElement('button')
        del.className = 'rounded-lg bg-rose-500/20 px-2 py-1 text-xs text-rose-200 hover:bg-rose-500/30'
        del.textContent = 'Remove'
        del.addEventListener('click', () => {
          state.sidebarModules.splice(idx, 1)
          queueSave()
          renderModules()
        })
        right.appendChild(up)
        right.appendChild(down)
        right.appendChild(del)
        row.appendChild(left)
        row.appendChild(right)
        list.appendChild(row)
      })
    }

    function renderTheme() {
      const form = document.getElementById('configForm')
      form.innerHTML = ''
      const q = (document.getElementById('configSearch').value || '').trim().toLowerCase()

      const filtered = SCHEMA_META.filter(opt => {
        if (!q) return true
        const hay = (opt.id + ' ' + (opt.name || '') + ' ' + (opt.header || '')).toLowerCase()
        return hay.includes(q)
      })

      filtered.forEach(opt => {
        const key = opt.id
        const current = (state.configOverrides && Object.prototype.hasOwnProperty.call(state.configOverrides, key))
          ? state.configOverrides[key]
          : CONFIG_DEFAULTS[key] || ''

        const card = document.createElement('div')
        card.className = 'rounded-2xl bg-slate-950/40 p-4 ring-soft'

        const top = document.createElement('div')
        top.className = 'flex items-start justify-between gap-3'
        const left = document.createElement('div')
        left.innerHTML =
          '<div class="text-sm font-medium text-white">' +
          (opt.name || key) +
          '</div><div class="text-xs text-slate-400">' +
          (opt.header ? (opt.header + ' · ') : '') +
          key +
          '</div>'

        const right = document.createElement('div')
        right.className = 'shrink-0'
        const reset = document.createElement('button')
        reset.className = 'rounded-lg bg-white/10 px-2 py-1 text-xs text-white hover:bg-white/15'
        reset.textContent = 'Default'
        reset.addEventListener('click', () => {
          delete state.configOverrides[key]
          queueSave()
          renderTheme()
        })
        right.appendChild(reset)
        top.appendChild(left)
        top.appendChild(right)

        const inputWrap = document.createElement('div')
        inputWrap.className = 'mt-3'

        if (Array.isArray(opt.values) && opt.values.length) {
          const hidden = document.createElement('input')
          hidden.type = 'hidden'
          hidden.value = String(current)
          inputWrap.appendChild(hidden)
          const items = opt.values.map(v => ({ value: String(v), label: String(v) }))
          createDropdown({
            mount: inputWrap,
            items,
            value: String(current),
            onChange: (val) => {
              hidden.value = String(val)
              state.configOverrides[key] = hidden.value
              queueSave()
            }
          })
        } else {
          const input = document.createElement('input')
          const type = opt.type === 'colour-picker' ? 'color' : 'text'
          input.type = type
          input.className = 'w-full rounded-xl bg-white/5 px-3 py-2 text-sm text-white ring-soft outline-none'
          input.value = String(current)
          input.addEventListener('input', () => {
            state.configOverrides[key] = input.value
            queueSave()
          })
          inputWrap.appendChild(input)
        }

        const desc = document.createElement('div')
        desc.className = 'mt-2 text-xs text-slate-400'
        desc.textContent = opt.description || ''

        card.appendChild(top)
        card.appendChild(inputWrap)
        card.appendChild(desc)
        form.appendChild(card)
      })
    }

    function renderAll() {
      updateStateBadge()
      renderStore()
      renderHomepage()
      renderPackages()
      renderModules()
      renderTheme()
    }

    ;(function initModuleType() {
      const mount = document.getElementById('moduleTypeDropdown')
      const hidden = document.getElementById('moduleType')
      const items = ${JSON.stringify(
        (() => {
          try {
            const files = fs.readdirSync(WEBSTORE_DIR);
            const types = files
              .filter((f) => /^module\..+\.html$/i.test(f))
              .map((f) => f.slice("module.".length, -".html".length))
              .sort((a, b) => a.localeCompare(b));
            return types.map((t) => ({ value: t, label: t.replace(/[-_]+/g, ' ').replace(/\b\w/g, m => m.toUpperCase()) }));
          } catch {
            return [];
          }
        })()
      )}
      const initial = hidden.value || (items[0] && items[0].value) || 'featuredpackage'
      hidden.value = initial
      createDropdown({
        mount,
        items,
        value: initial,
        onChange: (val) => {
          hidden.value = String(val)
          renderModuleForm()
        }
      })
    })()
    document.getElementById('btnClearModules').addEventListener('click', () => {
      state.sidebarModules = []
      queueSave()
      renderModules()
      toast('Modules cleared', 'ok')
    })

    document.getElementById('btnTebexConnect').addEventListener('click', async () => {
      try {
        const token = (document.getElementById('tebexToken').value || '').trim()
        if (!token) { toast('Missing webstore id', 'err'); return }

        state.tebexToken = token
        state = saveState(state)

        const resp = await fetchAdminJson('/admin/tebex/account?token=' + encodeURIComponent(token))
        const data = resp && typeof resp === 'object' ? resp.data : null
        if (!data || typeof data !== 'object') throw new Error('Invalid Tebex response')

        state.store = state.store || {}
        if (typeof data.name === 'string') state.store.name = data.name
        if (typeof data.currency === 'string') state.store.currency = data.currency
        if (typeof data.logo === 'string') state.store.logo = data.logo
        if (typeof data.description === 'string') state.indexDescription = data.description

        state = saveState(state)
        renderAll()

        const infoParts = []
        if (typeof data.name === 'string' && data.name) infoParts.push(data.name)
        if (typeof data.currency === 'string' && data.currency) infoParts.push('Currency: ' + data.currency)
        if (typeof data.platform_type === 'string' && data.platform_type) infoParts.push(data.platform_type)
        setTebexInfo(infoParts.join(' · '))
        toast('Connected', 'ok')
      } catch (e) {
        setTebexInfo('')
        toast(String((e && e.message) || e), 'err')
      }
    })

    document.getElementById('btnTebexImportCategories').addEventListener('click', async () => {
      try {
        const token = ((state.tebexToken || '') || (document.getElementById('tebexToken').value || '')).trim()
        if (!token) { toast('Missing webstore id', 'err'); return }

        state.tebexToken = token
        state = saveState(state)

        const resp = await fetchAdminJson('/admin/tebex/categories?token=' + encodeURIComponent(token))
        const rawList = resp && typeof resp === 'object' ? resp.data : null
        const mapped = mapTebexCategoriesClient(rawList)
        const count = mapped.length
        state.categories = mapped
        state = saveState(state)
        renderPackages()
        setTebexInfo('Categories imported: ' + count + ' (now editable on Packages tab)')
        toast('Imported ' + count + ' categories', 'ok')
        location.hash = '#packages'
      } catch (e) {
        toast(String((e && e.message) || e), 'err')
      }
    })

    document.getElementById('btnSave').addEventListener('click', () => {
      state.store = state.store || {}
      state.store.name = document.getElementById('storeName').value || ''
      state.store.logo = document.getElementById('storeLogo').value || ''
      state.store.favicon = document.getElementById('storeFavicon').value || ''
      state.store.currency = document.getElementById('storeCurrency').value || ''
      state.tebexToken = (document.getElementById('tebexToken').value || '').trim()
      state.indexDescription = document.getElementById('indexDescription').value || ''
      state = saveState(state)
      renderAll()
      toast('Saved to browser (no server files)', 'ok')
    })

    document.getElementById('btnPreview').addEventListener('click', () => {
      window.location.href = '/'
    })

    document.getElementById('btnReset').addEventListener('click', () => {
      localStorage.removeItem(STORAGE_KEY)
      deleteCookie(COOKIE_KEY)
      state = defaultState()
      renderAll()
      toast('Reset complete', 'ok')
    })

    document.getElementById('btnResetTheme').addEventListener('click', () => {
      state.configOverrides = {}
      renderTheme()
      toast('Theme overrides cleared', 'ok')
    })

    document.getElementById('configSearch').addEventListener('input', renderTheme)
    document.getElementById('searchInput').addEventListener('input', () => {
      const q = (document.getElementById('searchInput').value || '').trim()
      document.getElementById('configSearch').value = q
      if (routeFromHash() !== 'theme') location.hash = '#theme'
      renderTheme()
    })

    window.addEventListener('hashchange', () => {
      const view = routeFromHash()
      setActiveView(view)
    })

    renderModuleForm()
    setActiveView(routeFromHash())
    renderAll()
  </script>
</body>
</html>`;
  res.status(200).type("html").send(html);
});

const sessions = new Map();

function getSession(req, res) {
  const cookie = req.headers.cookie || "";
  const match = cookie.match(/(?:^|;)\s*sid=([^;]+)/);
  let sid = match ? match[1] : null;
  if (!sid) {
    sid = crypto.randomUUID();
    res.setHeader("Set-Cookie", [`sid=${sid}; Path=/; HttpOnly`]);
  }
  if (!sessions.has(sid)) {
    const customerUuid = crypto.randomUUID();
    sessions.set(sid, {
      isLoggedIn: false,
      username: "",
      customerUuid,
      basket: {
        id: crypto.randomUUID(),
        ident: crypto.randomUUID(),
        ign: "",
        uuid: customerUuid,
        currency: "USD",
        price: "0.00",
        packages: [],
        coupons: []
      }
    });
  }
  return sessions.get(sid);
}

function findPackageMeta(req, identifierOrId) {
  const previewState = req.previewState || getPreviewState(req);
  const categories = Array.isArray(previewState?.categories) ? previewState.categories : createDefaultData().store.categories;
  const all = categories.flatMap((c) => (Array.isArray(c?.packages) ? c.packages : []));
  const pkg = all.find(
    (p) => String(p.id) === String(identifierOrId) || p.identifier === identifierOrId
  );
  return pkg || null;
}

function recalcBasket(basket) {
  let total = 0;
  for (const item of basket.packages) {
    total += (item.price || 0) * (item.quantity || 0);
  }
  basket.price = total.toFixed(2);
}

app.get("/checkout/basket", async (req, res) => {
  try {
    const session = getSession(req, res);
    const base = buildContext({ req, templateId: "checkout.html", routeInfo: { title: "Basket", category: "checkout" } });
    const ctx = {
      ...base,
      isPopup: req.query.popup === "1",
      basket: {
        ...base.basket,
        id: session.basket.id,
        ident: session.basket.ident,
        username: session.username,
        ign: session.username,
        uuid: session.customerUuid,
        packages: session.basket.packages,
        price: session.basket.price,
        coupons: session.basket.coupons
      },
      page: {
        ...base.page,
        message: { type: "info", display: false, text: "" }
      }
    };
    const html = await renderTemplate("checkout.html", ctx);
    res.status(200).type("html").send(html);
  } catch (error) {
    res.status(500).type("text").send(error && error.stack ? error.stack : String(error));
  }
});

app.post("/checkout/update", async (req, res) => {
  try {
    const session = getSession(req, res);
    const updates = req.body || {};
    for (const [key, val] of Object.entries(updates)) {
      const match = key.match(/quantity\[(.+)\]/);
      if (!match) continue;
      const pkgId = match[1];
      const qty = Math.max(0, parseInt(val, 10) || 0);
      const item = session.basket.packages.find((p) => String(p.id) === String(pkgId));
      if (item) {
        item.quantity = qty;
      }
    }
    session.basket.packages = session.basket.packages.filter((p) => (p.quantity || 0) > 0);
    recalcBasket(session.basket);
    res.status(200).type("text").send("OK");
  } catch (error) {
    res.status(500).type("text").send("ERR");
  }
});

app.get("/checkout/packages/remove/:packageId", async (req, res) => {
  try {
    const session = getSession(req, res);
    const packageId = req.params.packageId;
    session.basket.packages = session.basket.packages.filter((p) => String(p.id) !== String(packageId));
    recalcBasket(session.basket);
    res.status(200).type("text").send("OK");
  } catch (error) {
    res.status(500).type("text").send("ERR");
  }
});

app.all("/checkout/packages/add/:packageId/:type*", async (req, res) => {
  try {
    const session = getSession(req, res);
    const packageId = req.params.packageId;
    const type = req.params.type;
    const isGift = /\/gift$/.test(req.path);
    const username = isGift ? (req.method === "POST" ? req.body?.username : req.query?.username) : null;
    if (isGift && (!username || String(username).trim() === "")) {
      const base = buildContext({ req, templateId: "index.html", routeInfo: { title: "Gift", category: "gift" } });
      const ctx = {
        ...base,
        isPopup: req.query.popup === "1",
        page: { ...base.page, message: { type: "error", display: true, text: "Please enter a valid username." } }
      };
      res.setHeader("x-package-action-status", "failed");
      const html = await renderTemplate("index.html", ctx);
      res.status(200).type("html").send(html);
      return;
    }
    const meta = findPackageMeta(req, packageId);
    const existing = session.basket.packages.find((p) => String(p.id) === String(packageId));
    if (existing) {
      existing.quantity = (existing.quantity || 0) + 1;
    } else {
      session.basket.packages.push({
        id: meta?.id || Number(packageId),
        identifier: meta?.identifier || String(packageId),
        name: meta?.name || "Package",
        type: type === "subscribe" ? "subscribe" : "single",
        price: meta?.price || 0,
        quantity: 1,
        disableQuantity: false,
        expiryPeriod: "0",
        options: []
      });
    }
    recalcBasket(session.basket);
    const base = buildContext({ req, templateId: "index.html", routeInfo: { title: "Basket", category: "checkout" } });
    const ctx = {
      ...base,
      isPopup: req.query.popup === "1",
      basket: {
        ...base.basket,
        id: session.basket.id,
        ident: session.basket.ident,
        username: session.username,
        ign: session.username,
        uuid: session.customerUuid,
        packages: session.basket.packages,
        price: session.basket.price,
        coupons: session.basket.coupons
      },
      page: {
        ...base.page,
        message: { type: "success", display: true, text: "Added to Basket" }
      }
    };
    res.setHeader("x-package-action-status", "ok");
    const html = await renderTemplate("index.html", ctx);
    res.status(200).type("html").send(html);
  } catch (error) {
    res.status(500).type("text").send(error && error.stack ? error.stack : String(error));
  }
});

app.get("/checkout/ident", (req, res) => {
  try {
    const session = getSession(req, res);
    res.json({ ident: session.basket.ident });
  } catch {
    res.status(500).json({ ident: null });
  }
});

app.post("/login", async (req, res) => {
  try {
    const session = getSession(req, res);
    const ign = String(req.body?.ign ?? req.body?.username ?? "").trim();
    debugLog("login_post", { bodyKeys: Object.keys(req.body || {}), ign });
    if (!ign) {
      const base = buildContext({ req, templateId: "username.html", routeInfo: { title: "Login", category: "login" } });
      const ctx = {
        ...base,
        isPopup: req.query.popup === "1",
        page: { ...base.page, message: { type: "error", display: true, text: "Please enter a valid username." } }
      };
      const html = await renderTemplate("username.html", ctx);
      res.status(200).type("html").send(html);
      return;
    }
    session.isLoggedIn = true;
    session.username = ign;
    session.customerUuid = 1;
    session.basket.id = 1;
    session.basket.ident = "123456789";
    session.basket.uuid = 1;
    session.basket.ign = ign;
    const base = buildContext({ req, templateId: "index.html", routeInfo: { title: "Login", category: "login" } });
    const ctx = {
      ...base,
      isPopup: req.query.popup === "1",
      basket: {
        ...base.basket,
        id: session.basket.id,
        ident: session.basket.ident,
        username: ign,
        ign: ign,
        uuid: session.customerUuid,
        packages: session.basket.packages,
        price: session.basket.price,
        coupons: session.basket.coupons
      },
      page: { ...base.page, message: { type: "success", display: true, text: "Logged in" } }
    };
    const html = await renderTemplate("index.html", ctx);
    res.status(200).type("html").send(html);
  } catch (error) {
    res.status(500).type("text").send(error && error.stack ? error.stack : String(error));
  }
});

app.get("/checkout/logout", async (req, res) => {
  try {
    const session = getSession(req, res);
    debugLog("logout", { prev: { username: session.username, basket: session.basket } });

    session.isLoggedIn = false;
    session.username = "";
    session.customerUuid = crypto.randomUUID();
    session.basket = {
      id: crypto.randomUUID(),
      ident: crypto.randomUUID(),
      ign: "",
      uuid: session.customerUuid,
      currency: "USD",
      price: "0.00",
      packages: [],
      coupons: []
    };

    res.redirect(302, "/");
  } catch (error) {
    res.status(500).type("text").send(error && error.stack ? error.stack : String(error));
  }
});

app.get("*", async (req, res) => {
  const { templateId, routeInfo } = resolveTemplateId(req);
  if (!templateId) {
    res.status(404).type("text").send("Not found");
    return;
  }

  try {
    const session = getSession(req, res);
    const base = buildContext({ req, templateId, routeInfo });
    const context = {
      ...base,
      basket: {
        ...base.basket,
        id: session.basket.id,
        ident: session.basket.ident,
        username: session.username,
        ign: session.username,
        uuid: session.customerUuid,
        packages: session.basket.packages,
        price: session.basket.price,
        coupons: session.basket.coupons
      }
    };
    const html = await renderTemplate(templateId, context);
    res.status(200).type("html").send(html);
  } catch (error) {
    res.status(500).type("text").send(error && error.stack ? error.stack : String(error));
  }
});
const port = Number(process.env.PORT ?? 3000);
app.listen(port, "0.0.0.0", () => {
  process.stdout.write(`Twig renderer running at http://localhost:${port}/\n`);
});
