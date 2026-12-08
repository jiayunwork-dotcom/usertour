/**
 * Single-scenario runner for the per-init() endpoint configuration regression
 * suite. Spawned once per scenario by env-config.test.mjs so every scenario
 * gets a fresh module registry, a fresh JSDOM window and fresh SDK singletons
 * (the built chunks cache window at module scope, like every browser bundle).
 *
 * Usage: node env-config-runner.mjs <scenario> [json-args]
 * Exit code 0 = scenario passed, 1 = assertion failed (details on stdout).
 * Calls process.exit() itself so Socket.IO's lingering retry timers cannot
 * keep the process alive.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const HERE = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(HERE, '../package.json'), 'utf8'));
const ES_ENTRY = join(HERE, `../dist/${pkg.version}/es2020/usertour.js`);

const args = process.argv[3] ? JSON.parse(process.argv[3]) : {};

/**
 * Every WebSocket the bundle constructed in this scenario. The Socket wrapper
 * forces `transports: ['websocket']`, so this constructor — not an XHR poll —
 * is where the round's WS_URI scheme, host/port and path prefix are observable.
 */
const openedSockets = [];
/** Every stylesheet <link> the bundle appended in this scenario. */
const appendedLinks = [];

const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms));

async function bootBundle({ url = 'https://customer.example/app', envVars } = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url,
    pretendToBeVisual: true,
  });
  const w = dom.window;

  if (envVars !== undefined) {
    w.USERTOURJS_ENV_VARS = envVars;
  }

  const expose = {
    window: w,
    document: w.document,
    location: w.location,
    history: w.history,
    getComputedStyle: w.getComputedStyle.bind(w),
    HTMLElement: w.HTMLElement,
    HTMLIFrameElement: w.HTMLIFrameElement,
    Element: w.Element,
    Node: w.Node,
    CustomEvent: w.CustomEvent,
    MutationObserver: w.MutationObserver,
    requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 16),
    cancelAnimationFrame: clearTimeout,
  };
  for (const [k, v] of Object.entries(expose)) {
    try {
      if (!(k in globalThis) || globalThis[k] == null) globalThis[k] = v;
    } catch {}
  }
  for (const storageKey of ['localStorage', 'sessionStorage']) {
    try {
      if (!(storageKey in globalThis) || globalThis[storageKey] == null) {
        globalThis[storageKey] = w[storageKey];
      }
    } catch {}
  }

  // Records the exact URI the transport was pinned to and never opens a real
  // network connection. engine.io appends `?EIO=4&transport=websocket`.
  // Forced assignment: JSDOM/Node already install a native WebSocket, so a
  // nullish assignment would leave the real implementation in place.
  class FakeWebSocket {
    constructor(uri, protocols) {
      this.url = String(uri);
      this.protocols = protocols;
      this.readyState = 0;
      openedSockets.push(this);
    }
    close() {
      this.readyState = 3;
    }
    send() {}
    addEventListener() {}
    removeEventListener() {}
  }
  w.WebSocket = FakeWebSocket;
  globalThis.WebSocket = FakeWebSocket;

  const shims = {
    matchMedia: () => ({
      matches: false,
      media: '',
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => false,
    }),
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    IntersectionObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  };
  for (const [k, v] of Object.entries(shims)) {
    w[k] ??= v;
    try {
      globalThis[k] ??= v;
    } catch {}
  }

  // Observe stylesheet requests: loadStylesheet() appends a <link rel=stylesheet>.
  const originalAppendChild = w.document.head.appendChild.bind(w.document.head);
  w.document.head.appendChild = (node) => {
    if (node && node.tagName === 'LINK' && node.rel === 'stylesheet') {
      appendedLinks.push(node.href);
    }
    return originalAppendChild(node);
  };

  await import(pathToFileURL(ES_ENTRY).href);
  await settle(50);
  return w;
}

/**
 * Assert the connection the round opened. engine.io's WebSocket URL is
 * `<scheme>://<host><prefix>/socket.io/?EIO=4&transport=websocket`; http(s)
 * WS_URI values are normalized to ws(s) by engine.io while the path prefix the
 * WS_URI carried is preserved verbatim.
 */
const assertConnectionTarget = (expected) => {
  assert.ok(openedSockets.length > 0, 'expected a WebSocket to have been opened');
  const parsed = new URL(openedSockets[0].url);
  assert.equal(parsed.protocol, expected.protocol);
  assert.equal(parsed.host, expected.host);
  assert.ok(
    parsed.pathname.startsWith(expected.pathPrefix),
    `path ${parsed.pathname} does not start with prefix ${expected.pathPrefix}`,
  );
};

const assertConnectionHosts = (allowed) => {
  for (const socket of openedSockets) {
    const host = new URL(socket.url).host;
    assert.ok(allowed.includes(host), `unexpected connection host ${host}`);
  }
};

