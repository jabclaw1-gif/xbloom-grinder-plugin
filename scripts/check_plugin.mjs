// Headless check for the xBloom grinder plugin: loads plugin.js with test
// UUIDs, drives the handlers through a fake session, and validates the
// driver's BLE writes against the observed device behavior. No Decaid, no
// hardware, no dependencies.
//
// Adapted from tadelv/decaid-xbloom-grinder's suite for this build, which adds
// start/stop, how a run ended, a Mock button that is hidden by default, a time
// limit on a run, and the run log.
//
// It also checks the Streamline dashboard surfaces: the `skin` answer, the
// `ui` overlay page (through a stub DOM, so its messages and REST sequencing
// are exercised), the framing headers, and the `changed` emit.
//
//   node scripts/check_plugin.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(join(root, "xbloom-grinder.reaplugin/plugin.js"), "utf8");

const definePlugin = new Function(source + "; return createPlugin;")();
// Every plugin made here is unloaded at the end, so that a run a test left
// going does not keep its time limit waiting.
const everyPlugin = [];
const createPlugin = (pluginHost) => {
  const made = definePlugin(pluginHost);
  everyPlugin.push(made);
  return made;
};

const SERVICE = "0000e0ff-3c17-d293-8e48-14fe2e4da212";
const writes = [];
const published = [];
// host.emit("changed", …) calls, for the Streamline live push.
const emitted = [];
let notify = null;
let disconnected = false;
// The driver's latest onDisconnect handler, so a host-reported drop can be
// replayed (the session above never drops on its own).
let onDisconnectHandler = null;

const session = {
  gatt: {
    discoverServices: async () => [SERVICE],
    subscribe: async (_s, _c, cb) => {
      notify = cb;
      return { unsubscribe: async () => {} };
    },
    writeWithoutResponse: async (_s, _c, data) => writes.push(Buffer.from(data, "base64").toString("hex")),
    onDisconnect: (cb) => {
      disconnected = true;
      onDisconnectHandler = cb;
    },
  },
  publish: async (snap) => published.push(snap),
  reportDisconnected: async () => {},
};

// The plugin's test seam: its real waits are sized for a machine changing page.
const FAST = {
  handshakeAck: 50,
  handshakeSettle: 1,
  wake: 20,
  pageSettle: 5,
  startWait: 150,
  stopWait: 150,
  stopVerify: 30,
  mockMove: 10,
  mockGrind: 60,
};

let factory = null;
const store = new Map();
let plugin = null;
const host = {
  xbloomTiming: FAST,
  log: () => {},
  emit: (name, payload) => emitted.push({ name, payload }),
  storage: (cmd) => {
    if (cmd.type === "read") {
      const value = store.has(cmd.key) ? store.get(cmd.key) : null;
      queueMicrotask(() =>
        plugin.onEvent({ name: "storageRead", payload: { key: cmd.key, value } }),
      );
    } else {
      store.set(cmd.key, cmd.data);
      queueMicrotask(() =>
        plugin.onEvent({ name: "storageWrite", payload: cmd.data }),
      );
    }
  },
  devices: {
    bindDriver: async (id, f) => {
      assert.equal(id, "xbloom");
      factory = f;
    },
  },
};

plugin = createPlugin(host);
await plugin.onLoad();
assert.ok(factory, "bindDriver was not called");
const handlers = factory.create({ id: "x", name: "XBLOOM", advertisement: {} });

await handlers.connect(session);
assert.deepEqual(published[0], { state: "idle", setting: "50", rpm: 60 }, "initial snapshot");
assert.ok(disconnected, "onDisconnect was not registered");

await handlers.setGrindSetting("50");
assert.equal(writes.at(-1), "580101461f1400000001320000003c0000000403", "set frame");
assert.deepEqual(published.at(-1), { state: "idle", setting: "50", rpm: 60 });

await handlers.setRpm(60);
assert.equal(writes.at(-1), "580101461f1400000001320000003c0000000403", "set frame (rpm)");

// This build declares start/stop, so the driver exposes both handlers. What
// they write and how a run ends is covered under "Start, stop" below.
assert.equal(typeof handlers.start, "function", "start handler");
assert.equal(typeof handlers.stop, "function", "stop handler");

await assert.rejects(() => handlers.setGrindSetting("81"), /grind setting/);
await assert.rejects(() => handlers.setRpm(0), /rpm/);

// Phase transitions from notifications: the burr moves to target first (0x9e39),
// then real grinding starts at the reach event (0x9e4e). Duplicates must not
// republish.
const notifyFrame = (cmd, payload = []) =>
  Buffer.from(
    [0x58, 0x02, 0x01, cmd & 0xff, (cmd >> 8) & 0xff, 0x0c, 0, 0, 0, 1]
      .concat(payload, [0, 0]),
  ).toString("base64");

notify(notifyFrame(0x9e39, [68, 0, 0, 0]));
assert.equal(published.at(-1).state, "busy", "move frame → busy");
const afterMove = published.length;
notify(notifyFrame(0x9e39, [68, 0, 0, 0]));
assert.equal(published.length, afterMove, "repeated move frames did not republish");
assert.equal(published.at(-1).state, "busy", "still moving");
notify(notifyFrame(0x9e4e, [80, 0, 0, 0]));
assert.equal(published.at(-1).state, "grinding", "reach event → grinding");
notify(notifyFrame(0x9e45));
assert.equal(published.at(-1).state, "idle", "autonomous stop → idle");

// Settings surface: GET renders a page, POST persists per device, and a live
// instance adopts the new defaults.
const settingsRequest = (method, query, body = null) => ({
  requestId: "settings",
  endpoint: "device-settings",
  method,
  headers: {},
  query,
  body,
});
const page = await plugin.__httpRequestHandler(
  settingsRequest("GET", { ui: "1", deviceId: "x", deviceName: "XBLOOM" }),
);
assert.equal(page.status, 200, "settings page status");
assert.match(page.headers["Content-Type"], /text\/html/, "settings page content type");
assert.match(page.body, /value="50"/, "settings page shows default grind");
assert.match(page.body, /value="60"/, "settings page shows default rpm");

const writesBeforeSave = writes.length;
const saved = await plugin.__httpRequestHandler(
  settingsRequest("POST", { deviceId: "x" }, { grind: 30, rpm: 90 }),
);
assert.equal(saved.status, 200);
assert.ok(
  writes.length > writesBeforeSave,
  "saving defaults sends a set frame to the connected grinder",
);
assert.deepEqual(JSON.parse(saved.body), { deviceId: "x", grind: 30, rpm: 90 });
assert.equal(store.get("x"), JSON.stringify({ grind: 30, rpm: 90 }), "defaults persisted");
assert.deepEqual(
  published.at(-1),
  { state: "idle", setting: "30", rpm: 90 },
  "live instance adopted defaults",
);

const rejected = await plugin.__httpRequestHandler(
  settingsRequest("POST", { deviceId: "x" }, { grind: 900, rpm: 90 }),
);
assert.equal(rejected.status, 400, "out-of-range defaults rejected");
const offStep = await plugin.__httpRequestHandler(
  settingsRequest("POST", { deviceId: "x" }, { grind: 30, rpm: 75 }),
);
assert.equal(offStep.status, 400, "off-step rpm default rejected");
assert.equal(
  (await plugin.__httpRequestHandler({ endpoint: "other", method: "GET", query: {} })).status,
  404,
  "unknown endpoint",
);

// A reconnect reloads the persisted defaults.
handlers.disconnect();
await handlers.connect(session);
assert.deepEqual(
  published.at(-1),
  { state: "idle", setting: "30", rpm: 90 },
  "reconnect loads persisted defaults",
);
handlers.disconnect();
await assert.rejects(() => handlers.setGrindSetting("30"), /not connected/);

// Older Decaid without the `busy` state: the host rejects the publication and
// the plugin falls back to idle for the move phase.
{
  const fallback = [];
  let fallbackNotify = null;
  const fallbackSession = {
    gatt: {
      discoverServices: async () => [SERVICE],
      subscribe: async (_s, _c, cb) => {
        fallbackNotify = cb;
        return { unsubscribe: async () => {} };
      },
      writeWithoutResponse: async () => {},
      onDisconnect: () => {},
    },
    publish: async (snap) => {
      if (snap.state === "busy") {
        const error = new Error("Invalid Grinder publication");
        error.code = "invalid_argument";
        throw error;
      }
      fallback.push(snap);
    },
    reportDisconnected: async () => {},
  };
  let fallbackFactory = null;
  const fallbackHost = {
    log: () => {},
    devices: {
      bindDriver: async (_id, f) => {
        fallbackFactory = f;
      },
    },
  };
  const fallbackPlugin = createPlugin(fallbackHost);
  await fallbackPlugin.onLoad();
  const fallbackHandlers = fallbackFactory.create({});
  await fallbackHandlers.connect(fallbackSession);
  fallbackNotify(notifyFrame(0x9e39, [0, 0, 0, 0]));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(fallback.at(-1).state, "idle", "busy unsupported → idle fallback");
}

// --- Streamline dashboard surfaces (skin, ui, changed) --------------------

