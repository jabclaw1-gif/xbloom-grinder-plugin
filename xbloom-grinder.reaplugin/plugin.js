// xBloom Studio grinder BLE driver for Decaid.
//
// Protocol derived by observing BLE traffic between the grinder and an Android
// device; validated against the live device (see README.md). Frame envelope:
//   58 <dir> <type> <cmd:u16-LE> <len> 00 00 00 <flag> <body> <crc16-LE>
// CRC16 = Kermit (poly 0x1021, init 0x0000, reflected, no xorout).
//
// TODO(uuid): confirm these stay stable across firmware; read from the
// live device (macOS/CoreBluetooth, firmware V12.0D.500).
// Any accepted BLE alias (16/32/128-bit) works; the host normalizes to 128-bit.
const SERVICE_UUID = "0000e0ff-3c17-d293-8e48-14fe2e4da212"; // xBloom vendor service
const WRITE_UUID = "0000ffe1-0000-1000-8000-00805f9b34fb"; //   write-without-response
const NOTIFY_UUID = "0000ffe2-0000-1000-8000-00805f9b34fb"; //  notify

function createPlugin(host) {
  "use strict";

  const GRIND_MIN = 1;
  const GRIND_MAX = 80;
  const RPM_MIN = 60;
  const RPM_MAX = 120;
  // The motor only resolves 10 rpm (60, 70, … 120).
  const RPM_STEP = 10;
  const DEFAULT_GRIND = 50;
  const DEFAULT_RPM = 60;

  const VERSION = "1.2.6";
  const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  // Heartbeats: never logged or acted on.
  const CMD_HEARTBEAT = [0x9e4b, 0x9e4a, 0x5015];
  // Burr motion: 0x9e39 ticks the position while moving to the requested grind
  // size (persists across runs); 0x0dac is the START ack carrying the position.
  const CMD_MOVING = [0x9e39, 0x0dac];
  // Grinding has actually begun: 0x9e4e = target reached, 0x9e3a = grind start.
  const CMD_GRIND_START = [0x9e4e, 0x9e3a];
  const CMD_STATUS = 0x1f57;
  const STATUS_GRINDING = 0x22;
  const STATUS_IDLE = 2;
  // 0x9e3b = stopped (commanded or autonomous); 0x9e45 = hopper empty (no
  // beans) — the device stops itself and flashes a "beans" message; 0x0db1 =
  // reply to a commanded STOP.
  const CMD_STOPPED = [0x9e3b, 0x0db1];
  const CMD_NO_BEANS = 0x9e45;
  const CMD_SET_ACK = [0x1f46]; // set grind/rpm acknowledgement
  const CMD_MANUAL_GRIND = 0x1fa9;
  const CMD_MANUAL_RPM = 0x1faa;
  // Commands the driver writes. 0x1fa4 (8100) is the session handshake the
  // vendor app sends right after connecting: the machine ignores every other
  // command until it has seen it. 0x1f46 (8006) opens the machine's grind page
  // and stores grind/rpm; 0x0dac (3500) starts and 0x0db1 (3505) stops.
  const CMD_HANDSHAKE = 0x1fa4;
  const CMD_SET = 0x1f46;
  const CMD_START = 0x0dac;
  const CMD_STOP = 0x0db1;
  // Sleep reports: a sleeping machine keeps the link but ignores commands.
  const CMD_SLEEPING = 0x1f49;
  const CMD_AWAKE = 0x1f4b;
  const STATUS_HOME = 1;

  // Waits, in milliseconds. A command that arrives while the machine is still
  // changing page is acknowledged and then dropped, so START is paced rather
  // than sent straight after the set. start() stays under the host's 10 s
  // invocation budget in the worst case (wake + settle + two START attempts).
  // host.xbloomTiming is a test seam; Decaid does not provide it.
  const T = {
    handshakeAck: 1500, // wait for the 0x1fa4 acknowledgement on connect
    handshakeSettle: 200, // then let the first status push land
    wake: 1500, // wait for the machine to report awake
    pageSettle: 2000, // between the set (grind page opens) and START
    startWait: 2000, // wait for movement after each START
    stopWait: 1500, // wait for the stop report after each STOP
    stopVerify: 700, // then check it did not start again
    mockMove: 600, // mock: burr travel
    mockGrind: 8000, // mock: grinds this long, then runs out of beans
    second: 1000, // one second of the "Stop after (seconds)" limit
    limitRetry: 5000, // time limit: wait before trying the stop again
    recordTail: 3000 // run log: keep listening this long after a run ends
  };
  if (host && host.xbloomTiming && typeof host.xbloomTiming === "object") {
    for (const key of Object.keys(T)) {
      const value = Number(host.xbloomTiming[key]);
      if (Number.isFinite(value) && value >= 0) T[key] = value;
    }
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function log(msg) {
    host.log("[xbloom] " + msg);
  }

  // Per-device defaults (grind + rpm), keyed by the runtime device id. The host
  // namespaces storage to this plugin, so keys stay bare: it forces the
  // namespace to the plugin id and ignores any namespace sent here.
  // host.storage answers through onEvent: reads resolve by key, writes resolve
  // in FIFO order. Reads are queued per key, because connect() can load the
  // stored defaults while a settings read hits the same key, and a single-slot
  // map would strand the first caller. Writes are FIFO with a bounded wait to
  // match the read path.
  const pendingReads = new Map(); // key -> [{ resolve, timer }]
  const pendingWrites = []; // [{ resolve, reject, timer }]
  const activeInstances = new Map();

  // The driver the host most recently created. The Streamline `rpm` line's
  // numpad posts without a device id, and this host binds one grinder at a
  // time; a bound-but-offline driver answers with its own "not connected".
  let boundDriver = null;

  // The device id of the most recent real binding, injected into the overlay so
  // its Connect button can drive Decaid's device lifecycle.
  let boundDeviceId = null;

  // Mock grinder: a development switch that runs the real driver through a fake
  // session, so the dashboard surfaces and the overlay can be exercised without
  // hardware. Decaid ships no grinder simulator (only machine, scale, bengle,
  // sensor and replay), so the simulation lives here. Off until switched on.
  const MOCK_KEY = "mock";
  const MOCK_DEVICE_ID = "xbloom-mock";
  let mockOn = false;
  // The plugin's "Mock grinder" setting, read at load. It decides whether the
  // control page offers its Mock button at all.
  let mockSetting = false;
  let mockSession = null;
  let mockDriver = null;
  let realDriver = null;
  let driverFactory = null;

  // Time limit: a run still going after this many seconds is stopped by the
  // plugin. The grinder ends a run when it notices the beans run out, but one
  // started with an empty hopper was seen to run until someone stopped it.
  // 0 switches the limit off. Read from the "Stop after (seconds)" setting.
  const LIMIT_DEFAULT = 60;
  const LIMIT_MIN = 5;
  const LIMIT_MAX = 600;
  const LIMIT_TRIES = 5;
  let stopAfter = LIMIT_DEFAULT;

  function parseLimit(raw) {
    if (raw === undefined || raw === null || raw === "") return LIMIT_DEFAULT;
    const value = Number(raw);
    if (!Number.isFinite(value)) return LIMIT_DEFAULT;
    if (value <= 0) return 0;
    return Math.min(LIMIT_MAX, Math.max(LIMIT_MIN, Math.round(value)));
  }

  function clearLimit(state) {
    if (state.limitTimer) {
      clearTimeout(state.limitTimer);
      state.limitTimer = null;
    }
  }

  // Run log: the frames of the last few runs, both directions, kept in memory
  // so that two runs can be compared afterwards (the `recording` endpoint and
  // the control page's "Run log" show them). It exists to find out what the
  // grinder sends when it runs empty. Heartbeats are kept too: nobody knows
  // yet which frame carries the difference. A run keeps its first REC_HEAD
  // frames and its last REC_TAIL; every frame is counted in the summary.
  const REC_RUNS = 4;
  const REC_HEAD = 560;
  const REC_TAIL = 40;
  const REC_PRE = 40; // frames kept from just before a run
  const REC_PRE_MS = 10000;
  const REC_PAYLOADS = 6; // distinct payloads listed per kind of frame
  const recorder = { runs: [], current: null, owner: null, pre: [], timer: null, count: 0 };

  function addToRun(run, entry) {
    const framed = entry.hex && entry.hex.length >= 24 && entry.hex.slice(0, 2) === "58";
    const cmd = framed ? entry.hex.slice(8, 10) + entry.hex.slice(6, 8) : "????";
    const payload = framed ? entry.hex.slice(20, entry.hex.length - 4) : (entry.hex || "");
    const key = entry.dir + " " + cmd;
    const seconds = (entry.at - run.startedAt) / 1000;
    let kind = run.summary[key];
    if (!kind) {
      kind = run.summary[key] = { count: 0, first: seconds, last: seconds, payloads: {}, listed: 0, others: 0 };
    }
    kind.count += 1;
    kind.last = seconds;
    if (kind.payloads[payload] !== undefined) kind.payloads[payload] += 1;
    else if (kind.listed < REC_PAYLOADS) {
      kind.payloads[payload] = 1;
      kind.listed += 1;
    } else kind.others += 1;

    if (run.frames.length < REC_HEAD) run.frames.push(entry);
    else {
      run.tail.push(entry);
      if (run.tail.length > REC_TAIL) {
        run.tail.shift();
        run.dropped += 1;
      }
    }
  }

  // dir is ">" (written to the grinder) or "<" (notified by it). `bytes` is
  // null for a notification that did not decode; its text is kept instead.
  // `joined` marks a frame that arrived in the same notification as the one
  // before it.
  function recordFrame(dir, bytes, raw, joined) {
    const entry = {
      at: Date.now(),
      dir: dir,
      hex: bytes ? toHex(bytes) : null,
      raw: bytes ? null : String(raw).slice(0, 120),
      joined: !!joined
    };
    if (recorder.current) {
      addToRun(recorder.current, entry);
      return;
    }
    recorder.pre.push(entry);
    if (recorder.pre.length > REC_PRE) recorder.pre.shift();
  }

  function closeRecording() {
    if (recorder.timer) {
      clearTimeout(recorder.timer);
      recorder.timer = null;
    }
    const run = recorder.current;
    if (!run) return;
    recorder.current = null;
    recorder.owner = null;
    if (!run.ended) {
      run.ended = "unknown";
      run.endedAt = Date.now();
    }
    recorder.runs.push(run);
    while (recorder.runs.length > REC_RUNS) recorder.runs.shift();
  }

  // `by` is "tablet" (the plugin sent START) or "grinder" (it reported
  // movement nobody here asked for, as when it is started with its knob).
  function beginRecording(owner, by, grind, rpm, mock) {
    if (recorder.current) {
      if (!recorder.current.ended) return;
      closeRecording();
    }
    const now = Date.now();
    recorder.count += 1;
    const run = {
      number: recorder.count,
      startedAt: now,
      by: by,
      mock: !!mock,
      grind: grind,
      rpm: rpm,
      limit: stopAfter,
      ended: null,
      endedAt: null,
      frames: [],
      tail: [],
      dropped: 0,
      summary: {}
    };
    for (const entry of recorder.pre.splice(0)) {
      if (now - entry.at <= REC_PRE_MS) addToRun(run, entry);
    }
    recorder.current = run;
    recorder.owner = owner;
  }

  // The run is over; frames that still arrive for a moment belong to it (the
  // empty-hopper report can follow the stop report).
  function endRecording(owner, how) {
    const run = recorder.current;
    if (!run || run.ended || recorder.owner !== owner) return;
    run.ended = how;
    run.endedAt = Date.now();
    recorder.timer = setTimeout(closeRecording, T.recordTail);
  }

  const ENDINGS = {
    done: "the grinder stopped by itself",
    empty: "the grinder stopped by itself and reported an empty hopper",
    stopped: "stopped by a STOP from the tablet, or it never got to grinding",
    limit: "stopped by the plugin's time limit",
    disconnected: "the link to the grinder went away",
    unknown: "not known"
  };

  function recordedRuns() {
    const runs = recorder.runs.slice();
    if (recorder.current) runs.push(recorder.current);
    return runs.slice(-REC_RUNS);
  }

  function pad(text, width) {
    let out = String(text);
    while (out.length < width) out = " " + out;
    return out;
  }

  // One decimal, and never "-0.0".
  function tenths(seconds) {
    const text = seconds.toFixed(1);
    return text === "-0.0" ? "0.0" : text;
  }

  function frameLine(run, entry) {
    const seconds = pad(((entry.at - run.startedAt) / 1000).toFixed(3), 9);
    if (!entry.hex) return seconds + " " + entry.dir + " ???? (not a frame) " + entry.raw;
    const framed = entry.hex.length >= 24 && entry.hex.slice(0, 2) === "58";
    const cmd = framed ? entry.hex.slice(8, 10) + entry.hex.slice(6, 8) : "????";
    return seconds + " " + entry.dir + " " + cmd + " " + entry.hex +
      (entry.joined ? "  (same notification as the line above)" : "");
  }

  // Plain text, so it can be copied into a message as it is.
  function recordingText() {
    const runs = recordedRuns();
    const lines = [
      "xBloom run log - plugin " + VERSION + " - written " + new Date().toISOString(),
      "Time limit: " + (stopAfter > 0 ? stopAfter + " s" : "off") +
        ". Runs kept: " + runs.length + " of the last " + REC_RUNS + ", newest last.",
      "Times are seconds from the start of the run. > is tablet to grinder, < is grinder to tablet.",
      "Each line: time, direction, command, whole frame in hex."
    ];
    if (runs.length === 0) lines.push("", "No run has been recorded since the plugin loaded.");
    for (const run of runs) {
      lines.push("");
      lines.push("== Run " + run.number + (run.mock ? " (MOCK grinder)" : "") +
        ": started " + new Date(run.startedAt).toISOString() +
        " by the " + run.by + ", grind " + run.grind + ", rpm " + run.rpm +
        ", limit " + (run.limit > 0 ? run.limit + " s" : "off"));
      lines.push(run.ended
        ? "== ended after " + ((run.endedAt - run.startedAt) / 1000).toFixed(1) + " s: " +
          (ENDINGS[run.ended] || run.ended)
        : "== still running");
      for (const entry of run.frames) lines.push(frameLine(run, entry));
      if (run.dropped > 0) {
        lines.push("          ... " + run.dropped + " frames left out here; the summary counts them ...");
      }
      for (const entry of run.tail) lines.push(frameLine(run, entry));
      lines.push("-- summary of run " + run.number +
        ": direction, command, how many, first..last second, payloads");
      for (const key of Object.keys(run.summary)) {
        const kind = run.summary[key];
        const payloads = Object.keys(kind.payloads).map(function (payload) {
          return (payload === "" ? "(none)" : payload) + " x" + kind.payloads[payload];
        });
        if (kind.others > 0) payloads.push("others x" + kind.others);
        lines.push("   " + key + " x" + kind.count + "  " + tenths(kind.first) + ".." +
          tenths(kind.last) + "  " + payloads.join(" | "));
      }
    }
    return lines.join("\n") + "\n";
  }

  function recordingJson() {
    return {
      plugin: VERSION,
      written: new Date().toISOString(),
      limitSeconds: stopAfter,
      runs: recordedRuns().map(function (run) {
        const list = function (entries) {
          return entries.map(function (entry) {
            return {
              t: (entry.at - run.startedAt) / 1000,
              dir: entry.dir,
              hex: entry.hex,
              raw: entry.raw || undefined,
              joined: entry.joined || undefined
            };
          });
        };
        return {
          number: run.number,
          started: new Date(run.startedAt).toISOString(),
          by: run.by,
          mock: run.mock,
          grind: run.grind,
          rpm: run.rpm,
          limitSeconds: run.limit,
          ended: run.ended,
          seconds: run.ended ? (run.endedAt - run.startedAt) / 1000 : null,
          frames: list(run.frames),
          leftOut: run.dropped,
          lastFrames: list(run.tail),
          summary: run.summary
        };
      })
    };
  }

  function handleRecording(request) {
    if (request.method !== "GET") return jsonResponse(405, { error: "GET required" });
    if ((request.query || {}).format === "json") return jsonResponse(200, recordingJson());
    return {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
      body: recordingText()
    };
  }

  function storageRead(key) {
    if (typeof host.storage !== "function") return Promise.resolve(null);
    return new Promise(function (resolve) {
      const entry = { resolve: resolve, timer: null };
      // A response dropped by a generation change must not stall connect, so a
      // stuck waiter resolves as null after a short bound and leaves the queue.
      entry.timer = setTimeout(function () {
        const waiters = pendingReads.get(key);
        if (!waiters) return;
        const index = waiters.indexOf(entry);
        if (index >= 0) waiters.splice(index, 1);
        if (waiters.length === 0) pendingReads.delete(key);
        resolve(null);
      }, 2000);
      const waiters = pendingReads.get(key);
      if (waiters) waiters.push(entry);
      else pendingReads.set(key, [entry]);
      host.storage({ type: "read", key: key });
    });
  }

  function storageWrite(key, value) {
    if (typeof host.storage !== "function") return Promise.resolve();
    return new Promise(function (resolve, reject) {
      // Bounded like the read path: a dropped confirmation must not hang a
      // settings POST forever. It is reported as a failure rather than
      // silently claimed as saved.
      const entry = { resolve: resolve, reject: reject, timer: null };
      entry.timer = setTimeout(function () {
        const index = pendingWrites.indexOf(entry);
        if (index >= 0) pendingWrites.splice(index, 1);
        reject(new Error("storage write timed out"));
      }, 2000);
      pendingWrites.push(entry);
      host.storage({ type: "write", key: key, data: value });
    });
  }

  // Stored as a JSON string so every KV backend round-trips the same value.
  function parseDefaults(raw) {
    if (typeof raw !== "string") return null;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      return null;
    }
    const grind = Number(parsed && parsed.grind);
    const rpm = Number(parsed && parsed.rpm);
    if (!Number.isInteger(grind) || grind < GRIND_MIN || grind > GRIND_MAX) return null;
    if (!Number.isInteger(rpm) || rpm < RPM_MIN || rpm > RPM_MAX ||
        (rpm - RPM_MIN) % RPM_STEP !== 0) return null;
    return { grind: grind, rpm: rpm };
  }

  function jsonResponse(status, payload) {
    return {
      status: status,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    };
  }

  // The single in-memory view of the bound grinder the `skin` answer reads:
  // connected, phase, grind, rpm. The driver callbacks below keep it current,
  // and it never needs the grinder to be connected, so `skin` cannot block.
  // `finished` is why the last run ended, until the next one starts: "done"
  // (the grinder was grinding and stopped without being told to, as it does
  // when the beans run out), "empty" (the same, and it reported an empty
  // hopper), "stopped" (a STOP was sent, or it never got to grinding), or
  // "limit" (the plugin stopped it because it passed the time limit).
  const live = {
    connected: false,
    phase: "idle",
    finished: null,
    grind: DEFAULT_GRIND,
    rpm: DEFAULT_RPM
  };

  function emitChanged() {
    // Offline harnesses have no host.emit; the surfaces then just poll.
    if (typeof host.emit !== "function") return;
    host.emit("changed", { what: "skin" });
  }

  function updateLive(next) {
    let changed = false;
    for (const key of Object.keys(next)) {
      if (live[key] !== next[key]) {
        live[key] = next[key];
        changed = true;
      }
    }
    if (changed) emitChanged();
  }

  // Streamline reads the `skin` answer on dashboard load, on a timer, and
  // whenever the `changed` socket speaks. It is built from `live` alone.
  function skinAnswer() {
    const moving = live.connected && live.phase !== "idle";
    return {
      version: 1,
      surfaces: [
        {
          id: "rpm",
          kind: "tile-line",
          tile: "grind",
          text: live.rpm + " rpm",
          active: moving,
          // The same line is the control: a tap opens the skin's own numpad and
          // the typed number is POSTed to the `rpm` endpoint as {rpm: <n>}.
          action: {
            type: "call",
            endpoint: "rpm",
            field: "rpm",
            input: {
              title: "RPM",
              unit: "",
              min: RPM_MIN,
              max: RPM_MAX,
              decimals: 0,
              value: live.rpm
            }
          }
        },
        {
          id: "grind-set",
          kind: "tile-hint",
          tile: "grind",
          // Streamline's own Grind value is only recorded with the shot; it does
          // not command the grinder. A `call` is the one skin action that runs
          // plugin code, so the grind pill opens the numpad and sends the value
          // to the device through `set-grind`.
          text: "Grind " + live.grind,
          title: "Set the xBloom grind size",
          action: {
            type: "call",
            endpoint: "set-grind",
            field: "setting",
            input: {
              title: "Grind",
              unit: "",
              min: GRIND_MIN,
              max: GRIND_MAX,
              decimals: 0,
              value: live.grind
            }
          }
        },
        {
          id: "grinder",
          kind: "header-button",
          label: "Grinder",
          text: live.connected
            ? "Grind " + live.grind + " \u00b7 " + live.rpm + " rpm"
            : "Grinder offline",
          action: { type: "open", view: "grinder", presentation: "overlay", fit: true }
        }
      ],
      live: { endpoint: "changed" }
    };
  }

  // The host does not case-normalise header keys, so look them up that way.
  function headerValue(headers, name) {
    if (!headers) return null;
    const wanted = name.toLowerCase();
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === wanted) {
        const value = headers[key];
        return typeof value === "string" && value.length > 0 ? value : null;
      }
    }
    return null;
  }

  // "https://host:port/path" (or a bare origin) → "https://host:port".
  // The host is interpolated into a CSP header, so it is validated rather than
  // reflected: letters, digits, dots and hyphens, plus an optional :port.
  function originOf(value) {
    const match = /^(https?:)\/\/([A-Za-z0-9.-]+)(:\d+)?(?=[\/?#]|$)/i.exec(String(value || ""));
    if (!match) return null;
    return match[1].toLowerCase() + "//" + match[2] + (match[3] || "");
  }

  // Native device management opens this page in an in-app browser with
  // ui=1, deviceId and an optional display-only deviceName.
  function renderSettingsPage(deviceName, grind, rpm) {
    const name = String(deviceName || "xBloom grinder")
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
    return "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\">" +
      "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
      "<title>xBloom grinder defaults</title><style>" +
      "body{font-family:-apple-system,system-ui,sans-serif;margin:2rem;max-width:26rem}" +
      "label{display:block;margin:1rem 0 .25rem;font-weight:600}" +
      "input{width:100%;padding:.5rem;font-size:1rem;box-sizing:border-box}" +
      "button{margin-top:1.5rem;padding:.6rem 1.2rem;font-size:1rem}" +
      "#status{margin-top:1rem;min-height:1.2em}.hint{color:#666;font-size:.85rem}" +
      "</style></head><body><h1>xBloom grinder defaults</h1>" +
      "<p class=\"hint\">" + name + " &middot; applied when the grinder connects. " +
      "Grind " + GRIND_MIN + "\u2013" + GRIND_MAX + ", RPM " + RPM_MIN + "\u2013" + RPM_MAX + ".</p>" +
      "<label for=\"grind\">Default grind</label>" +
      "<input id=\"grind\" type=\"number\" min=\"" + GRIND_MIN + "\" max=\"" + GRIND_MAX + "\" step=\"1\" value=\"" + grind + "\">" +
      "<label for=\"rpm\">Default RPM</label>" +
      "<input id=\"rpm\" type=\"number\" min=\"" + RPM_MIN + "\" max=\"" + RPM_MAX + "\" step=\"10\" value=\"" + rpm + "\">" +
      "<button id=\"save\">Save</button><div id=\"status\"></div><script>" +
      "document.getElementById('save').addEventListener('click',function(){" +
      "var status=document.getElementById('status');" +
      "var grind=Number(document.getElementById('grind').value);" +
      "var rpm=Number(document.getElementById('rpm').value);" +
      "fetch(location.href,{method:'POST',headers:{'Content-Type':'application/json'}," +
      "body:JSON.stringify({grind:grind,rpm:rpm})}).then(function(r){" +
      "return r.json().then(function(body){return {ok:r.ok,body:body};});" +
      "}).then(function(result){" +
      "status.textContent=result.ok?'Saved.':(result.body.error||'Could not save');" +
      "status.style.color=result.ok?'#0a7a26':'#b00020';" +
      "}).catch(function(){" +
      "status.textContent='Could not save';status.style.color='#b00020';});" +
      "});<\/script></body></html>";
  }

  async function handleDeviceSettings(request) {
    const query = request.query || {};
    const deviceId = query.deviceId;
    if (typeof deviceId !== "string" || deviceId.length === 0) {
      return jsonResponse(400, { error: "deviceId is required" });
    }
    const stored = parseDefaults(await storageRead(deviceId)) ||
      { grind: DEFAULT_GRIND, rpm: DEFAULT_RPM };

    if (request.method === "POST") {
      const body = request.body || {};
      const grind = Number(body.grind);
      const rpm = Number(body.rpm);
      if (!Number.isInteger(grind) || grind < GRIND_MIN || grind > GRIND_MAX ||
          !Number.isInteger(rpm) || rpm < RPM_MIN || rpm > RPM_MAX ||
          (rpm - RPM_MIN) % RPM_STEP !== 0) {
        return jsonResponse(400, {
          error: "grind must be " + GRIND_MIN + ".." + GRIND_MAX +
            " and rpm " + RPM_MIN + ".." + RPM_MAX + " in steps of " + RPM_STEP
        });
      }
      await storageWrite(deviceId, JSON.stringify({ grind: grind, rpm: rpm }));
      const instance = activeInstances.get(deviceId);
      if (instance) await instance.applyDefaults(grind, rpm);
      return jsonResponse(200, { deviceId: deviceId, grind: grind, rpm: rpm });
    }

    if (query.ui === "1") {
      return {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
        body: renderSettingsPage(query.deviceName, stored.grind, stored.rpm)
      };
    }
    return jsonResponse(200, {
      deviceId: deviceId,
      grind: stored.grind,
      rpm: stored.rpm
    });
  }

  // The `ui` page the header button opens: an overlay over the dashboard
  // (`embed=1&theme=…`), or a page with `returnTo`. It drives the plugin's own
  // endpoints (`state`, `set-grind`, `rpm`, `start`, `stop`, `mock`, `recording`) rather than
  // Decaid's grinder REST, so it also works with the mock grinder; its Connect
  // button drives Decaid's device lifecycle. Start sends the grind and rpm
  // shown on the page and answers once the grinder reports movement.
  // `fit: true` makes the dialog
  // transparent, so the page draws its own card on a transparent html/body and
  // reports its size to the skin.
  function renderControlPage(theme, deviceId) {
    return "<!DOCTYPE html><html lang=\"en\" data-theme=\"" +
      (theme === "dark" ? "dark" : "light") + "\"><head><meta charset=\"utf-8\">" +
      "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
      "<title>xBloom grinder</title><style>" +
      ":root{--card:#fff;--text:#1c1c1e;--muted:#6b7280;--field:#f2f2f7;--line:#d1d1d6;--accent:#0a7a26}" +
      "html[data-theme=dark]{--card:#1c1c1e;--text:#f2f2f7;--muted:#9ca3af;--field:#2c2c2e;--line:#3a3a3c;--accent:#4ade80}" +
      "html,body{background:transparent;margin:0}" +
      "body{font-family:-apple-system,system-ui,sans-serif;color:var(--text)}" +
      "#card{width:100%;box-sizing:border-box;background:var(--card);border-radius:14px;" +
      "box-shadow:0 10px 30px rgba(0,0,0,.28);padding:1rem 1.1rem 1.1rem}" +
      "h1{font-size:1.05rem;margin:0 0 .35rem}" +
      "#state{color:var(--muted);font-size:.9rem;margin:0 0 .8rem;min-height:1.2em}" +
      "label{display:block;font-size:.8rem;font-weight:600;margin:.6rem 0 .2rem}" +
      "input{width:100%;box-sizing:border-box;padding:.5rem;font-size:1rem;color:var(--text);" +
      "background:var(--field);border:1px solid var(--line);border-radius:8px}" +
      ".row{display:flex;gap:.6rem;align-items:center;margin-top:1rem}" +
      "button{flex:1;padding:.6rem 1rem;font-size:1rem;border:0;border-radius:8px;" +
      "background:var(--accent);color:#fff}" +
      "button.ghost{flex:0 0 auto;background:transparent;color:var(--muted);border:1px solid var(--line)}" +
      "button:disabled{opacity:.5}" +
      "#note{color:var(--muted);font-size:.85rem}" +
      "textarea{display:block;width:100%;height:11rem;box-sizing:border-box;margin-top:.8rem;padding:.5rem;" +
      "font:12px/1.35 ui-monospace,Menlo,Consolas,monospace;white-space:pre;overflow:auto;resize:none;" +
      "color:var(--text);background:var(--field);border:1px solid var(--line);border-radius:8px}" +
      "</style></head><body><div id=\"card\"><h1>xBloom grinder</h1>" +
      "<p id=\"state\">Loading\u2026</p>" +
      "<label for=\"grind\">Grind (" + GRIND_MIN + "\u2013" + GRIND_MAX + ")</label>" +
      "<input id=\"grind\" type=\"number\" min=\"" + GRIND_MIN + "\" max=\"" + GRIND_MAX + "\" step=\"1\">" +
      "<label for=\"rpm\">RPM (" + RPM_MIN + "\u2013" + RPM_MAX + ")</label>" +
      "<input id=\"rpm\" type=\"number\" min=\"" + RPM_MIN + "\" max=\"" + RPM_MAX + "\" step=\"10\">" +
      "<div class=\"row\"><button id=\"start\">Start grinding</button>" +
      "<button id=\"stop\" class=\"ghost\">Stop</button></div>" +
      "<div class=\"row\"><button id=\"connect\" class=\"ghost\">Connect</button>" +
      "<button id=\"mock\" class=\"ghost\" hidden>Mock off</button>" +
      "<button id=\"log\" class=\"ghost\">Run log</button></div>" +
      "<div class=\"row\"><button id=\"close\" class=\"ghost\">Close</button><span id=\"note\"></span></div>" +
      "<div id=\"logbox\" hidden><textarea id=\"logtext\" readonly></textarea>" +
      "<div class=\"row\"><button id=\"copy\" class=\"ghost\">Copy the log</button></div></div>" +
      "</div><script>" +
      "(function(){" +
      "var view=null;var starting=false;var watching=false;" +
      "var deviceId=" + JSON.stringify(String(deviceId || "")) + ";" +
      "var params=new URLSearchParams(location.search);" +
      "var embedded=params.get('embed')==='1';" +
      "function $(id){return document.getElementById(id);}" +
      "function post(message){try{window.parent.postMessage(message,'*');}catch(error){}}" +
      "function note(text){$('note').textContent=text||'';}" +
      "function api(name,body){var init={method:'POST'};" +
      "if(body!==undefined){init.headers={'Content-Type':'application/json'};" +
      "init.body=JSON.stringify(body);}" +
      "return fetch(name,init).then(function(response){return response.text().then(function(text){" +
      "var data=null;try{data=text?JSON.parse(text):null;}catch(error){}" +
      "if(!response.ok)throw new Error((data&&data.error)||('HTTP '+response.status));" +
      "return data;});});}" +
      "function paint(){" +
      "if(!view){$('state').textContent='Grinder offline';}" +
      "else{$('state').textContent=(view.mock?'MOCK \u00b7 ':'')+view.state+' \u00b7 grind '+view.setting+' \u00b7 '+view.rpm+' rpm';}" +
      "$('connect').textContent=(view&&view.connected)?'Disconnect':'Connect';" +
      "$('connect').disabled=!deviceId;" +
      "$('start').disabled=starting||!(view&&view.connected);" +
      "$('stop').disabled=!(view&&view.connected);" +
      "$('mock').hidden=!(view&&view.mockAvailable);" +
      "$('mock').textContent=(view&&view.mock)?'Mock on':'Mock off';}" +
      // How the last run ended, in the page's words.
      "function ending(body){var how=body&&body.finished;" +
      "if(how==='done')return 'Grinding done';" +
      "if(how==='empty')return 'Grinding done \u00b7 hopper empty';" +
      "if(how==='stopped')return 'Stopped';" +
      "if(how==='limit')return 'Stopped after '+body.stopAfter+' s \u00b7 check the hopper';" +
      "return '';}" +
      // A run already going when the page opens (started with the knob, say)
      // is followed too, and a run the time limit stopped is still reported.
      "function load(){return fetch('state').then(function(response){" +
      "return response.ok?response.json():null;}).then(function(body){" +
      "if(!body){view=null;paint();return;}" +
      "view=body;$('grind').value=body.setting;$('rpm').value=body.rpm;paint();" +
      "if(body.connected&&body.state!=='idle')watch();" +
      "else if(body.finished==='limit')note(ending(body));" +
      "}).catch(function(){view=null;paint();});}" +
      // While the grinder runs, re-read the state so the page shows it stop,
      // and says how the run ended. Only the status line and the note are
      // repainted: the inputs are left alone.
      "function watch(){if(watching)return;watching=true;(function tick(){" +
      "fetch('state').then(function(response){return response.ok?response.json():null;})" +
      ".then(function(body){if(body){view=body;paint();}" +
      "if(body&&body.connected&&body.state!=='idle'){setTimeout(tick,1000);}" +
      "else{watching=false;var text=ending(body);if(text)note(text);}" +
      "}).catch(function(){watching=false;});})();}" +
      // Start sends the values on the page with the request, so what is shown
      // is what is ground. The answer arrives once the grinder has moved, which
      // takes a few seconds.
      "$('start').addEventListener('click',function(){" +
      "var grind=Number($('grind').value);var rpm=Number($('rpm').value);" +
      "starting=true;paint();note('Starting\u2026');" +
      "api('start',{setting:grind,rpm:rpm}).then(function(body){" +
      "starting=false;if(body&&body.state)view=body;paint();note('Started');watch();" +
      "}).catch(function(error){starting=false;paint();" +
      "note(error.message||'Could not start');});});" +
      "$('stop').addEventListener('click',function(){note('Stopping\u2026');" +
      "api('stop').then(function(body){if(body&&body.state)view=body;paint();note('Stopped');})" +
      ".catch(function(error){note(error.message||'Could not stop');});});" +
      "$('connect').addEventListener('click',function(){" +
      "if(!deviceId){note('Pair the grinder in Decaid first');return;}" +
      "var path=(view&&view.connected)?'disconnect':'connect';" +
      "note(path==='connect'?'Connecting\u2026':'Disconnecting\u2026');" +
      "fetch('/api/v1/devices/'+path,{method:'PUT',headers:{'Content-Type':'application/json'}," +
      "body:JSON.stringify({deviceId:deviceId})}).then(function(response){" +
      "if(!response.ok)throw new Error('HTTP '+response.status);return load();})" +
      ".then(function(){note('');}).catch(function(error){note(error.message||'Could not connect');});});" +
      "$('mock').addEventListener('click',function(){" +
      "api('mock',{on:!(view&&view.mock)}).then(load)" +
      ".catch(function(error){note(error.message||'Could not toggle the mock');});});" +
      // The run log: what the grinder and the tablet said to each other during
      // the last few runs, as text to copy.
      "$('log').addEventListener('click',function(){var box=$('logbox');" +
      "if(box.hidden===false){box.hidden=true;$('log').textContent='Run log';postSize();return;}" +
      "fetch('recording').then(function(response){" +
      "if(!response.ok)throw new Error('HTTP '+response.status);return response.text();})" +
      ".then(function(text){$('logtext').value=text;box.hidden=false;" +
      "$('log').textContent='Hide log';postSize();})" +
      ".catch(function(error){note(error.message||'Could not read the run log');});});" +
      "$('copy').addEventListener('click',function(){var area=$('logtext');" +
      "function done(ok){note(ok?'Run log copied':'Select the text and copy it');}" +
      "function byHand(){var ok=false;try{area.focus();area.select();" +
      "ok=document.execCommand('copy');}catch(error){}done(ok);}" +
      "var clip=window.navigator&&window.navigator.clipboard;" +
      "if(clip&&clip.writeText){clip.writeText(area.value).then(function(){done(true);},byHand);}" +
      "else{byHand();}});" +
      "$('close').addEventListener('click',function(){" +
      "if(embedded){post({type:'streamline:close'});return;}" +
      "var raw=params.get('returnTo');var target=null;" +
      "if(raw){try{var url=new URL(raw,location.href);" +
      "if(url.protocol==='http:'||url.protocol==='https:')target=url.href;}catch(error){}}" +
      "location.assign(target||'/');});" +
      "function postSize(){var rect=$('card').getBoundingClientRect();" +
      "post({type:'streamline:size',width:Math.round(rect.width),height:Math.round(rect.height)});}" +
      "window.addEventListener('resize',postSize);" +
      // `ready` and the first `size` are posted synchronously as the page
      // script runs; later size changes come from the resize event (a hidden
      // frame may not run rAF).
      "post({type:'streamline:ready'});postSize();load();" +
      "})();" +
      "<\/script></body></html>";
  }

  // The Streamline `skin` line's numpad calls this with {rpm: <number>}. The
  // skin keeps the user inside min..max, but anyone can POST here, so the value
  // is re-validated exactly as the driver's setRpm does before it reaches the
  // device. The answer goes out only once the write and the publish have
  // landed — the spec requires a `call` to answer after the change, because the
  // skin re-reads `skin` when this resolves. Offline it fails fast instead of
  // hanging.
  async function handleRpm(request) {
    if (request.method !== "POST") {
      return jsonResponse(405, { error: "POST required" });
    }
    let value;
    try {
      // One copy of the 60..120 rule (parseRpm), so the endpoint and the
      // driver cannot drift apart.
      value = parseRpm((request.body || {}).rpm);
    } catch (error) {
      return jsonResponse(400, { error: error.message });
    }
    if (!boundDriver) {
      return jsonResponse(503, { error: "No xBloom grinder is connected" });
    }
    try {
      await boundDriver.setRpm(value);
    } catch (error) {
      return jsonResponse(503, {
        error: (error && error.message) || "Could not set the rpm"
      });
    }
    // setRpm moved the live view, so `changed` has already been emitted.
    return jsonResponse(200, { rpm: value });
  }

  // The in-memory view the overlay reads: it needs no host device, so it works
  // with the mock grinder too.
  function liveState() {
    return {
      connected: live.connected,
      state: live.phase,
      finished: live.finished,
      setting: String(live.grind),
      rpm: live.rpm,
      mock: mockOn,
      // The time limit in seconds, 0 when it is off.
      stopAfter: stopAfter,
      // Whether the control page shows its Mock button: with the plugin's
      // "Mock grinder" setting on, and while a mock is running so that it can
      // always be switched off.
      mockAvailable: mockSetting || mockOn
    };
  }

  async function handleSetGrind(request) {
    if (request.method !== "POST") return jsonResponse(405, { error: "POST required" });
    let setting;
    try {
      setting = parseGrind((request.body || {}).setting);
    } catch (error) {
      return jsonResponse(400, { error: error.message });
    }
    if (!boundDriver) {
      return jsonResponse(503, { error: "No xBloom grinder is connected" });
    }
    try {
      await boundDriver.setGrindSetting(setting);
    } catch (error) {
      return jsonResponse(503, {
        error: (error && error.message) || "Could not set the grind"
      });
    }
    return jsonResponse(200, { setting: setting });
  }

  // The overlay's Start button. `setting` and `rpm` are optional: with neither,
  // the grinder starts on the values it already holds. The answer goes out only
  // once the machine has reported movement, or with the reason it did not.
  async function handleStart(request) {
    if (request.method !== "POST") return jsonResponse(405, { error: "POST required" });
    const body = request.body || {};
    let grind = null;
    let rpm = null;
    try {
      if (body.setting !== undefined && body.setting !== null) grind = parseGrind(body.setting);
      if (body.rpm !== undefined && body.rpm !== null) rpm = parseRpm(body.rpm);
    } catch (error) {
      return jsonResponse(400, { error: error.message });
    }
    if (!boundDriver) {
      return jsonResponse(503, { error: "No xBloom grinder is connected" });
    }
    try {
      await boundDriver.startWith(grind, rpm);
    } catch (error) {
      return jsonResponse(503, {
        error: (error && error.message) || "Could not start the grinder"
      });
    }
    return jsonResponse(200, liveState());
  }

  async function handleStop(request) {
    if (request.method !== "POST") return jsonResponse(405, { error: "POST required" });
    if (!boundDriver) {
      return jsonResponse(503, { error: "No xBloom grinder is connected" });
    }
    try {
      await boundDriver.stop();
    } catch (error) {
      return jsonResponse(503, {
        error: (error && error.message) || "Could not stop the grinder"
      });
    }
    return jsonResponse(200, liveState());
  }

  async function handleMock(request) {
    if (request.method !== "POST") return jsonResponse(405, { error: "POST required" });
    try {
      await setMock(!!(request.body || {}).on);
    } catch (error) {
      return jsonResponse(503, {
        error: (error && error.message) || "Could not toggle the mock grinder"
      });
    }
    return jsonResponse(200, { mock: mockOn });
  }

  // Decaid adds X-Frame-Options: SAMEORIGIN to every plugin page, so a skin on
  // another origin is refused in the overlay. Answering with frame-ancestors
  // for the skin's origin (from Origin, else Referer) makes browsers ignore it.
  function handleUi(request) {
    const headers = { "Content-Type": "text/html; charset=utf-8" };
    const origin = originOf(headerValue(request.headers, "origin")) ||
      originOf(headerValue(request.headers, "referer"));
    if (origin) {
      headers["Content-Security-Policy"] = "frame-ancestors 'self' " + origin;
    }
    return {
      status: 200,
      headers: headers,
      body: renderControlPage((request.query || {}).theme, boundDeviceId)
    };
  }

  function decodeBase64(data) {
    if (typeof data !== "string" || data.length % 4 !== 0) return null;
    const out = [];
    for (let i = 0; i < data.length; i += 4) {
      const a = B64.indexOf(data[i]);
      const b = B64.indexOf(data[i + 1]);
      const c = data[i + 2] === "=" ? 0 : B64.indexOf(data[i + 2]);
      const d = data[i + 3] === "=" ? 0 : B64.indexOf(data[i + 3]);
      if (a < 0 || b < 0 || c < 0 || d < 0) return null;
      out.push((a << 2) | (b >> 4));
      if (data[i + 2] !== "=") out.push(((b & 15) << 4) | (c >> 2));
      if (data[i + 3] !== "=") out.push(((c & 3) << 6) | d);
    }
    return out;
  }

  function crc16Kermit(bytes) {
    let crc = 0x0000;
    for (let i = 0; i < bytes.length; i++) {
      crc ^= bytes[i];
      for (let bit = 0; bit < 8; bit++) {
        crc = crc & 1 ? (crc >> 1) ^ 0x8408 : crc >> 1;
      }
    }
    return crc & 0xffff;
  }

  function u32le(value) {
    return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
  }

  function buildFrame(cmd, body) {
    // Length byte equals the total frame length (matches x_grind.py).
    const length = 5 + 1 + 3 + 1 + body.length + 2;
    const framed = [0x58, 0x01, 0x01, cmd & 0xff, (cmd >> 8) & 0xff,
      length, 0x00, 0x00, 0x00, 0x01].concat(body);
    const crc = crc16Kermit(framed);
    return framed.concat([crc & 0xff, (crc >> 8) & 0xff]);
  }

  function frameSet(grind, rpm) {
    return buildFrame(CMD_SET, u32le(grind).concat(u32le(rpm)));
  }

  // 8100 with [185, 1], as the vendor app sends it once the link is up.
  function frameHandshake() {
    return buildFrame(CMD_HANDSHAKE, u32le(185).concat(u32le(1)));
  }

  // 3500 with [1000, grind, rpm]: the machine moves the burr to `grind`, then
  // grinds.
  function frameStart(grind, rpm) {
    return buildFrame(CMD_START, u32le(1000).concat(u32le(grind), u32le(rpm)));
  }

  function frameStop() {
    return buildFrame(CMD_STOP, []);
  }

  // A device→host frame, for the mock grinder.
  function frameNotify(cmd, body) {
    const payload = body || [];
    const length = 12 + payload.length;
    const framed = [0x58, 0x02, 0x01, cmd & 0xff, (cmd >> 8) & 0xff,
      length, 0x00, 0x00, 0x00, 0xc1].concat(payload);
    const crc = crc16Kermit(framed);
    return btoa(String.fromCharCode.apply(null,
      framed.concat([crc & 0xff, (crc >> 8) & 0xff])));
  }

  // --- Mock grinder --------------------------------------------------------
  // A connected grinder that answers the frames the driver writes: it
  // acknowledges the handshake and the set, and a START moves the burr, reaches
  // the target and grinds until it is stopped or runs out of beans. Replies are
  // always deferred, as they are on a real link.
  function makeMockSession() {
    let callback = null;
    let closed = false;
    let run = 0;
    const timers = [];

    function later(ms, fn) {
      const timer = setTimeout(function () {
        const index = timers.indexOf(timer);
        if (index >= 0) timers.splice(index, 1);
        if (!closed) fn();
      }, ms);
      timers.push(timer);
    }

    function send(cmd, body) {
      if (closed || !callback) return;
      callback(frameNotify(cmd, body));
    }

    function onWrite(data) {
      const bytes = decodeBase64(data);
      if (!bytes || bytes.length < 12 || bytes[0] !== 0x58) return;
      const cmd = bytes[3] | (bytes[4] << 8);
      if (cmd === CMD_HANDSHAKE || cmd === CMD_SET) {
        later(5, function () { send(cmd, []); });
        return;
      }
      if (cmd === CMD_START) {
        const target = bytes.length >= 20 ? bytes.slice(14, 18) : u32le(DEFAULT_GRIND);
        run += 1;
        const mine = run;
        later(5, function () {
          if (mine !== run) return;
          send(CMD_START, target);
          send(0x9e39, target);
        });
        later(T.mockMove, function () {
          if (mine !== run) return;
          send(0x9e4e, target);
          send(0x9e3a, []);
          later(T.mockGrind, function () {
            if (mine !== run) return;
            run += 1;
            send(CMD_NO_BEANS, []);
          });
        });
        return;
      }
      if (cmd === CMD_STOP) {
        run += 1;
        later(5, function () {
          send(CMD_STOP, []);
          send(0x9e3b, []);
        });
      }
    }

    return {
      gatt: {
        discoverServices: async function () { return [SERVICE_UUID]; },
        onDisconnect: function () {},
        subscribe: async function (_service, _characteristic, cb) {
          callback = cb;
          return { unsubscribe: async function () { callback = null; } };
        },
        writeWithoutResponse: async function (_service, _characteristic, data) {
          onWrite(data);
        }
      },
      publish: async function () {},
      reportDisconnected: async function () {},
      close: function () {
        closed = true;
        callback = null;
        for (const timer of timers.splice(0)) clearTimeout(timer);
      }
    };
  }

  async function startMock() {
    if (mockOn) return;
    if (!driverFactory) throw new Error("grinder driver is not ready");
    mockOn = true;
    const driver = driverFactory.create({ id: MOCK_DEVICE_ID, name: "XBLOOM mock" });
    const session = makeMockSession();
    mockSession = session;
    mockDriver = driver;
    await driver.connect(session);
    log("mock grinder connected (no hardware)");
  }

  function stopMock() {
    if (!mockOn) return;
    mockOn = false;
    if (mockSession) { mockSession.close(); mockSession = null; }
    // Disconnect the mock driver itself (not whatever boundDriver points at
    // now), then hand the endpoints back to the real driver so a mock cycle
    // does not leave the plugin talking to a retired mock.
    if (mockDriver) {
      try { mockDriver.disconnect(); } catch (error) { /* already gone */ }
      mockDriver = null;
    }
    boundDriver = realDriver;
    // The mock's disconnect() moved the shared view offline; put it back to
    // whatever the real driver actually is.
    if (realDriver && typeof realDriver.describe === "function") {
      updateLive(realDriver.describe());
    } else {
      updateLive({ connected: false });
    }
    log("mock grinder disconnected");
  }

  async function setMock(on) {
    if (on === mockOn) return mockOn;
    await storageWrite(MOCK_KEY, on ? "1" : "0");
    if (on) await startMock();
    else stopMock();
    return mockOn;
  }

  function toHex(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i++) {
      out += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
    }
    return out;
  }

  function normalizeUuid(uuid) {
    const u = uuid.toLowerCase();
    if (u.length === 4) return "0000" + u + "-0000-1000-8000-00805f9b34fb";
    if (u.length === 8) return u + "-0000-1000-8000-00805f9b34fb";
    return u;
  }

  // The grinder sometimes puts two frames into one notification, most often a
  // report next to one of its heartbeats (seen on a physical grinder: the
  // "grinding" status behind a heartbeat, a heartbeat behind the grind start).
  // Byte 5 of a frame is its whole length, so the notification is cut there.
  // Bytes that do not divide into whole frames are handed on as they came.
  function splitFrames(bytes) {
    const frames = [];
    let at = 0;
    while (at < bytes.length) {
      const length = at + 5 < bytes.length ? bytes[at + 5] : 0;
      if (bytes[at] !== 0x58 || length < 12 || at + length > bytes.length) return [bytes];
      frames.push(bytes.slice(at, at + length));
      at += length;
    }
    return frames.length > 0 ? frames : [bytes];
  }

  function readU32(bytes, offset) {
    return (bytes[offset] | (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
  }

  // One-shot waits on device notifications. A waiter resolves true when a
  // frame passes its test and false when its time runs out or the link goes.
  const openStates = [];

  function waitFor(state, test, ms) {
    return new Promise(function (resolve) {
      const entry = { test: test, resolve: resolve, timer: null };
      entry.timer = setTimeout(function () {
        const index = state.waiters.indexOf(entry);
        if (index >= 0) state.waiters.splice(index, 1);
        resolve(false);
      }, ms);
      state.waiters.push(entry);
    });
  }

  function settleWaiters(state, cmd, payload) {
    if (state.waiters.length === 0) return;
    for (const entry of state.waiters.slice()) {
      let hit = false;
      try {
        hit = !!entry.test(cmd, payload);
      } catch (error) {
        hit = false;
      }
      if (!hit) continue;
      clearTimeout(entry.timer);
      const index = state.waiters.indexOf(entry);
      if (index >= 0) state.waiters.splice(index, 1);
      entry.resolve(true);
    }
  }

  function dropWaiters(state) {
    for (const entry of state.waiters.splice(0)) {
      clearTimeout(entry.timer);
      entry.resolve(false);
    }
  }

  function retireState(state) {
    state.stopped = true;
    clearLimit(state);
    endRecording(state, "disconnected");
    dropWaiters(state);
    const index = openStates.indexOf(state);
    if (index >= 0) openStates.splice(index, 1);
  }

  function statusOf(cmd, payload) {
    return cmd === CMD_STATUS && payload.length >= 4 ? readU32(payload, 0) : null;
  }

  // The burr is moving or the motor is running: an acknowledgement alone does
  // not count, because the machine acknowledges commands it then drops.
  function isRunningFrame(cmd, payload) {
    return cmd === 0x9e39 || CMD_GRIND_START.indexOf(cmd) >= 0 ||
      statusOf(cmd, payload) === STATUS_GRINDING;
  }

  function isStoppedFrame(cmd, payload) {
    if (CMD_STOPPED.indexOf(cmd) >= 0 || cmd === CMD_NO_BEANS) return true;
    const status = statusOf(cmd, payload);
    return status === STATUS_IDLE || status === STATUS_HOME;
  }

  function isAwakeFrame(cmd) {
    return cmd === CMD_AWAKE || cmd === CMD_STATUS;
  }

  function parseGrind(setting) {
    const grind = Number(setting);
    if (!Number.isInteger(grind) || grind < GRIND_MIN || grind > GRIND_MAX) {
      throw new Error("grind setting must be an integer " + GRIND_MIN + ".." + GRIND_MAX);
    }
    return grind;
  }

  // Mirrors the declared rpmControl descriptor (min/max); the host validates
  // commands the same way, this guard covers direct handler calls.
  function parseRpm(rpm) {
    const value = Number(rpm);
    if (!Number.isInteger(value) || value < RPM_MIN || value > RPM_MAX ||
        (value - RPM_MIN) % RPM_STEP !== 0) {
      throw new Error(
        "rpm must be " + RPM_MIN + ".." + RPM_MAX + " in steps of " + RPM_STEP
      );
    }
    return value;
  }

  return {
    id: "xbloom-grinder.reaplugin",
    version: VERSION,

    onLoad(settings) {
      mockSetting = !!(settings && settings.MockGrinder);
      stopAfter = parseLimit(settings ? settings.StopAfterSeconds : undefined);
      driverFactory = {
        create(device) {
          const deviceId =
            device && typeof device.id === "string" ? device.id : null;
          const isMock = deviceId === MOCK_DEVICE_ID;
          // The overlay's Connect button targets the real device; a mock
          // binding must not overwrite it.
          if (deviceId && !isMock) boundDeviceId = deviceId;
          // Survives reconnects for the life of this binding. Last values the
          // host set are re-sent as one combined 0x1f46 frame per setter.
          let lastGrind = DEFAULT_GRIND;
          let lastRpm = DEFAULT_RPM;
          let active = null;

          // Per-device defaults persisted by the device-settings surface, loaded
          // once per connect so grind/rpm resume across app restarts.
          async function loadDefaults() {
            if (!deviceId) return;
            const stored = parseDefaults(await storageRead(deviceId));
            if (stored) {
              lastGrind = stored.grind;
              lastRpm = stored.rpm;
            }
          }

          // Lets the settings endpoint reach the live instance, so a saved
          // default is reflected without waiting for a reconnect.
          if (deviceId) {
            activeInstances.set(deviceId, {
              applyDefaults(grind, rpm) {
                lastGrind = grind;
                lastRpm = rpm;
                updateLive({ grind: grind, rpm: rpm });
                if (active && !active.stopped) {
                  const state = active;
                  // Send the new target as well, so a saved default is applied
                  // to the grinder instead of only published to Decaid.
                  return write(state, frameSet(grind, rpm))
                    .then(function () {
                      return state.session.publish(snapshot(state, state.phase));
                    })
                    .catch(function () {});
                }
                return Promise.resolve();
              }
            });
          }

          function requireActive() {
            if (!active || active.stopped) {
              throw new Error("xBloom grinder is not connected");
            }
            return active;
          }

          function snapshot(state, phase) {
            return {
              state: phase,
              setting: String(lastGrind),
              rpm: lastRpm
            };
          }

          function write(state, bytes) {
            recordFrame(">", bytes);
            return state.session.gatt.writeWithoutResponse(
              SERVICE_UUID, WRITE_UUID, btoa(String.fromCharCode.apply(null, bytes)));
          }

          // `busy` (burr moving to target) is a newer Decaid state. Older hosts
          // reject it, so fall back to `idle` once and remember.
          let busySupported = null;

          // The time limit counts from when grinding begins. A run that is
          // moving but never reports grinding is timed from its first movement.
          function armLimit(state, ms, tries) {
            clearLimit(state);
            if (stopAfter <= 0) return;
            state.limitTimer = setTimeout(function () {
              state.limitTimer = null;
              limitReached(state, tries);
            }, ms);
          }

          function limitReached(state, tries) {
            if (state.stopped || state.phase === "idle") return;
            // A stop is on its way already: look again once it has had its turn.
            if (state.stopping > 0) {
              armLimit(state, T.limitRetry, tries);
              return;
            }
            log("still running after " + stopAfter + " s - stopping it (try " + tries + ")");
            stopRun(state, true).catch(function (error) {
              log("time limit: " + ((error && error.message) || error));
              if (state.stopped || state.phase === "idle") return;
              if (tries < LIMIT_TRIES) armLimit(state, T.limitRetry, tries + 1);
              else log("time limit: the grinder did not stop after " + tries + " tries");
            });
          }

          function setPhase(state, phase, finished) {
            if (state.phase === phase) return;
            const wasIdle = state.phase === "idle";
            state.phase = phase;
            if (wasIdle) {
              // Movement nobody here asked for: started with the knob.
              beginRecording(state, "grinder", lastGrind, lastRpm, isMock);
              armLimit(state, stopAfter * T.second, 1);
            }
            if (phase === "grinding") {
              if (!state.ground) armLimit(state, stopAfter * T.second, 1);
              state.ground = true;
            }
            let ended = null;
            if (phase === "idle") {
              clearLimit(state);
              // The machine ends a run it finished by itself with the same
              // stop report a commanded STOP gets, so who stopped it decides.
              ended = finished || (state.limitStop ? "limit"
                : state.ground && !state.stopCommanded ? "done" : "stopped");
              state.ground = false;
              state.stopCommanded = false;
              state.limitStop = false;
              endRecording(state, ended);
            }
            updateLive({ phase: phase, finished: ended });
            const attempt = phase === "busy" && busySupported === false ? "idle" : phase;
            // Notification-driven publish; a stale session here must not kill
            // the subscription, so swallow it.
            state.session.publish(snapshot(state, attempt)).catch((error) => {
              if (attempt === "busy" && error && error.code === "invalid_argument") {
                busySupported = false;
                state.session.publish(snapshot(state, "idle")).catch(() => {});
              }
            });
          }

          function onNotify(state, data) {
            if (state.stopped) return;
            const all = decodeBase64(data);
            if (!all) {
              recordFrame("<", null, data);
              return;
            }
            const frames = splitFrames(all);
            for (let i = 0; i < frames.length; i++) {
              if (state.stopped) return;
              recordFrame("<", frames[i], null, i > 0);
              onFrame(state, frames[i]);
            }
          }

          function onFrame(state, bytes) {
            if (bytes.length < 11 || bytes[0] !== 0x58) return;
            const cmd = bytes[3] | (bytes[4] << 8);
            const payload = bytes.slice(10, bytes.length - 2);

            if (cmd === CMD_SLEEPING) {
              if (!state.sleeping) log("machine reports asleep");
              state.sleeping = true;
            } else if (cmd === CMD_AWAKE || cmd === CMD_STATUS) {
              state.sleeping = false;
            }
            settleWaiters(state, cmd, payload);
            if (cmd === CMD_HANDSHAKE || cmd === CMD_SLEEPING || cmd === CMD_AWAKE) return;

            // START first moves the burr to the requested grind size/rpm; real
            // grinding only begins at the reach/grind-start frames, which can
            // take seconds. The move maps to `busy`.
            if (CMD_MOVING.indexOf(cmd) >= 0) {
              setPhase(state, "busy");
              return;
            }
            if (CMD_GRIND_START.indexOf(cmd) >= 0) {
              setPhase(state, "grinding");
              return;
            }
            if (cmd === CMD_STATUS && payload.length >= 4) {
              const status = readU32(payload, 0);
              if (status === STATUS_GRINDING) setPhase(state, "grinding");
              else if (status === STATUS_IDLE || status === STATUS_HOME) {
                if (state.phase !== "idle") log("run ended by status " + status);
                setPhase(state, "idle");
              }
              return;
            }
            if (cmd === CMD_NO_BEANS) {
              log("no beans detected — grinder stopped itself");
              setPhase(state, "idle", "empty");
              // The report can follow the stop report, with the phase idle
              // already: a run that just ended by itself still takes it.
              if (live.finished === "done") updateLive({ finished: "empty" });
              return;
            }
            if (CMD_STOPPED.indexOf(cmd) >= 0) {
              if (state.phase !== "idle") log("run ended by report 0x" + cmd.toString(16));
              setPhase(state, "idle");
              return;
            }
            if (CMD_SET_ACK.indexOf(cmd) >= 0) return;
            if (CMD_HEARTBEAT.indexOf(cmd) >= 0) return;

            if (payload.length >= 4) {
              const value = readU32(payload, 0);
              // Physical dial events; value semantics unconfirmed, so log only.
              if (cmd === CMD_MANUAL_GRIND) {
                log("manual grind size event: " + value);
                return;
              }
              if (cmd === CMD_MANUAL_RPM) {
                log("manual rpm event: " + value);
                return;
              }
            }
            log("<- cmd=0x" + cmd.toString(16) + " payload=" + toHex(payload));
          }

          // The handshake is the only frame known to reach a sleeping machine.
          // Whether it wakes one over a held link is not confirmed, so the
          // outcome is logged and the start goes ahead either way.
          async function wake(state) {
            log("machine reports asleep — sending the handshake to wake it");
            const awake = waitFor(state, isAwakeFrame, T.wake);
            await write(state, frameHandshake());
            if (await awake) {
              state.sleeping = false;
              log("machine reports awake");
            } else {
              log("machine still reports asleep after " + T.wake + " ms");
            }
          }

          // Opens the grind page with the target, lets the page change finish,
          // then sends START and waits for the machine to report movement. One
          // more START follows if it does not; after that the start fails
          // rather than claiming a grind that is not happening.
          async function startWith(grindInput, rpmInput) {
            const state = requireActive();
            const grind = grindInput === null || grindInput === undefined
              ? lastGrind : parseGrind(grindInput);
            const rpm = rpmInput === null || rpmInput === undefined
              ? lastRpm : parseRpm(rpmInput);
            if (state.starting) throw new Error("The grinder is already starting");
            if (state.phase !== "idle") {
              throw new Error("The grinder is already running — stop it first");
            }
            state.starting = true;
            state.stopRequested = false;
            state.stopCommanded = false;
            state.limitStop = false;
            state.ground = false;
            beginRecording(state, "tablet", grind, rpm, isMock);
            try {
              if (state.sleeping) await wake(state);

              await write(state, frameSet(grind, rpm));
              lastGrind = grind;
              lastRpm = rpm;
              await state.session.publish(snapshot(state, state.phase));
              updateLive({ grind: lastGrind, rpm: lastRpm });
              await sleep(T.pageSettle);

              let acked = false;
              for (let attempt = 1; attempt <= 2; attempt++) {
                if (state.stopped) throw new Error("xBloom grinder is not connected");
                if (state.stopRequested) throw new Error("Start cancelled");
                const moved = waitFor(state, function (cmd, payload) {
                  if (cmd === CMD_START) acked = true;
                  return isRunningFrame(cmd, payload);
                }, T.startWait);
                await write(state, frameStart(grind, rpm));
                if (await moved) {
                  log("grinder started (grind=" + grind + " rpm=" + rpm +
                    ", attempt " + attempt + ")");
                  return;
                }
                log("START attempt " + attempt + ": " + (acked
                  ? "acknowledged, but no movement reported"
                  : "no acknowledgement"));
              }
              if (state.stopped) throw new Error("xBloom grinder is not connected");
              // The acknowledgement alone may have marked the burr as moving.
              setPhase(state, "idle");
              throw new Error(acked
                ? "The grinder acknowledged START but did not start. Check the machine and try again."
                : "The grinder did not answer START. Wake the machine or reconnect it, then try again.");
            } catch (error) {
              // A start that never became a run still ends its recording.
              if (state.phase === "idle" && recorder.current && recorder.owner === state) {
                const why = "the start failed: " + ((error && error.message) || error);
                if (recorder.current.ended) recorder.current.ended = why;
                else endRecording(state, why);
              }
              throw error;
            } finally {
              state.starting = false;
            }
          }

          // STOP, sent until the machine reports the stop and stays stopped.
          async function stopRun(state, byLimit) {
            state.stopping += 1;
            try {
              // Cancels a start that is still waiting to send its START.
              state.stopRequested = true;
              if (state.phase !== "idle" || state.starting) state.stopCommanded = true;
              if (state.phase === "idle") {
                // Nothing reported running: send it once, best effort. During
                // a start, look again in case the START had already landed.
                await write(state, frameStop());
                if (!state.starting) return;
                await sleep(T.stopVerify);
                if (state.stopped || state.phase === "idle") return;
              }
              for (let attempt = 1; attempt <= 2; attempt++) {
                // Set again for each attempt: the first stop report clears it,
                // and a run that started again is still one that was stopped.
                state.stopCommanded = true;
                if (byLimit) state.limitStop = true;
                const stopped = waitFor(state, isStoppedFrame, T.stopWait);
                await write(state, frameStop());
                if (!(await stopped)) {
                  log("STOP attempt " + attempt + ": no stop report");
                  continue;
                }
                // A STOP that lands while the machine is still starting is
                // acknowledged and then dropped, so check it stayed stopped.
                await sleep(T.stopVerify);
                if (state.stopped || state.phase === "idle") {
                  log("grinder stopped");
                  return;
                }
                log("grinder started again after STOP — sending it once more");
              }
              throw new Error(
                "The grinder did not confirm the stop. Stop it with the knob on the machine."
              );
            } finally {
              state.stopping -= 1;
            }
          }

          const driver = {
            async connect(session) {
              // An attempt starts from offline: if discovery, subscribe or the
              // first snapshot fails, the live view already reads offline.
              updateLive({ connected: false });
              if (!SERVICE_UUID || !WRITE_UUID || !NOTIFY_UUID) {
                throw new Error("xBloom GATT UUIDs are not configured (see plugin.js)");
              }
              const state = {
                session: session,
                stopped: false,
                phase: "idle",
                waiters: [],
                sleeping: false,
                starting: false,
                stopRequested: false,
                stopCommanded: false,
                ground: false,
                stopping: 0, // stops in flight
                limitTimer: null,
                limitStop: false // the time limit is what is stopping this run
              };
              if (active) retireState(active);
              active = state;
              openStates.push(state);

              await loadDefaults();

              const services = await session.gatt.discoverServices();
              const wanted = normalizeUuid(SERVICE_UUID);
              // The host may report short-form or upper-case UUIDs, so both
              // sides are normalized before the match.
              if (!services.some((uuid) => normalizeUuid(uuid) === wanted)) {
                throw new Error("xBloom vendor service unavailable");
              }
              session.gatt.onDisconnect(() => {
                retireState(state);
                updateLive({ connected: false });
              });
              await session.gatt.subscribe(SERVICE_UUID, NOTIFY_UUID, (data) => {
                onNotify(state, data);
              });

              // Session handshake (8100). Until the machine has seen it, it
              // ignores every other command — which is also why it sends
              // nothing unsolicited on connect. A missing acknowledgement is
              // logged, not fatal: the commands that follow report their own
              // failures.
              const acked = waitFor(state, function (cmd) {
                return cmd === CMD_HANDSHAKE;
              }, T.handshakeAck);
              await write(state, frameHandshake());
              if (await acked) {
                await sleep(T.handshakeSettle);
                log("handshake acknowledged");
              } else {
                log("no handshake acknowledgement within " + T.handshakeAck + " ms");
              }

              // Readiness for a grinder is connect() resolving plus a valid
              // initial snapshot.
              await session.publish(snapshot(state, state.phase));
              updateLive({
                connected: true,
                phase: state.phase,
                finished: null,
                grind: lastGrind,
                rpm: lastRpm
              });
              log("connected (grind=" + lastGrind + " rpm=" + lastRpm + ")");
            },

            disconnect() {
              if (active) retireState(active);
              active = null;
              updateLive({ connected: false });
            },

            // Host handler for `startStop`. The host passes its own payload,
            // which is not a grind or rpm, so it is ignored here.
            start() {
              return startWith(null, null);
            },

            // The overlay's Start button, with the values shown on the page.
            startWith: startWith,

            async stop() {
              return stopRun(requireActive(), false);
            },

            async setGrindSetting(setting) {
              const state = requireActive();
              const grind = parseGrind(setting);
              // Stores the target only — the xBloom does not move to the
              // requested grind/rpm until it starts. The value is committed (and
              // the live view moved) only after the write lands, so a failed
              // write cannot leave memory advertising an un-applied target.
              await write(state, frameSet(grind, lastRpm));
              lastGrind = grind;
              await state.session.publish(snapshot(state, state.phase));
              updateLive({ grind: lastGrind });
            },

            async setRpm(rpm) {
              const state = requireActive();
              const value = parseRpm(rpm);
              // See setGrindSetting: configure only, no movement.
              await write(state, frameSet(lastGrind, value));
              lastRpm = value;
              await state.session.publish(snapshot(state, state.phase));
              updateLive({ rpm: lastRpm });
            },

            // The driver's own view, so the plugin can restore `live` from the
            // real driver after a mock cycle.
            describe() {
              return {
                connected: !!(active && !active.stopped),
                phase: active ? active.phase : "idle",
                grind: lastGrind,
                rpm: lastRpm
              };
            }
          };
          // The `rpm` endpoint posts without a device id; the newest binding
          // owns it, and its setRpm is the same path the host's control setter
          // takes.
          // A real binding becomes the default driver again and supersedes a
          // running mock, so the two cannot fight over the live view.
          if (!isMock) {
            realDriver = driver;
            if (mockOn) stopMock();
          }
          boundDriver = driver;
          return driver;
        }
      };
      const binding = host.devices.bindDriver("xbloom", driverFactory);
      // Restore a persisted mock, or the manifest setting on first boot. Never
      // let it block or fail the load.
      Promise.resolve(binding)
        .then(function () { return storageRead(MOCK_KEY); })
        .then(function (stored) {
          const on = stored === null || stored === undefined
            ? !!(settings && settings.MockGrinder)
            : stored === "1" || stored === true;
          if (on) return startMock();
        })
        .catch(function (error) { log("mock restore skipped: " + error); });
      return binding;
    },

    // Serves the driver's `settings` surface, the Streamline `skin` answer and
    // the `ui` overlay page. Native device management opens the host-built
    // href for the settings surface; other callers can read the same values as
    // JSON.
    __httpRequestHandler(request) {
      if (!request) return jsonResponse(404, { error: "Unknown endpoint" });
      if (request.endpoint === "skin") return jsonResponse(200, skinAnswer());
      if (request.endpoint === "state") return jsonResponse(200, liveState());
      if (request.endpoint === "ui") return handleUi(request);
      if (request.endpoint === "rpm") return handleRpm(request);
      if (request.endpoint === "set-grind") return handleSetGrind(request);
      if (request.endpoint === "start") return handleStart(request);
      if (request.endpoint === "stop") return handleStop(request);
      if (request.endpoint === "mock") return handleMock(request);
      if (request.endpoint === "recording") return handleRecording(request);
      if (request.endpoint === "device-settings") return handleDeviceSettings(request);
      return jsonResponse(404, { error: "Unknown endpoint" });
    },

    onEvent(event) {
      if (!event || typeof event.name !== "string") return;
      const payload = event.payload || {};
      if (event.name === "storageRead") {
        const waiters = pendingReads.get(payload.key);
        if (waiters) {
          pendingReads.delete(payload.key);
          for (const entry of waiters) {
            clearTimeout(entry.timer);
            entry.resolve(payload.value);
          }
        }
      } else if (event.name === "storageWrite") {
        const entry = pendingWrites.shift();
        if (entry) {
          clearTimeout(entry.timer);
          entry.resolve();
        }
      }
    },

    // Host retires any live BLE session on unload; settle and clear plugin
    // requests so an in-flight connect() or settings POST cannot hang across a
    // reload.
    onUnload() {
      for (const waiters of pendingReads.values()) {
        for (const entry of waiters) {
          clearTimeout(entry.timer);
          entry.resolve(null);
        }
      }
      pendingReads.clear();
      for (const entry of pendingWrites.splice(0)) {
        clearTimeout(entry.timer);
        entry.resolve();
      }
      for (const state of openStates.slice()) retireState(state);
      closeRecording();
      recorder.pre.length = 0;
      activeInstances.clear();
      boundDriver = null;
    }
  };
}