/** No connection-level request (WebSocket) may exist. */
const assertNoConnection = () => {
  assert.deepEqual(openedSockets, []);
};

const scenarios = {
  async 'load-alone-opens-nothing'() {
    const w = await bootBundle();
    assert.equal(typeof w.usertour?.init, 'function', 'window.usertour must be installed');
    assertNoConnection();
    assert.deepEqual(appendedLinks, [], 'no stylesheet may be requested before init()');
  },

  async 'defaults-to-page-origin'() {
    const w = await bootBundle({ envVars: {} });
    w.usertour.init('env-token');
    void w.usertour.identify('user-1').catch(() => undefined);
    await settle();
    assert.equal(openedSockets.length, 1);
    assertConnectionTarget({
      protocol: 'wss:',
      host: 'customer.example',
      pathPrefix: '/socket.io/',
    });
    w.usertour.reset();
  },

  async 'empty-values-take-defaults'() {
    const w = await bootBundle({ envVars: { WS_URI: '   ', ASSETS_URI: '' } });
    w.usertour.init('env-token');
    void w.usertour.identify('user-1').catch(() => undefined);
    await settle();
    assertConnectionTarget({
      protocol: 'wss:',
      host: 'customer.example',
      pathPrefix: '/socket.io/',
    });
    w.usertour.reset();
  },

  async 'ws-uri-scheme-and-path-prefix'() {
    const expectedByEnv = {
      'https://server.example.net/tunnel/': {
        protocol: 'wss:',
        host: 'server.example.net',
        pathPrefix: '/tunnel/socket.io/',
      },
      'http://server.example.net:8080/root': {
        protocol: 'ws:',
        host: 'server.example.net:8080',
        pathPrefix: '/root/socket.io/',
      },
      'wss://socket.example.org/realtime': {
        protocol: 'wss:',
        host: 'socket.example.org',
        pathPrefix: '/realtime/socket.io/',
      },
      'ws://socket.example.org:9000': {
        protocol: 'ws:',
        host: 'socket.example.org:9000',
        pathPrefix: '/socket.io/',
      },
    };
    const wsUri = args.wsUri;
    const w = await bootBundle({ envVars: { WS_URI: wsUri } });
    w.usertour.init('env-token');
    void w.usertour.identify('user-1').catch(() => undefined);
    await settle();
    assertConnectionTarget(expectedByEnv[wsUri]);
    w.usertour.reset();
  },

  async 'assets-uri-path-prefix-for-css'() {
    const w = await bootBundle({
      envVars: { ASSETS_URI: 'https://cdn.example.com/assets/usertour/' },
    });
    w.usertour.init('env-token');
    void w.usertour.identify('user-1').catch(() => undefined);
    await settle(120);
    assert.ok(appendedLinks.length >= 1, 'the main stylesheet must be requested after identify()');
    assert.match(
      appendedLinks[0],
      new RegExp(
        `^https://cdn\\.example\\.com/assets/usertour/${pkg.version}/es2020/css/index\\.css`,
      ),
      `unexpected stylesheet URL: ${appendedLinks[0]}`,
    );
    w.usertour.reset();
  },

  async 'global-change-mid-session-is-ignored'() {
    const w = await bootBundle({ envVars: { WS_URI: 'https://first.example.com/' } });
    w.usertour.init('env-token');
    void w.usertour.identify('user-1').catch(() => undefined);
    await settle();
    assertConnectionTarget({
      protocol: 'wss:',
      host: 'first.example.com',
      pathPrefix: '/socket.io/',
    });
    const socketsBeforeSwap = openedSockets.length;

    // Swap the global, then call init() again with the SAME token — no reset
    // in between. The live round must keep its frozen WS_URI and must not
    // rebuild the transport (no new WebSocket, no drift on reconnect).
    w.USERTOURJS_ENV_VARS = { WS_URI: 'https://second.example.com/' };
    w.usertour.init('env-token');
    await settle();
    assert.equal(
      openedSockets.length,
      socketsBeforeSwap,
      'a repeat init() with unchanged endpoints must not rebuild the transport',
    );

    // A subsequent identify still connects through the round's frozen host.
    void w.usertour.identify('user-2').catch(() => undefined);
    await settle();
    assertConnectionHosts(['first.example.com']);
    w.usertour.reset();
  },

  async 'reset-then-init-adopts-new-global'() {
    const w = await bootBundle({ envVars: { WS_URI: 'https://first.example.com/' } });
    w.usertour.init('env-token');
    void w.usertour.identify('user-1').catch(() => undefined);
    await settle();
    assert.equal(new URL(openedSockets[0].url).host, 'first.example.com');

    w.usertour.reset();
    w.USERTOURJS_ENV_VARS = { WS_URI: 'https://second.example.com/' };
    w.usertour.init('env-token-2');
    void w.usertour.identify('user-2').catch(() => undefined);
    await settle();

    const hosts = openedSockets.map((s) => new URL(s.url).host);
    assert.ok(hosts.includes('second.example.com'), `expected second host in ${hosts.join(',')}`);
    assertConnectionHosts(['first.example.com', 'second.example.com']);
    w.usertour.reset();
  },

  async 'invalid-field-throws-with-no-requests'() {
    const envVars = args.envVars;
    const w = await bootBundle({ envVars });
    assert.throws(
      () => w.usertour.init('env-token'),
      /usertour\.init\(\)/,
      `expected init() to reject ${JSON.stringify(envVars)}`,
    );
    assertNoConnection();
    assert.deepEqual(appendedLinks, [], `no stylesheet for invalid ${JSON.stringify(envVars)}`);
  },

  async 'same-token-init-with-broken-global-keeps-frozen-round'() {
    const w = await bootBundle({ envVars: { WS_URI: 'https://first.example.com/' } });
    w.usertour.init('env-token');
    void w.usertour.identify('user-1').catch(() => undefined);
    await settle();
    assert.equal(new URL(openedSockets[0].url).host, 'first.example.com');

    // The global becomes invalid mid-round. A same-token init() does not open
    // a new round, so it neither validates the broken global nor disturbs the
    // frozen endpoints — the spec gates config changes behind reset().
    w.USERTOURJS_ENV_VARS = { WS_URI: 'ftp://broken.example.com/' };
    w.usertour.init('env-token');

    void w.usertour.identify('user-1b').catch(() => undefined);
    await settle();
    assertConnectionHosts(['first.example.com']);
    w.usertour.reset();
  },

  async 'new-token-init-with-broken-global-throws-with-no-requests'() {
    const w = await bootBundle({ envVars: { WS_URI: 'https://first.example.com/' } });
    w.usertour.init('env-token');
    void w.usertour.identify('user-1').catch(() => undefined);
    await settle();
    assert.equal(new URL(openedSockets[0].url).host, 'first.example.com');
    const socketsBeforeBadInit = openedSockets.length;
    const linksBeforeBadInit = appendedLinks.length;
    // A different token starts a fresh round: reset() tears the old one down,
    // then the broken global fails validation and the new round makes zero
    // requests.
    w.USERTOURJS_ENV_VARS = { WS_URI: 'ftp://broken.example.com/' };
    assert.throws(() => w.usertour.init('env-token-2'), /usertour\.init\(\)/);
    assert.equal(
      openedSockets.length,
      socketsBeforeBadInit,
      'a failed fresh init() must not open a new connection',
    );
    assert.equal(
      appendedLinks.length,
      linksBeforeBadInit,
      'a failed fresh init() must not request stylesheets',
    );
  },

  async 'identify-after-bare-reset-makes-no-asset-request'() {
    // Mirrors the connection e2e: reset() then identify() with no intervening
    // init(). The retained, disconnected transport reconnects (socket-side),
    // but UI asset work must not start before the next init() selects
    // endpoints for a fresh round.
    const w = await bootBundle({ envVars: { WS_URI: 'https://server.example.com/' } });
    w.usertour.init('env-token');
    void w.usertour.identify('user-1').catch(() => undefined);
    await settle(120);
    assert.ok(appendedLinks.length >= 1, 'the first round loads its stylesheet');
    const linksAtReset = appendedLinks.length;

    w.usertour.reset();
    void w.usertour.identify('user-2').catch(() => undefined);
    await settle(200);
    assert.equal(
      appendedLinks.length,
      linksAtReset,
      'identify() after a bare reset() must not request stylesheets before a new init()',
    );
    w.usertour.reset();
  },

  async 'reset-cancels-queued-round-requests'() {
    const w = await bootBundle({
      envVars: {
        WS_URI: 'https://server.example.com/',
        ASSETS_URI: 'https://cdn.example.com/sdk',
      },
    });
    w.usertour.init('env-token');
    void w.usertour.identify('user-1').catch(() => undefined);
    await settle(120);
    const linksAtReset = appendedLinks.length;
    assert.ok(linksAtReset >= 1, 'the round must have started loading its stylesheet');

    w.usertour.reset();
    // Long enough for a queued retry to have fired had reset() not cancelled
    // the round (the epoch check bails immediately, so no new link appears).
    await settle(300);
    assert.equal(
      appendedLinks.length,
      linksAtReset,
      'reset() must not allow another stylesheet request from the old round',
    );
  },
};

const scenarioName = process.argv[2];
const scenario = scenarios[scenarioName];
if (!scenario) {
  console.error(`unknown scenario: ${scenarioName}; known: ${Object.keys(scenarios).join(', ')}`);
  process.exit(2);
}

try {
  await scenario();
  console.log(`ok - ${scenarioName}`);
  process.exit(0);
} catch (error) {
  console.error(`not ok - ${scenarioName}`);
  console.error(error?.stack ?? String(error));
  process.exit(1);
}