// Manifest: the three surface endpoints plus the emit permission, with the
// BLE driver and its device-settings surface untouched.
{
  const manifest = JSON.parse(
    readFileSync(join(root, "xbloom-grinder.reaplugin/manifest.json"), "utf8"),
  );
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/, "manifest version is X.Y.Z");
  assert.ok(manifest.permissions.includes("api"), "api permission kept");
  assert.ok(manifest.permissions.includes("emit"), "emit permission declared");
  const endpoints = new Map(manifest.api.map((entry) => [entry.id, entry.type]));
  assert.equal(endpoints.get("skin"), "http", "skin is an http endpoint");
  assert.equal(endpoints.get("ui"), "http", "ui is an http endpoint");
  assert.equal(endpoints.get("rpm"), "http", "rpm (numpad call) is an http endpoint");
  assert.equal(endpoints.get("changed"), "websocket", "changed is a websocket endpoint");
  assert.equal(endpoints.get("device-settings"), "http", "device-settings endpoint kept");
  for (const id of ["state", "set-grind", "start", "stop", "mock"]) {
    assert.equal(endpoints.get(id), "http", id + " is an http endpoint");
  }
  assert.ok(manifest.settings && manifest.settings.MockGrinder, "MockGrinder setting declared");
  assert.deepEqual(
    manifest.drivers[0].capabilities,
    ["startStop", "grindSetting", "rpmControl"],
    "driver capabilities",
  );
  assert.deepEqual(
    manifest.drivers[0].controls,
    {
      grindSetting: { kind: "numeric", min: 1, max: 80, step: 1 },
      rpmControl: { kind: "numeric", min: 60, max: 120, step: 10 },
    },
    "typed controls unchanged",
  );
  assert.deepEqual(
    manifest.drivers[0].surfaces,
    [{ id: "settings", role: "settings", endpoint: "device-settings", label: "Defaults" }],
    "device-settings surface unchanged",
  );
}

const skinAnswer = async () => {
  const response = await plugin.__httpRequestHandler({
    requestId: "skin",
    endpoint: "skin",
    method: "GET",
    headers: {},
    query: {},
  });
  assert.equal(response.status, 200, "skin status");
  assert.match(response.headers["Content-Type"], /application\/json/, "skin content type");
  return JSON.parse(response.body);
};
const surfaceOf = (answer, kind) => answer.surfaces.find((surface) => surface.kind === kind);

// Connecting moves the live view, which emits; the skin answer itself needs no
// grinder and is served from that in-memory view.
await handlers.connect(session);
assert.deepEqual(
  emitted.at(-1),
  { name: "changed", payload: { what: "skin" } },
  "connect emits changed",
);
let answer = await skinAnswer();
assert.equal(answer.version, 1, "skin answer version");
assert.deepEqual(answer.live, { endpoint: "changed" }, "live endpoint");
assert.equal(answer.surfaces.length, 3, "three surfaces");
assert.deepEqual(
  answer.surfaces.map((surface) => surface.kind),
  ["tile-line", "tile-hint", "header-button"],
  "surface kinds",
);
for (const surface of answer.surfaces) {
  assert.match(surface.id, /^[A-Za-z0-9_-]{1,40}$/, "surface id charset and length");
}
assert.equal(
  new Set(answer.surfaces.map((surface) => surface.id)).size,
  answer.surfaces.length,
  "surface ids unique",
);

const line = surfaceOf(answer, "tile-line");
assert.equal(line.tile, "grind", "line sits on the grind tile");
assert.equal(line.text, "90 rpm", "line shows the current rpm");
assert.ok(line.text.length <= 40, "line text within 40 characters");
assert.equal(line.active, false, "idle grinder → line not active");
assert.deepEqual(
  line.action,
  {
    type: "call",
    endpoint: "rpm",
    field: "rpm",
    input: { title: "RPM", unit: "", min: 60, max: 120, decimals: 0, value: 90 },
  },
  "line carries the rpm numpad call",
);

const hint = surfaceOf(answer, "tile-hint");
assert.equal(hint.tile, "grind", "hint sits on the grind tile");
assert.ok(hint.text.length > 0 && hint.text.length <= 24, "hint text within 24 characters");
assert.deepEqual(
  hint.action,
  {
    type: "call",
    endpoint: "set-grind",
    field: "setting",
    input: { title: "Grind", unit: "", min: 1, max: 80, decimals: 0, value: 30 },
  },
  "hint opens the grind numpad and calls set-grind",
);

const button = surfaceOf(answer, "header-button");
assert.ok(button.label.length > 0 && button.label.length <= 24, "button label within 24 characters");
assert.ok(button.text.length > 0 && button.text.length <= 40, "button text within 40 characters");
assert.match(button.text, /30/, "button text shows the current grind");
assert.deepEqual(
  button.action,
  { type: "open", view: "grinder", presentation: "overlay", fit: true },
  "button opens the grinder overlay",
);

// A setter moves the live view, the answer follows, and the push fires once.
const beforeSetter = emitted.length;
await handlers.setGrindSetting("35");
assert.equal(emitted.length, beforeSetter + 1, "setter emits changed");
assert.deepEqual(emitted.at(-1), { name: "changed", payload: { what: "skin" } }, "setter payload");
answer = await skinAnswer();
assert.match(surfaceOf(answer, "header-button").text, /35/, "button text follows the setter");
assert.equal(surfaceOf(answer, "tile-line").text, "90 rpm", "line still shows the rpm");

// Moving to target is not idle, so the line is drawn active.
notify(notifyFrame(0x9e39, [0, 0, 0, 0]));
assert.equal(surfaceOf(await skinAnswer(), "tile-line").active, true, "moving grinder → line active");

// A notification-driven phase change updates the view and pushes.
const beforeNotify = emitted.length;
notify(notifyFrame(0x9e4e, [80, 0, 0, 0]));
assert.equal(emitted.length, beforeNotify + 1, "phase change emits changed");
assert.deepEqual(emitted.at(-1), { name: "changed", payload: { what: "skin" } }, "phase payload");
assert.equal(surfaceOf(await skinAnswer(), "tile-line").active, true, "grinding → line active");

// The `rpm` endpoint behind the line's numpad call is the same path as the
// host's own control setter, re-validated here because anyone can POST to it.
const rpmRequest = (body, method = "POST") => ({
  requestId: "rpm",
  endpoint: "rpm",
  method,
  headers: {},
  body,
  query: {},
});
const beforeRpmCall = emitted.length;
const rpmApplied = await plugin.__httpRequestHandler(rpmRequest({ rpm: 100 }));
assert.equal(rpmApplied.status, 200, "rpm call accepted");
assert.deepEqual(JSON.parse(rpmApplied.body), { rpm: 100 }, "rpm call echoes the value");
assert.equal(emitted.length, beforeRpmCall + 1, "rpm call emits changed once");
assert.deepEqual(emitted.at(-1), { name: "changed", payload: { what: "skin" } }, "rpm call payload");
assert.equal(
  surfaceOf(await skinAnswer(), "tile-line").text,
  "100 rpm",
  "rpm call follows into the line",
);
assert.equal(
  surfaceOf(await skinAnswer(), "tile-line").action.input.value,
  100,
  "the line's numpad opens on the new value",
);
for (const bad of [59, 65, 121, 60.5, "abc", null, {}]) {
  const rejected = await plugin.__httpRequestHandler(rpmRequest({ rpm: bad }));
  assert.equal(rejected.status, 400, `rpm call rejects ${JSON.stringify(bad)}`);
}
assert.equal(
  (await plugin.__httpRequestHandler(rpmRequest({ rpm: 90 }, "GET"))).status,
  405,
  "rpm call requires POST",
);

// Offline: the answer is still served without blocking, and says so.
handlers.disconnect();
assert.deepEqual(
  emitted.at(-1),
  { name: "changed", payload: { what: "skin" } },
  "disconnect emits changed",
);
answer = await skinAnswer();
assert.equal(surfaceOf(answer, "tile-line").active, false, "offline → line not active");
assert.match(surfaceOf(answer, "header-button").text, /offline/i, "button reports offline");

// Saving the device defaults moves the live view too (applyDefaults).
const resaved = await plugin.__httpRequestHandler(
  settingsRequest("POST", { deviceId: "x" }, { grind: 12, rpm: 80 }),
);
assert.equal(resaved.status, 200, "device defaults saved");
assert.deepEqual(
  emitted.at(-1),
  { name: "changed", payload: { what: "skin" } },
  "applyDefaults emits changed",
);
assert.equal(
  surfaceOf(await skinAnswer(), "tile-line").text,
  "80 rpm",
  "applyDefaults follows into the live view",
);

// The other setter moves the live view as well, and a drop the host reports
// (onDisconnect) puts it back offline.
await handlers.connect(session);
const beforeRpm = emitted.length;
await handlers.setRpm(70);
assert.equal(emitted.length, beforeRpm + 1, "setRpm emits changed");
assert.equal(
  surfaceOf(await skinAnswer(), "tile-line").text,
  "70 rpm",
  "setRpm follows into the live view",
);
onDisconnectHandler();
assert.deepEqual(
  emitted.at(-1),
  { name: "changed", payload: { what: "skin" } },
  "onDisconnect emits changed",
);
assert.match(
  surfaceOf(await skinAnswer(), "header-button").text,
  /offline/i,
  "onDisconnect marks the view offline",
);

// Offline, the same call fails fast and says why rather than hanging, and the
// line does not move.
const offlineRpm = await plugin.__httpRequestHandler(rpmRequest({ rpm: 100 }));
assert.equal(offlineRpm.status, 503, "offline rpm call is refused");
assert.match(JSON.parse(offlineRpm.body).error, /not connected/i, "offline rpm call says why");
assert.equal(
  surfaceOf(await skinAnswer(), "tile-line").text,
  "70 rpm",
  "a refused rpm call does not move the line",
);

// A connect that fails (no vendor service) leaves the view offline too.
const failingSession = {
  gatt: {
    discoverServices: async () => [],
    subscribe: async () => ({ unsubscribe: async () => {} }),
    writeWithoutResponse: async () => {},
    onDisconnect: () => {},
  },
  publish: async () => {},
  reportDisconnected: async () => {},
};
await handlers.connect(session);
await assert.rejects(() => handlers.connect(failingSession), /vendor service/);
assert.match(
  surfaceOf(await skinAnswer(), "header-button").text,
  /offline/i,
  "failed connect marks the view offline",
);

// The `ui` page: content type, theme, and the framing headers.
const uiRequest = (headers = {}, query = {}) => ({
  requestId: "ui",
  endpoint: "ui",
  method: "GET",
  headers,
  query,
});
const uiPage = await plugin.__httpRequestHandler(uiRequest());
assert.equal(uiPage.status, 200, "ui status");
assert.match(uiPage.headers["Content-Type"], /text\/html/, "ui content type");
assert.equal(uiPage.headers["Content-Security-Policy"], undefined, "no Origin/Referer → no CSP");
assert.match(uiPage.body, /streamline:ready/, "ui posts ready");
assert.match(uiPage.body, /streamline:size/, "ui posts size");
assert.match(uiPage.body, /streamline:close/, "ui posts close");
assert.match(uiPage.body, /fetch\('state'\)/, "ui reads the plugin's own state");
assert.match(uiPage.body, /\/api\/v1\/devices\//, "ui can drive Decaid's device connect");
assert.match(uiPage.body, /api\('mock'/, "ui can toggle the mock grinder");
assert.match(uiPage.body, /id="rpm"[^>]*step="10"/, "ui steps rpm by 10");
assert.doesNotMatch(uiPage.body, /id="apply"/, "ui has no Apply button");
assert.match(uiPage.body, /id="start"/, "ui has a Start button");
assert.match(uiPage.body, /id="stop"/, "ui has a Stop button");
assert.match(uiPage.body, /id="mock"[^>]*\shidden/, "ui hides the Mock button until told to show it");
assert.match(
  uiPage.body,
  /html,body\{[^}]*background:\s*transparent/,
  "ui leaves the html/body canvas transparent",
);
assert.ok(!/color-scheme/i.test(uiPage.body), "ui does not claim a colour scheme");

const framed = await plugin.__httpRequestHandler(uiRequest({ Origin: "http://localhost:8044" }));
assert.equal(
  framed.headers["Content-Security-Policy"],
  "frame-ancestors 'self' http://localhost:8044",
  "Origin → frame-ancestors",
);
const referred = await plugin.__httpRequestHandler(
  uiRequest({ referer: "http://localhost:8044/dashboard?x=1" }),
);
assert.equal(
  referred.headers["Content-Security-Policy"],
  "frame-ancestors 'self' http://localhost:8044",
  "Referer origin, header lookup case-insensitive",
);
const oddOrigin = await plugin.__httpRequestHandler(
  uiRequest({ Origin: "file:///tmp/page.html" }),
);
assert.equal(
  oddOrigin.headers["Content-Security-Policy"],
  undefined,
  "non-http(s) Origin → no CSP",
);
for (const bad of ["http://evil;script", "http://user:pw@host", "http://"]) {
  const hostile = await plugin.__httpRequestHandler(uiRequest({ Origin: bad }));
  assert.equal(
    hostile.headers["Content-Security-Policy"],
    undefined,
    `malformed Origin (${bad}) → no CSP`,
  );
}

const dark = await plugin.__httpRequestHandler(uiRequest({}, { theme: "dark" }));
assert.match(dark.body, /data-theme="dark"/, "dark theme");
const light = await plugin.__httpRequestHandler(uiRequest({}, { theme: "light" }));
assert.match(light.body, /data-theme="light"/, "light theme");

// The page in a stub DOM: message order, REST sequencing, close behaviour.
// `stateExtra` is merged into what the page's `state` read answers, read at
// the time of each request, so a test can change it while the page is open.
function openPage(html, search, href, stateExtra = {}) {
  const posts = [];
  const fetches = [];
  const assigned = [];
  const elements = new Map();
  const windowHandlers = {};
  const elementFor = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        value: "",
        textContent: "",
        handlers: {},
        addEventListener(type, handler) {
          (this.handlers[type] = this.handlers[type] || []).push(handler);
        },
        getBoundingClientRect: () => ({ width: 320, height: 240 }),
        click() {
          for (const handler of this.handlers.click || []) handler();
        },
      });
    }
    return elements.get(id);
  };
  const document = { getElementById: elementFor };
  const window = {
    parent: { postMessage: (message) => posts.push(message) },
    addEventListener(type, handler) {
      (windowHandlers[type] = windowHandlers[type] || []).push(handler);
    },
  };
  const location = { search, href, assign: (url) => assigned.push(url) };
  const fetchStub = (url, init = {}) => {
    fetches.push({ url, method: init.method || "GET", body: init.body });
    // The page reads the plugin's own `state` endpoint and posts to its action
    // endpoints; the stub answers both shapes.
    const body = /(^|\/)state$/.test(url)
      ? Object.assign(
          { connected: true, state: "idle", setting: "50", rpm: 90, mock: false },
          stateExtra,
        )
      : {};
    return Promise.resolve({
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    });
  };
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
  new Function("document", "window", "location", "fetch", "URL", "URLSearchParams", script)(
    document,
    window,
    location,
    fetchStub,
    URL,
    URLSearchParams,
  );
  return {
    posts,
    fetches,
    assigned,
    elementFor,
    resize() {
      for (const handler of windowHandlers.resize || []) handler();
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const overlayUrl =
  "http://decaid.local:8080/api/v1/plugins/xbloom-grinder.reaplugin/ui?embed=1&theme=dark";
const overlay = openPage(uiPage.body, "?embed=1&theme=dark", overlayUrl);
await flush();
assert.deepEqual(overlay.posts[0], { type: "streamline:ready" }, "ready posted first");
assert.deepEqual(
  overlay.posts[1],
  { type: "streamline:size", width: 320, height: 240 },
  "size posted after ready",
);
assert.equal(overlay.elementFor("grind").value, "50", "page loads the current grind");
assert.equal(overlay.elementFor("rpm").value, 90, "page loads the current rpm");
const beforeResize = overlay.posts.length;
overlay.resize();
assert.equal(overlay.posts.length, beforeResize + 1, "resize re-posts size");
assert.deepEqual(
  overlay.posts.at(-1),
  { type: "streamline:size", width: 320, height: 240 },
  "size payload",
);

// Start sends the grind and rpm shown on the page with the request.
overlay.elementFor("grind").value = "42";
overlay.elementFor("rpm").value = "100";
overlay.fetches.length = 0;
overlay.elementFor("start").click();
await flush();
assert.equal(
  overlay.fetches[0].method + " " + overlay.fetches[0].url,
  "POST start",
  "start posts to the start endpoint",
);
assert.equal(
  overlay.fetches[0].body,
  JSON.stringify({ setting: 42, rpm: 100 }),
  "start carries the page's grind and rpm",
);

overlay.elementFor("close").click();
assert.deepEqual(overlay.posts.at(-1), { type: "streamline:close" }, "embedded close posts close");
assert.deepEqual(overlay.assigned, [], "embedded close does not navigate");

const backTo = "http://decaid.local:8080/#/dashboard";
const pageMode = openPage(
  uiPage.body,
  "?returnTo=" + encodeURIComponent(backTo) + "&view=grinder",
  "http://decaid.local:8080/api/v1/plugins/xbloom-grinder.reaplugin/ui" +
    "?returnTo=" + encodeURIComponent(backTo) + "&view=grinder",
);
await flush();
pageMode.elementFor("close").click();
assert.deepEqual(pageMode.assigned, [backTo], "page close follows returnTo");
assert.equal(
  pageMode.posts.some((message) => message.type === "streamline:close"),
  false,
  "page close does not post close",
);

const evil = "javascript:alert(1)";
const bad = openPage(
  uiPage.body,
  "?returnTo=" + encodeURIComponent(evil),
  "http://decaid.local:8080/api/v1/plugins/xbloom-grinder.reaplugin/ui?returnTo=" +
    encodeURIComponent(evil),
);
await flush();
bad.elementFor("close").click();
assert.deepEqual(bad.assigned, ["/"], "a non-http returnTo is not followed");

// --- Storage-request fixes -----------------------------------------------

// Overlapping reads of the same key both settle: connect() loads the stored
// defaults while a settings read hits the same key, so a single-slot map would
// strand the connect read forever.
{
  let capturedFactory = null;
  const tried = [];
  const host = {
    log: () => {},
    emit: () => {},
    // Respond only when the test says so.
    storage: (cmd) => { if (cmd.type === "read") tried.push(cmd.key); },
    devices: { bindDriver: async (_id, f) => { capturedFactory = f; } },
  };
  const p = createPlugin(host);
  await p.onLoad();
  const h = capturedFactory.create({ id: "dup" });
  const connecting = h.connect(session); // issues storageRead("dup")
  await new Promise((resolve) => setTimeout(resolve, 0));
  const settingsPending = p.__httpRequestHandler({
    requestId: "dup-settings",
    endpoint: "device-settings",
    method: "GET",
    headers: {},
    query: { deviceId: "dup" },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(
    tried.filter((key) => key === "dup").length >= 2,
    "two reads of the same key are in flight",
  );
  p.onEvent({ name: "storageRead", payload: { key: "dup", value: null } });
  assert.equal((await settingsPending).status, 200, "the settings read settled");
  await connecting; // would hang without the per-key waiter queue
  assert.ok(true, "the overlapping connect read settled too");
  p.onUnload();
}

// A write whose confirmation never arrives is settled by onUnload, so an
// in-flight settings POST cannot hang across a reload.
{
  let p = null;
  let capturedFactory = null;
  const host = {
    log: () => {},
    emit: () => {},
    storage: (cmd) => {
      if (cmd.type === "read") {
        queueMicrotask(() =>
          p.onEvent({ name: "storageRead", payload: { key: cmd.key, value: null } }),
        );
      }
      // writes are never confirmed
    },
    devices: { bindDriver: async (_id, f) => { capturedFactory = f; } },
  };
  p = createPlugin(host);
  await p.onLoad();
  const h = capturedFactory.create({ id: "w" });
  await h.connect(session);
  const pending = p.__httpRequestHandler({
    requestId: "w-settings",
    endpoint: "device-settings",
    method: "POST",
    headers: {},
    query: { deviceId: "w" },
    body: { grind: 20, rpm: 80 },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  p.onUnload();
  assert.equal((await pending).status, 200, "the pending write settled on unload");
}

// --- Mock grinder ---------------------------------------------------------

// The toggle drives the real driver through a fake session, so the dashboard
// surfaces report a connected, controllable grinder without hardware.
{
  let mPlugin = null;
  let capturedFactory = null;
  const mockStore = new Map();
  const mockHost = {
    log: () => {},
    emit: () => {},
    storage: (cmd) => {
      if (cmd.type === "read") {
        const value = mockStore.has(cmd.key) ? mockStore.get(cmd.key) : null;
        queueMicrotask(() =>
          mPlugin.onEvent({ name: "storageRead", payload: { key: cmd.key, value } }),
        );
      } else {
        mockStore.set(cmd.key, cmd.data);
        queueMicrotask(() =>
          mPlugin.onEvent({ name: "storageWrite", payload: cmd.data }),
        );
      }
    },
    devices: { bindDriver: async (_id, f) => { capturedFactory = f; } },
  };
  mPlugin = createPlugin(mockHost);
  await mPlugin.onLoad();
  assert.ok(capturedFactory, "mock host bound the driver");

  const req = (endpoint, body, method = "POST") => ({
    requestId: endpoint, endpoint, method, headers: {}, body, query: {},
  });
  const state = async () =>
    JSON.parse((await mPlugin.__httpRequestHandler(req("state", undefined, "GET"))).body);

  assert.equal((await state()).mock, false, "mock is off by default");
  assert.equal((await state()).connected, false, "no grinder without the mock");

  const enabled = await mPlugin.__httpRequestHandler(req("mock", { on: true }));
  assert.equal(enabled.status, 200, "mock toggle accepted");
  assert.deepEqual(JSON.parse(enabled.body), { mock: true }, "mock toggle answer");
  let view = await state();
  assert.equal(view.mock, true, "mock reports on");
  assert.equal(view.connected, true, "mock reports connected");
  assert.equal(mockStore.get("mock"), "1", "mock flag persisted");

  const skinOf = async () =>
    JSON.parse(
      (await mPlugin.__httpRequestHandler({
        requestId: "skin", endpoint: "skin", method: "GET", headers: {}, query: {},
      })).body,
    ).surfaces.find((surface) => surface.kind === "header-button").text;
  assert.doesNotMatch(await skinOf(), /offline/i, "skin shows the mock grinder connected");

  await mPlugin.__httpRequestHandler(req("set-grind", { setting: 33 }));
  await mPlugin.__httpRequestHandler(req("rpm", { rpm: 110 }));
  view = await state();
  assert.equal(view.setting, "33", "mock set-grind applied");
  assert.equal(view.rpm, 110, "mock rpm applied");

  const off = await mPlugin.__httpRequestHandler(req("mock", { on: false }));
  assert.deepEqual(JSON.parse(off.body), { mock: false }, "mock toggle off");
  view = await state();
  assert.equal(view.mock, false, "mock reports off");
  assert.equal(view.connected, false, "mock off → disconnected");
  assert.equal(mockStore.get("mock"), "0", "mock off persisted");

  // A real binding supersedes a running mock.
  await mPlugin.__httpRequestHandler(req("mock", { on: true }));
  assert.equal((await state()).mock, true, "mock re-enabled");
  capturedFactory.create({ id: "real-device" });
  assert.equal((await state()).mock, false, "a real binding stops the mock");
}

// Turning the mock off hands the endpoints back to the real driver, so a mock
// cycle does not leave the plugin talking to a retired mock.
{
  let p = null;
  let factory = null;
  const store = new Map();
  const realWrites = [];
  const realSession = {
    gatt: {
      discoverServices: async () => [SERVICE],
      subscribe: async () => ({ unsubscribe: async () => {} }),
      writeWithoutResponse: async (_s, _c, data) =>
        realWrites.push(Buffer.from(data, "base64").toString("hex")),
      onDisconnect: () => {},
    },
    publish: async () => {},
    reportDisconnected: async () => {},
  };
  const host = {
    log: () => {},
    emit: () => {},
    storage: (cmd) => {
      if (cmd.type === "read") {
        const value = store.has(cmd.key) ? store.get(cmd.key) : null;
        queueMicrotask(() =>
          p.onEvent({ name: "storageRead", payload: { key: cmd.key, value } }),
        );
      } else {
        store.set(cmd.key, cmd.data);
        queueMicrotask(() =>
          p.onEvent({ name: "storageWrite", payload: cmd.data }),
        );
      }
    },
    devices: { bindDriver: async (_id, f) => { factory = f; } },
  };
  const call = (endpoint, body) =>
    p.__httpRequestHandler({
      requestId: endpoint, endpoint, method: "POST", headers: {}, body, query: {},
    });
  p = createPlugin(host);
  await p.onLoad();
  const real = factory.create({ id: "real-1" });
  await real.connect(realSession);
  await call("set-grind", { setting: 20 });
  assert.ok(realWrites.length > 0, "the real driver receives the set frame");

  await call("mock", { on: true });
  const mockWrites = realWrites.length;
  await call("set-grind", { setting: 21 });
  assert.equal(realWrites.length, mockWrites, "while mocked, the real driver is untouched");

  await call("mock", { on: false });
  const afterMock = JSON.parse(
    (await p.__httpRequestHandler({ endpoint: "state", method: "GET", headers: {}, query: {} })).body,
  );
  assert.equal(afterMock.connected, true, "live shows the real grinder again after the mock");
  await call("set-grind", { setting: 22 });
  assert.ok(
    realWrites.length > mockWrites,
    "after the mock is off, the real driver receives frames again",
  );
}

// --- Start, stop and how a run ended (this build) --------------------------

// A plugin of its own, with the short waits, and the calls a test needs.
// `timing` changes single waits; `logs` collects what the plugin logs.
async function loadPlugin(settings, stored = {}, timing = {}) {
  let p = null;
  let boundFactory = null;
  const logs = [];
  const kept = new Map(Object.entries(stored));
  const pluginHost = {
    xbloomTiming: Object.assign({}, FAST, timing),
    log: (line) => logs.push(String(line)),
    emit: () => {},
    storage: (cmd) => {
      if (cmd.type === "read") {
        const value = kept.has(cmd.key) ? kept.get(cmd.key) : null;
        queueMicrotask(() =>
          p.onEvent({ name: "storageRead", payload: { key: cmd.key, value } }),
        );
      } else {
        kept.set(cmd.key, cmd.data);
        queueMicrotask(() => p.onEvent({ name: "storageWrite", payload: cmd.data }));
      }
    },
    devices: { bindDriver: async (_id, f) => { boundFactory = f; } },
  };
  p = createPlugin(pluginHost);
  await p.onLoad(settings);
  const call = (endpoint, body, method = "POST", query = {}) =>
    p.__httpRequestHandler({
      requestId: endpoint, endpoint, method, headers: {}, body, query,
    });
  const state = async () => JSON.parse((await call("state", undefined, "GET")).body);
  const runLog = async () =>
    JSON.parse((await call("recording", undefined, "GET", { format: "json" })).body);
  return { plugin: p, create: (device) => boundFactory.create(device), call, state, runLog, logs };
}

const cmdOf = (hex) => parseInt(hex.slice(8, 10) + hex.slice(6, 8), 16);
const u32At = (hex, index) => Buffer.from(hex, "hex").readUInt32LE(index);

// A grinder on the other end of the link: it answers the frames the driver
// writes, a moment later, the way the machine was seen to. `start` is "run"
// (acknowledge, move, grind), "ack" (acknowledge only) or "silent"; `stop` is
// "report" or "silent".
function makeGrinder(behaviour = {}) {
  const grinder = {
    writes: [],
    published: [],
    start: behaviour.start || "run",
    stop: behaviour.stop || "report",
    notify: null,
    send(cmd, payload = []) {
      if (grinder.notify) grinder.notify(notifyFrame(cmd, payload));
    },
    cmds(from = 0) {
      return grinder.writes.slice(from).map(cmdOf);
    },
  };
  const answer = (cmd) => {
    if (cmd === 0x1fa4) grinder.send(0x1fa4);
    if (cmd === 0x0dac && grinder.start !== "silent") {
      grinder.send(0x0dac, [42, 0, 0, 0]);
      if (grinder.start === "run") {
        grinder.send(0x9e39, [42, 0, 0, 0]);
        setTimeout(() => grinder.send(0x9e4e, [42, 0, 0, 0]), 3);
      }
    }
    if (cmd === 0x0db1 && grinder.stop === "report") {
      grinder.send(0x0db1);
      grinder.send(0x9e3b);
    }
  };
  grinder.session = {
    gatt: {
      discoverServices: async () => [SERVICE],
      subscribe: async (_s, _c, cb) => {
        grinder.notify = cb;
        return { unsubscribe: async () => {} };
      },
      writeWithoutResponse: async (_s, _c, data) => {
        const hex = Buffer.from(data, "base64").toString("hex");
        grinder.writes.push(hex);
        setTimeout(() => answer(cmdOf(hex)), 1);
      },
      onDisconnect: () => {},
    },
    publish: async (snap) => grinder.published.push(snap),
    reportDisconnected: async () => {},
  };
  return grinder;
}

const until = async (test, what) => {
  for (let i = 0; i < 400; i++) {
    if (await test()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("timed out waiting for " + what);
};

// A connected grinder, running: started from the page's endpoint and grinding.
async function connected(behaviour, settings, timing) {
  const t = await loadPlugin(settings, {}, timing);
  const grinder = makeGrinder(behaviour);
  const driver = t.create({ id: "grinder-1", name: "XBLOOM" });
  await driver.connect(grinder.session);
  return Object.assign(t, { grinder, driver });
}
async function grinding(behaviour, settings, timing) {
  const t = await connected(behaviour, settings, timing);
  const started = await t.call("start", { setting: 42, rpm: 90 });
  assert.equal(started.status, 200, "start accepted");
  await until(async () => (await t.state()).state === "grinding", "grinding");
  return t;
}

// Connect opens with the session handshake, and start is refused without it.
{
  const t = await loadPlugin();
  const noGrinder = await t.call("start", { setting: 42, rpm: 90 });
  assert.equal(noGrinder.status, 503, "start without a grinder is refused");
  assert.match(JSON.parse(noGrinder.body).error, /No xBloom grinder/, "and says why");
  assert.equal((await t.call("stop")).status, 503, "stop without a grinder is refused");
  assert.equal((await t.call("start", {}, "GET")).status, 405, "start needs POST");
  assert.equal((await t.call("stop", {}, "GET")).status, 405, "stop needs POST");
}

// Start: the set frame with the page's values, then START carrying them. The
// run then ends by itself, and the state says so.
{
  const t = await connected();
  assert.equal(t.grinder.cmds()[0], 0x1fa4, "connect opens with the handshake");
  assert.equal((await t.state()).finished, null, "nothing has run yet");

  const before = t.grinder.writes.length;
  const started = await t.call("start", { setting: 42, rpm: 90 });
  assert.equal(started.status, 200, "start accepted");
  assert.deepEqual(t.grinder.cmds(before), [0x1f46, 0x0dac], "set, then START");
  const startFrame = t.grinder.writes.at(-1);
  assert.deepEqual(
    [u32At(startFrame, 10), u32At(startFrame, 14), u32At(startFrame, 18)],
    [1000, 42, 90],
    "START carries the grind and rpm",
  );
  assert.notEqual(JSON.parse(started.body).state, "idle", "the answer reports the run");

  await until(async () => (await t.state()).state === "grinding", "grinding");
  let view = await t.state();
  assert.equal(view.setting, "42", "the started grind is the current one");
  assert.equal(view.rpm, 90, "the started rpm is the current one");
  assert.equal(view.finished, null, "a run in progress has not ended");

  const again = await t.call("start", { setting: 42, rpm: 90 });
  assert.equal(again.status, 503, "a second start while running is refused");
  assert.match(JSON.parse(again.body).error, /already running/, "and says why");

  // The machine stops by itself with its stop report: the grind is done.
  t.grinder.send(0x9e3b);
  view = await t.state();
  assert.equal(view.state, "idle", "stop report → idle");
  assert.equal(view.finished, "done", "a run nobody stopped is done");
  assert.equal(t.grinder.published.at(-1).state, "idle", "Decaid is told it is idle");

  // The hopper-empty report can follow the stop report.
  t.grinder.send(0x9e45);
  assert.equal((await t.state()).finished, "empty", "hopper empty after the stop report");

  // The next start clears how the last run ended.
  await t.call("start", { setting: 42, rpm: 90 });
  assert.equal((await t.state()).finished, null, "a new run clears the last ending");
}

// The hopper-empty report alone also ends the run.
{
  const t = await grinding();
  t.grinder.send(0x9e45);
  const view = await t.state();
  assert.equal(view.state, "idle", "hopper empty → idle");
  assert.equal(view.finished, "empty", "and says the hopper is empty");
}

// A status report of idle ends the run the same way.
{
  const t = await grinding();
  t.grinder.send(0x1f57, [2, 0, 0, 0]);
  const view = await t.state();
  assert.equal(view.state, "idle", "status idle → idle");
  assert.equal(view.finished, "done", "and the run is done");
}

// Stop: the STOP frame, and the same stop report now reads as stopped.
{
  const t = await grinding();
  const before = t.grinder.writes.length;
  const stopped = await t.call("stop");
  assert.equal(stopped.status, 200, "stop accepted");
  assert.deepEqual(t.grinder.cmds(before), [0x0db1], "one STOP");
  const view = await t.state();
  assert.equal(view.state, "idle", "stopped → idle");
  assert.equal(view.finished, "stopped", "a run that was told to stop is stopped");
}

// A grinder that does not confirm the stop: STOP is sent twice, then it fails.
{
  const t = await grinding({ stop: "silent" });
  const before = t.grinder.writes.length;
  const stopped = await t.call("stop");
  assert.equal(stopped.status, 503, "an unconfirmed stop fails");
  assert.match(JSON.parse(stopped.body).error, /did not confirm the stop/, "and says so");
  assert.deepEqual(t.grinder.cmds(before), [0x0db1, 0x0db1], "STOP was sent twice");
}

// A grinder that does not answer START: sent twice, then the start fails and
// nothing is reported as running.
{
  const t = await connected({ start: "silent" });
  const before = t.grinder.writes.length;
  const started = await t.call("start", { setting: 42, rpm: 90 });
  assert.equal(started.status, 503, "an unanswered start fails");
  assert.match(JSON.parse(started.body).error, /did not answer START/, "and says so");
  assert.deepEqual(t.grinder.cmds(before), [0x1f46, 0x0dac, 0x0dac], "START was sent twice");
  assert.equal((await t.state()).state, "idle", "nothing is running");
}

// START acknowledged, but the burr never moves: also a failed start.
{
  const t = await connected({ start: "ack" });
  const started = await t.call("start", { setting: 42, rpm: 90 });
  assert.equal(started.status, 503, "an acknowledged start that does not move fails");
  assert.match(JSON.parse(started.body).error, /acknowledged START but did not start/);
  assert.equal((await t.state()).state, "idle", "nothing is running");
}

// Values outside the grinder's range never reach it.
{
  const t = await connected();
  const before = t.grinder.writes.length;
  assert.equal((await t.call("start", { setting: 81, rpm: 90 })).status, 400, "grind 81 refused");
  assert.equal((await t.call("start", { setting: 42, rpm: 0 })).status, 400, "rpm 0 refused");
  assert.equal(t.grinder.writes.length, before, "nothing was written");
}

// Decaid's own start (the startStop capability) runs on the values last set,
// whatever payload the host passes.
{
  const t = await connected();
  await t.driver.setGrindSetting("33");
  await t.driver.setRpm(110);
  await t.driver.start({ anything: true });
  const startFrame = t.grinder.writes.findLast((hex) => cmdOf(hex) === 0x0dac);
  assert.deepEqual(
    [u32At(startFrame, 14), u32At(startFrame, 18)],
    [33, 110],
    "host start uses the stored grind and rpm",
  );
  await until(async () => (await t.state()).state === "grinding", "grinding");
  await t.driver.stop();
  assert.equal((await t.state()).finished, "stopped", "host stop reads as stopped");
}

// A STOP that lands while the machine is still moving the burr is acknowledged
// and then dropped: the grind begins anyway. The driver sees that, sends STOP
// again, and the run still reads as stopped, not as done.
{
  const t = await connected();
  await t.call("start", { setting: 42, rpm: 90 });
  assert.equal((await t.state()).state, "busy", "the burr is still moving");
  const before = t.grinder.writes.length;
  const stopped = await t.call("stop");
  assert.equal(stopped.status, 200, "stop accepted");
  assert.deepEqual(t.grinder.cmds(before), [0x0db1, 0x0db1], "STOP was sent again");
  const view = await t.state();
  assert.equal(view.state, "idle", "stopped in the end");
  assert.equal(view.finished, "stopped", "a run stopped on the second STOP is stopped");
}

// A machine that reported itself asleep gets the handshake again before START.
{
  const t = await connected();
  t.grinder.send(0x1f49);
  const before = t.grinder.writes.length;
  const started = await t.call("start", { setting: 42, rpm: 90 });
  assert.equal(started.status, 200, "start goes ahead on a sleeping machine");
  assert.deepEqual(
    t.grinder.cmds(before),
    [0x1fa4, 0x1f46, 0x0dac],
    "handshake to wake it, then set and START",
  );
}

// --- The control page says how a run ended ---------------------------------

for (const [finished, text] of [
  ["done", "Grinding done"],
  ["empty", "Grinding done · hopper empty"],
  ["stopped", "Stopped"],
]) {
  const page = openPage(uiPage.body, "?embed=1&theme=dark", overlayUrl, { finished });
  await flush();
  page.elementFor("start").click();
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(page.elementFor("note").textContent, text, "page note for " + finished);
}

// --- The Mock button is for development ------------------------------------

// The page keeps it hidden unless the state says it is available.
{
  const hiddenPage = openPage(uiPage.body, "?embed=1&theme=dark", overlayUrl);
  await flush();
  assert.equal(hiddenPage.elementFor("mock").hidden, true, "Mock button hidden by default");
  const shownPage = openPage(uiPage.body, "?embed=1&theme=dark", overlayUrl, {
    mockAvailable: true,
  });
  await flush();
  assert.equal(shownPage.elementFor("mock").hidden, false, "Mock button shown when available");
}

// It is available with the plugin's Mock setting on, and while a mock runs.
{
  const off = await loadPlugin();
  assert.equal((await off.state()).mockAvailable, false, "not available by default");
  await off.call("mock", { on: true });
  assert.equal((await off.state()).mockAvailable, true, "available while a mock runs");
  await off.call("mock", { on: false });
  assert.equal((await off.state()).mockAvailable, false, "and gone again with the mock off");

  // The setting on, with a mock that was switched off earlier.
  const on = await loadPlugin({ MockGrinder: true }, { mock: "0" });
  const view = await on.state();
  assert.equal(view.mock, false, "the stored choice keeps the mock off");
  assert.equal(view.mockAvailable, true, "available with the Mock setting on");
}

// The mock grinder runs out of beans by itself, like the machine.
{
  const t = await loadPlugin();
  await t.call("mock", { on: true });
  const started = await t.call("start", { setting: 42, rpm: 90 });
  assert.equal(started.status, 200, "the mock grinder starts");
  await until(async () => (await t.state()).state === "grinding", "mock grinding");
  await until(async () => (await t.state()).state === "idle", "mock run ending");
  assert.equal((await t.state()).finished, "empty", "the mock run ends with the hopper empty");
  await t.call("mock", { on: false });
}

// --- Time limit: a run that does not end is stopped -------------------------

// One "second" of the limit lasts 4 ms here, so a 5 s limit is 20 ms.
const QUICK = { second: 4, limitRetry: 20, recordTail: 15 };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The setting: 60 s when absent, off at 0, otherwise kept between 5 and 600.
for (const [setting, seconds] of [
  [undefined, 60], [null, 60], ["", 60], ["abc", 60], [60, 60], ["45", 45],
  [0, 0], [-3, 0], [1, 5], [4.4, 5], [30.6, 31], [601, 600], [100000, 600],
]) {
  const t = await loadPlugin(setting === undefined ? undefined : { StopAfterSeconds: setting });
  assert.equal((await t.state()).stopAfter, seconds, "limit for the setting " + String(setting));
}
{
  const manifest = JSON.parse(
    readFileSync(join(root, "xbloom-grinder.reaplugin/manifest.json"), "utf8"),
  );
  assert.equal(manifest.settings.StopAfterSeconds.default, 60, "the manifest's default is 60 s");
  assert.equal(manifest.settings.StopAfterSeconds.type, "number", "and it is a number");
  assert.ok(manifest.api.some((entry) => entry.id === "recording"), "the run log is an endpoint");
  assert.match(source, new RegExp('VERSION = "' + manifest.version.replace(/\./g, "\\.") + '"'),
    "plugin.js carries the manifest's version");
}

// A run that never ends by itself (the empty hopper) is stopped at the limit.
{
  const t = await grinding({}, { StopAfterSeconds: 5 }, QUICK);
  const before = t.grinder.writes.length;
  assert.equal((await t.state()).finished, null, "the run is going");
  await until(async () => (await t.state()).state === "idle", "the limit stopping the run");
  assert.equal(t.grinder.cmds(before).filter((cmd) => cmd === 0x0db1).length, 1, "one STOP sent");
  const view = await t.state();
  assert.equal(view.finished, "limit", "the ending names the time limit");
  assert.equal(view.stopAfter, 5, "and the state carries the limit");
  assert.ok(t.logs.some((line) => /still running after 5 s/.test(line)), "and it is logged");
  // The next run starts clean and gets its own limit. (The pause lets the
  // stop finish checking that the grinder stayed stopped.)
  await pause(50);
  const again = await t.call("start", { setting: 42, rpm: 90 });
  assert.equal(again.status, 200, "the grinder starts again afterwards");
  assert.equal((await t.state()).finished, null, "a new run clears the ending");
  await until(async () => (await t.state()).finished === "limit", "the second run's limit");
}

// A run that ends by itself before the limit is not touched.
{
  const t = await grinding({}, { StopAfterSeconds: 5 }, QUICK);
  const before = t.grinder.writes.length;
  t.grinder.send(0x9e3b);
  assert.equal((await t.state()).finished, "done", "it ended by itself");
  await pause(60);
  assert.deepEqual(t.grinder.cmds(before), [], "no STOP is sent after a run that ended");
  assert.equal((await t.state()).finished, "done", "and the ending stays");
}

// A run stopped from the page before the limit is "stopped", and stays so.
{
  const t = await grinding({}, { StopAfterSeconds: 30 }, QUICK);
  assert.equal((await t.call("stop")).status, 200, "stop accepted");
  const before = t.grinder.writes.length;
  await pause(180);
  assert.deepEqual(t.grinder.cmds(before), [], "the limit does nothing after a stop");
  assert.equal((await t.state()).finished, "stopped", "a stop from the page reads stopped");
}

// With the limit off, nothing stops the run.
{
  const t = await grinding({}, { StopAfterSeconds: 0 }, QUICK);
  const before = t.grinder.writes.length;
  await pause(120);
  assert.deepEqual(t.grinder.cmds(before), [], "no STOP with the limit off");
  assert.equal((await t.state()).state, "grinding", "the run goes on");
}

// The limit counts from when grinding begins, not from the burr's travel.
{
  const t = await connected({}, { StopAfterSeconds: 10 }, QUICK); // 40 ms
  t.grinder.send(0x9e39, [42, 0, 0, 0]);
  assert.equal((await t.state()).state, "busy", "the burr is moving");
  await pause(25);
  t.grinder.send(0x9e4e, [42, 0, 0, 0]);
  await pause(25);
  assert.equal((await t.state()).state, "grinding", "50 ms after the first movement it still grinds");
  await until(async () => (await t.state()).finished === "limit", "the limit, from grinding");
}

// A run started with the knob (movement nobody here asked for) is limited too,
// and so is one that moves but never reports grinding.
{
  const t = await connected({}, { StopAfterSeconds: 5 }, QUICK);
  t.grinder.send(0x9e3a);
  assert.equal((await t.state()).state, "grinding", "the knob started it");
  await until(async () => (await t.state()).finished === "limit", "a knob run's limit");

  // (The pause lets that stop finish checking that the grinder stayed stopped,
  // so that it is this run's own limit that ends it.)
  await pause(50);
  const before = t.grinder.writes.length;
  t.grinder.send(0x9e39, [42, 0, 0, 0]);
  assert.equal((await t.state()).state, "busy", "moving, never grinding");
  await pause(10);
  assert.deepEqual(t.grinder.cmds(before), [], "not stopped before its limit");
  await until(async () => (await t.state()).state === "idle", "a stuck move's limit");
  assert.equal((await t.state()).finished, "limit", "it is the limit that ended it");
}

// A grinder already grinding when the tablet connects (the plugin was
// reloaded mid-run) is picked up by its status report and limited.
{
  const t = await connected({}, { StopAfterSeconds: 5 }, QUICK);
  t.grinder.send(0x1f57, [0x22, 0, 0, 0]);
  assert.equal((await t.state()).state, "grinding", "status says grinding");
  await until(async () => (await t.state()).finished === "limit", "the limit after a reconnect");
}

// The grinder ignores the first STOP: the limit's stop is sent again.
{
  const t = await grinding({ stop: "silent" }, { StopAfterSeconds: 5 }, QUICK);
  const before = t.grinder.writes.length;
  await until(
    async () => t.grinder.cmds(before).filter((cmd) => cmd === 0x0db1).length >= 1,
    "the first STOP",
  );
  t.grinder.stop = "report";
  await until(async () => (await t.state()).state === "idle", "the repeated STOP");
  assert.equal((await t.state()).finished, "limit", "still the time limit's ending");
}

// It never confirms a stop: the plugin tries five times, then leaves it, and
// the state goes on saying that it runs.
{
  const t = await grinding({ stop: "silent" }, { StopAfterSeconds: 5 },
    Object.assign({}, QUICK, { stopWait: 10, limitRetry: 10 }));
  const before = t.grinder.writes.length;
  await until(
    async () => t.logs.some((line) => /did not stop after 5 tries/.test(line)),
    "the plugin giving up",
  );
  const stops = t.grinder.cmds(before).filter((cmd) => cmd === 0x0db1).length;
  assert.equal(stops, 10, "five tries of two STOPs each");
  await pause(80);
  assert.equal(t.grinder.cmds(before).filter((cmd) => cmd === 0x0db1).length, stops,
    "and no more after that");
  const view = await t.state();
  assert.equal(view.state, "grinding", "the state does not claim a stop");
  assert.equal(view.finished, null, "nor an ending");
}

// A lost link ends the limit: nothing is written to a grinder that is gone.
{
  const t = await grinding({}, { StopAfterSeconds: 5 }, QUICK);
  const before = t.grinder.writes.length;
  t.driver.disconnect();
  await pause(60);
  assert.deepEqual(t.grinder.cmds(before), [], "no STOP after a disconnect");
}

// Unloading the plugin ends it too.
{
  const t = await grinding({}, { StopAfterSeconds: 5 }, QUICK);
  const before = t.grinder.writes.length;
  t.plugin.onUnload();
  await pause(60);
  assert.deepEqual(t.grinder.cmds(before), [], "no STOP after the plugin unloads");
}

// The mock grinder is limited like a real one.
{
  const t = await loadPlugin({ StopAfterSeconds: 5 }, {},
    Object.assign({}, QUICK, { mockGrind: 2000 }));
  await t.call("mock", { on: true });
  assert.equal((await t.call("start", { setting: 42, rpm: 90 })).status, 200, "the mock starts");
  await until(async () => (await t.state()).finished === "limit", "the mock run's limit");
  await t.call("mock", { on: false });
}

// The page says so, and gives the limit; it also follows a run that was
// already going when it opened, and reports a limit stop it did not watch.
{
  const page = openPage(uiPage.body, "?embed=1&theme=dark", overlayUrl, {
    finished: "limit", stopAfter: 60,
  });
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(page.elementFor("note").textContent, "Stopped after 60 s \u00b7 check the hopper",
    "a limit stop is reported when the page opens");
  page.elementFor("start").click();
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(page.elementFor("note").textContent, "Stopped after 60 s \u00b7 check the hopper",
    "and after a run the page watched");

  for (const finished of ["done", "empty", "stopped"]) {
    const quiet = openPage(uiPage.body, "?embed=1&theme=dark", overlayUrl, { finished });
    for (let i = 0; i < 5; i++) await flush();
    assert.equal(quiet.elementFor("note").textContent, "", "no note on opening for " + finished);
  }

  const running = { state: "grinding", finished: null, stopAfter: 60 };
  const watcher = openPage(uiPage.body, "?embed=1&theme=dark", overlayUrl, running);
  for (let i = 0; i < 5; i++) await flush();
  assert.match(watcher.elementFor("state").textContent, /grinding/, "the page shows the run");
  running.state = "idle";
  running.finished = "limit";
  await until(
    async () => watcher.elementFor("note").textContent !== "",
    "the page noticing the run end",
  );
  assert.equal(watcher.elementFor("note").textContent,
    "Stopped after 60 s \u00b7 check the hopper", "a run it did not start is reported too");
}

// --- Run log -----------------------------------------------------------------

const frameCmds = (run) => run.frames.concat(run.lastFrames).map((f) => f.dir + cmdOf(f.hex).toString(16));

// Nothing recorded yet.
{
  const t = await loadPlugin(undefined, {}, QUICK);
  const empty = await t.call("recording", undefined, "GET");
  assert.equal(empty.status, 200, "the run log answers");
  assert.match(empty.headers["Content-Type"], /^text\/plain/, "as plain text");
  assert.match(empty.body, /No run has been recorded/, "and says when there is none");
  assert.match(empty.body, /plugin \d+\.\d+\.\d+ /, "with the plugin's version");
  assert.equal((await t.call("recording", {}, "POST")).status, 405, "the run log needs GET");
  assert.deepEqual((await t.runLog()).runs, [], "no runs as JSON either");
}

// A run from the page: the set and START that began it, what the grinder
// answered, and how it ended, with frames that follow the ending.
{
  const t = await grinding({}, { StopAfterSeconds: 0 }, QUICK);
  let log = await t.runLog();
  assert.equal(log.runs.length, 1, "the run in progress is in the log");
  assert.equal(log.runs[0].ended, null, "and not ended");
  assert.match((await t.call("recording", undefined, "GET")).body, /== still running/, "text says so");

  t.grinder.send(0x9e4b, [1, 2, 3, 4]); // a heartbeat: ignored by the driver, kept here
  t.grinder.send(0x9e3b);
  t.grinder.send(0x9e45); // the empty report, after the stop report
  log = await t.runLog();
  const run = log.runs[0];
  assert.equal(run.by, "tablet", "started from the tablet");
  assert.equal(run.grind, 42, "with its grind");
  assert.equal(run.rpm, 90, "and rpm");
  assert.equal(run.mock, false, "on a real grinder");
  const seen = frameCmds(run);
  for (const wanted of [">1f46", ">dac", "<dac", "<9e39", "<9e4e", "<9e4b", "<9e3b", "<9e45"]) {
    assert.ok(seen.includes(wanted), "the log has " + wanted);
  }
  assert.ok(seen.indexOf(">1f46") < seen.indexOf(">dac"), "in the order they happened");
  assert.ok(seen.indexOf("<9e3b") < seen.indexOf("<9e45"), "frames after the ending belong to the run");
  assert.ok(run.frames.every((f, i) => i === 0 || f.t >= run.frames[i - 1].t), "times go up");
  const heartbeat = run.frames.find((f) => cmdOf(f.hex) === 0x9e4b);
  assert.match(heartbeat.hex, /^5802014b9e/, "the whole frame is kept");
  assert.equal(run.summary["< 9e4b"].count, 1, "the summary counts each kind of frame");
  assert.deepEqual(run.summary["< 9e4b"].payloads, { "01020304": 1 }, "with its payloads");
  assert.equal(run.ended, "done", "the ending at the stop report");

  const text = (await t.call("recording", undefined, "GET")).body;
  assert.match(text, /== Run 1: started \S+ by the tablet, grind 42, rpm 90, limit off/, "text header");
  assert.match(text, /== ended after \d+\.\d s: the grinder stopped by itself/, "text ending");
  assert.match(text, /\n +-?\d+\.\d{3} > 0dac 580101ac0d/, "a written frame as a line");
  assert.match(text, /\n +\d+\.\d{3} < 9e4b 5802014b9e/, "a notified frame as a line");
  assert.match(text, /-- summary of run 1/, "and the summary");
  assert.match(text, /< 9e4b x1 .* 01020304 x1/, "with the heartbeat's payload");

  // After the tail, later frames are no longer part of it.
  await pause(40);
  t.grinder.send(0x9e4a, [9, 9, 9, 9]);
  log = await t.runLog();
  assert.equal(log.runs.length, 1, "still one run");
  assert.ok(!frameCmds(log.runs[0]).includes("<9e4a"), "a frame long after the run is not in it");
}

// Each ending is named, and a run started with the knob says so. The frames
// from just before a run are kept with it.
{
  const t = await connected({}, { StopAfterSeconds: 5 }, QUICK);
  t.grinder.send(0x9e4a, [7, 0, 0, 0]); // before the run
  t.grinder.send(0x9e3a);
  await until(async () => (await t.state()).finished === "limit", "the limit");
  let log = await t.runLog();
  assert.equal(log.runs[0].by, "grinder", "a knob start is marked");
  assert.equal(log.runs[0].ended, "limit", "a limit ending is recorded");
  assert.equal(log.runs[0].limitSeconds, 5, "with the limit in force");
  assert.ok(frameCmds(log.runs[0]).includes("<9e4a"), "the frame before the run is kept");
  assert.ok(log.runs[0].frames[0].t <= 0, "at a time before the start");
  assert.ok(frameCmds(log.runs[0]).includes(">db1"), "and the plugin's STOP is in it");
  assert.match((await t.call("recording", undefined, "GET")).body,
    /stopped by the plugin's time limit/, "the text names the limit");

  // A second run, stopped from the page; then one that ends with an empty hopper.
  await pause(50);
  await t.call("start", { setting: 30, rpm: 60 });
  await until(async () => (await t.state()).state === "grinding", "grinding");
  await t.call("stop");
  await pause(50);
  await t.call("start", { setting: 31, rpm: 70 });
  await until(async () => (await t.state()).state === "grinding", "grinding");
  t.grinder.send(0x9e45);
  log = await t.runLog();
  assert.deepEqual(log.runs.map((run) => run.ended), ["limit", "stopped", "empty"], "three endings");
  assert.deepEqual(log.runs.map((run) => run.number), [1, 2, 3], "numbered in order");
  assert.deepEqual(log.runs.map((run) => run.grind), [50, 30, 31], "each with its grind");

  // A link that goes away ends the recording as well.
  await pause(50);
  await t.call("start", { setting: 32, rpm: 70 });
  t.driver.disconnect();
  log = await t.runLog();
  assert.equal(log.runs.at(-1).ended, "disconnected", "a lost link is an ending");
}

// A start the grinder never answers is recorded with its reason. (The limit
// is off: at this test's pace it would end before the two START attempts do.)
{
  const t = await connected({ start: "silent" }, { StopAfterSeconds: 0 }, QUICK);
  assert.equal((await t.call("start", { setting: 42, rpm: 90 })).status, 503, "the start fails");
  const run = (await t.runLog()).runs[0];
  assert.match(run.ended, /^the start failed: The grinder did not answer START/, "with the reason");
  assert.equal(frameCmds(run).filter((cmd) => cmd === ">dac").length, 2, "and both STARTs");
}
{
  const t = await connected({ start: "ack" }, { StopAfterSeconds: 0 }, QUICK);
  assert.equal((await t.call("start", { setting: 42, rpm: 90 })).status, 503, "the start fails");
  assert.match((await t.runLog()).runs[0].ended,
    /^the start failed: The grinder acknowledged START/, "an acknowledged start names its reason");
}

// Only the last four runs are kept.
{
  const t = await connected({}, { StopAfterSeconds: 0 }, QUICK);
  for (let i = 0; i < 6; i++) {
    t.grinder.send(0x9e3a);
    t.grinder.send(0x9e3b);
  }
  const log = await t.runLog();
  assert.deepEqual(log.runs.map((run) => run.number), [3, 4, 5, 6], "the last four runs");
}

// A long run keeps its beginning and its end; the summary counts everything.
{
  const t = await connected({}, { StopAfterSeconds: 0 }, QUICK);
  t.grinder.send(0x9e3a);
  for (let i = 0; i < 700; i++) t.grinder.send(0x9e4b, [i % 10, 0, 0, 0]);
  t.grinder.send(0x9e3b);
  const run = (await t.runLog()).runs[0];
  assert.equal(run.frames.length, 560, "the first 560 frames");
  assert.equal(run.lastFrames.length, 40, "and the last 40");
  // 702 frames of the run, and the handshake and its answer from just before.
  assert.equal(run.frames.length + run.leftOut + run.lastFrames.length, 704, "nothing uncounted");
  assert.equal(cmdOf(run.lastFrames.at(-1).hex), 0x9e3b, "the ending is among the last");
  const kind = run.summary["< 9e4b"];
  assert.equal(kind.count, 700, "the summary counts every heartbeat");
  assert.equal(Object.keys(kind.payloads).length, 6, "lists six payloads");
  assert.equal(kind.others, 700 - 6 * 70, "and counts the rest");
  const text = (await t.call("recording", undefined, "GET")).body;
  assert.match(text, /\.\.\. 104 frames left out here/, "the text says what is left out");
  assert.match(text, /others x280/, "and the summary line has the rest");
}

// A notification that is not a frame is kept as it came, and breaks nothing.
{
  const t = await connected({}, { StopAfterSeconds: 0 }, QUICK);
  t.grinder.send(0x9e3a);
  t.grinder.notify("not base64 at all!");
  t.grinder.notify(Buffer.from([1, 2, 3]).toString("base64"));
  t.grinder.send(0x9e3b);
  const run = (await t.runLog()).runs[0];
  assert.ok(run.frames.some((f) => f.hex === null && f.raw === "not base64 at all!"), "kept as text");
  assert.ok(run.frames.some((f) => f.hex === "010203"), "short bytes kept as hex");
  assert.equal(run.summary["< ????"].count, 2, "both counted as unknown");
  assert.match((await t.call("recording", undefined, "GET")).body, /\(not a frame\) not base64/, "in the text");
  assert.equal(run.ended, "done", "and the run still ends");
}

// The page's Run log button shows the text and hides it again.
{
  const page = openPage(uiPage.body, "?embed=1&theme=dark", overlayUrl);
  await flush();
  const posted = page.posts.length;
  page.elementFor("log").click();
  for (let i = 0; i < 5; i++) await flush();
  assert.ok(page.fetches.some((f) => f.url === "recording" && f.method === "GET"), "it reads the run log");
  assert.equal(page.elementFor("logbox").hidden, false, "and shows it");
  assert.equal(page.elementFor("log").textContent, "Hide log", "the button offers to hide it");
  assert.ok(page.posts.slice(posted).some((m) => m.type === "streamline:size"), "the new size is reported");
  page.elementFor("copy").click();
  await flush();
  assert.match(page.elementFor("note").textContent, /copied|Select the text/, "Copy answers");
  page.elementFor("log").click();
  await flush();
  assert.equal(page.elementFor("logbox").hidden, true, "a second press hides it");
  assert.match(uiPage.body, /<div id="logbox" hidden>/, "and it starts hidden");
}

// --- Two frames in one notification ------------------------------------------

// Frames as a physical grinder sent them (copied from a run log), with their
// true length byte and checksum.
const REAL = {
  heartbeat: "5802074b9e10000000c100000000fd32",
  heartbeat2: "580207155010000000c10000000016b5",
  statusGrinding: "580207571f10000000c122000000b399",
  grindStart: "5802073a9e0c000000c1ec0c",
  reached: "5802074e9e10000000c1500000002fec",
  noBeans: "580207459e0c000000c15404",
  stopped: "5802073b9e0c000000c13993",
};
const joinedNote = (...names) =>
  Buffer.from(names.map((name) => REAL[name]).join(""), "hex").toString("base64");

// The report behind a heartbeat is read: as the grinder sent it, the
// "grinding" status came in the same notification as a heartbeat.
{
  const t = await connected({}, { StopAfterSeconds: 0 }, QUICK);
  t.grinder.notify(joinedNote("heartbeat", "statusGrinding"));
  assert.equal((await t.state()).state, "grinding", "a status behind a heartbeat is read");

  // The end of the run behind a heartbeat: without this the page would go on
  // saying that it grinds.
  t.grinder.notify(joinedNote("heartbeat2", "stopped"));
  let view = await t.state();
  assert.equal(view.state, "idle", "a stop report behind a heartbeat ends the run");
  assert.equal(view.finished, "done", "as a run that ended by itself");

  // Three in one, and the empty-hopper report last.
  await pause(30);
  t.grinder.notify(joinedNote("reached", "heartbeat2", "grindStart"));
  assert.equal((await t.state()).state, "grinding", "the frames before a heartbeat still count");
  t.grinder.notify(joinedNote("heartbeat", "heartbeat2", "noBeans"));
  view = await t.state();
  assert.equal(view.state, "idle", "the third frame of a notification is read");
  assert.equal(view.finished, "empty", "and it is the empty-hopper report");

  // The run log lists them one by one, and says which came together.
  const run = (await t.runLog()).runs[0];
  const lines = run.frames.filter((f) => f.t >= 0);
  assert.deepEqual(lines.map((f) => cmdOf(f.hex).toString(16)), ["9e4b", "1f57", "5015", "9e3b"],
    "each frame has its own line");
  assert.deepEqual(lines.map((f) => !!f.joined), [false, true, false, true], "joined frames are marked");
  assert.equal(lines[1].hex, REAL.statusGrinding, "each with its own bytes");
  assert.deepEqual(run.summary["< 1f57"].payloads, { "22000000": 1 }, "and its own payload in the summary");
  assert.match((await t.call("recording", undefined, "GET")).body,
    /< 1f57 580207571f10000000c122000000b399  \(same notification as the line above\)/,
    "the text marks it too");
}

// A stop waits for the stop report, also when it comes behind a heartbeat.
{
  const t = await grinding({ stop: "silent" }, { StopAfterSeconds: 0 }, QUICK);
  const stopping = t.call("stop");
  await until(async () => t.grinder.cmds().includes(0x0db1), "the STOP being written");
  t.grinder.notify(joinedNote("heartbeat", "stopped"));
  assert.equal((await stopping).status, 200, "the stop is confirmed by the joined report");
  assert.equal((await t.state()).finished, "stopped", "and reads as stopped");
}

// Bytes that do not divide into whole frames are read as one frame, as before.
{
  const t = await connected({}, { StopAfterSeconds: 0 }, QUICK);
  const odd = Buffer.from(REAL.grindStart + "5802", "hex").toString("base64");
  t.grinder.notify(odd);
  assert.equal((await t.state()).state, "grinding", "a frame with stray bytes after it is still read");
  const cut = Buffer.from(REAL.heartbeat + REAL.stopped.slice(0, 12), "hex").toString("base64");
  t.grinder.notify(cut);
  assert.equal((await t.state()).state, "grinding", "half a frame is not acted on");
  const run = (await t.runLog()).runs[0];
  assert.ok(run.frames.some((f) => f.hex === REAL.heartbeat + REAL.stopped.slice(0, 12)),
    "and is kept whole in the run log");
}

// Nothing may be left waiting: every plugin made here is unloaded.
for (const made of everyPlugin) made.onUnload();

console.log("check_plugin: OK (BLE writes match the observed device behavior)");
