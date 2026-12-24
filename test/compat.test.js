import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const root = new URL("../", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
const lockfile = JSON.parse(await readFile(new URL("package-lock.json", root), "utf8"));
const clientSource = await readFile(new URL("lib/client.js", root), "utf8");

function hasClass(element, token) {
  return (element.className || "").split(/\s+/).includes(token);
}

function matches(element, selector) {
  return selector.split(",").some((part) => matchesSingle(element, part.trim()));
}

function matchesSingle(element, selector) {
  const tokens = selector.match(/(?:\[[^\]]+\]|[^[]+)/g) || [];
  return tokens.every((token) => {
    if (token.startsWith("[")) {
      const match = token.match(/^\[([^~|*^$=\]]+)(?:([*^$]?=)"([^"]*)")?\]$/);
      if (!match) return false;
      const value = element.getAttribute(match[1]);
      if (match[2] === undefined) return value !== null;
      if (value === null) return false;
      if (match[2] === "=") return value === match[3];
      if (match[2] === "*=") return value.includes(match[3]);
      if (match[2] === "^=") return value.startsWith(match[3]);
      if (match[2] === "$=") return value.endsWith(match[3]);
      return false;
    }
    const parts = token.split(".").filter(Boolean);
    return parts.every((name, index) => {
      if (name.startsWith("#")) return element.id === name.slice(1);
      if (name.startsWith("*")) return true;
      if (index === 0) return element.tagName.toLowerCase() === name.toLowerCase();
      return hasClass(element, name);
    });
  });
}

function queryAll(root, selector) {
  const result = [];
  const selectors = selector.split(",").map((part) => part.trim());
  function visit(node) {
    for (const child of node.children) {
      if (selectors.some((item) => matchesWithAncestors(child, item))) result.push(child);
      visit(child);
    }
  }
  visit(root);
  return result;
}

function matchesWithAncestors(element, selector) {
  const parts = selector.split(/\s+/).filter(Boolean);
  if (!matchesSingle(element, parts.at(-1))) return false;
  let current = element.parentElement;
  for (let index = parts.length - 2; index >= 0; index--) {
    while (current && !matchesSingle(current, parts[index])) current = current.parentElement;
    if (!current) return false;
    current = current.parentElement;
  }
  return true;
}

class FakeText {
  constructor(value, ownerDocument) {
    this.nodeType = 3;
    this.nodeValue = value;
    this.parentElement = null;
    this.ownerDocument = ownerDocument;
  }

  get isConnected() {
    return this.parentElement ? this.parentElement.isConnected : false;
  }

  remove() {
    if (!this.parentElement) return;
    const parent = this.parentElement;
    parent.childNodes.splice(parent.childNodes.indexOf(this), 1);
    this.parentElement = null;
    parent.notify({ type: "childList", target: parent, addedNodes: [], removedNodes: [this] });
  }
}

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.nodeType = 1;
    this.tagName = tagName;
    this.ownerDocument = ownerDocument;
    this.parentElement = null;
    this.childNodes = [];
    this.attributes = new Map();
    this.className = "";
    this.style = {
      values: {},
      setProperty: (name, value) => { this.style.values[name] = value; },
      removeProperty: (name) => { delete this.style.values[name]; }
    };
    this.offsetWidth = 0;
    this.dataset = new Proxy({}, {
      get: (_, property) => {
        const name = "data-" + String(property).replace(/[A-Z]/g, (letter) => "-" + letter.toLowerCase());
        return this.attributes.get(name);
      },
      set: (_, property, value) => {
        const name = "data-" + String(property).replace(/[A-Z]/g, (letter) => "-" + letter.toLowerCase());
        this.setAttribute(name, value);
        return true;
      },
      deleteProperty: (_, property) => {
        const name = "data-" + String(property).replace(/[A-Z]/g, (letter) => "-" + letter.toLowerCase());
        this.removeAttribute(name);
        return true;
      }
    });
  }

  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1);
  }

  get isConnected() {
    return this.ownerDocument.documentElement === this || !!this.parentElement?.isConnected;
  }

  appendChild(node) {
    return this.insertBefore(node, null);
  }

  insertBefore(node, reference) {
    if (node.parentElement) node.remove();
    node.parentElement = this;
    const index = reference ? this.childNodes.indexOf(reference) : this.childNodes.length;
    this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, node);
    this.notify({ type: "childList", target: this, addedNodes: [node], removedNodes: [] });
    return node;
  }

  append(...nodes) {
    for (const node of nodes) this.appendChild(node);
  }

  remove() {
    if (!this.parentElement) return;
    const parent = this.parentElement;
    parent.childNodes.splice(parent.childNodes.indexOf(this), 1);
    this.parentElement = null;
    parent.notify({ type: "childList", target: parent, addedNodes: [], removedNodes: [this] });
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  setAttribute(name, value) {
    const oldValue = this.getAttribute(name);
    const stringValue = String(value);
    if (name === "class") this.className = stringValue;
    if (oldValue === stringValue) return;
    this.attributes.set(name, stringValue);
    this.notify({ type: "attributes", target: this, attributeName: name, oldValue });
  }

  removeAttribute(name) {
    if (!this.attributes.has(name)) return;
    const oldValue = this.attributes.get(name);
    this.attributes.delete(name);
    this.notify({ type: "attributes", target: this, attributeName: name, oldValue });
  }

  replaceChildren(...nodes) {
    const removed = this.childNodes.splice(0);
    for (const node of removed) {
      node.parentElement = null;
      if (node.nodeType === 1) this.ownerDocument.stopObserving(node);
    }
    for (const node of nodes) {
      node.parentElement = this;
      this.childNodes.push(node);
    }
    this.notify({ type: "childList", target: this, addedNodes: nodes, removedNodes: removed });
  }

  contains(node) {
    for (let current = node; current; current = current.parentElement) {
      if (current === this) return true;
    }
    return false;
  }

  matches(selector) {
    return matches(this, selector);
  }

  closest(selector) {
    for (let current = this; current; current = current.parentElement) {
      if (matches(current, selector)) return current;
    }
    return null;
  }

  querySelectorAll(selector) {
    return queryAll(this, selector);
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  notify(record) {
    this.ownerDocument.notify(record);
  }
}

class FakeDocument {
  constructor() {
    this.observers = new Set();
    this.documentElement = new FakeElement("html", this);
    this.head = new FakeElement("head", this);
    this.body = new FakeElement("body", this);
    this.documentElement.append(this.head, this.body);
  }

  createElement(tagName) {
    return new FakeElement(tagName, this);
  }

  createTextNode(value) {
    return new FakeText(value, this);
  }

  querySelectorAll(selector) {
    return queryAll(this.documentElement, selector);
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  notify(record) {
    for (const observer of this.observers) observer.deliver(record);
  }

  stopObserving(node) {
    for (const child of node.children) this.stopObserving(child);
  }
}

class FakeMutationObserver {
  constructor(callback, document) {
    this.callback = callback;
    this.document = document;
    this.active = false;
    this.queue = [];
    this.scheduled = false;
  }

  observe() {
    this.active = true;
    this.document.observers.add(this);
  }

  disconnect() {
    this.active = false;
    this.queue = [];
    this.document.observers.delete(this);
  }

  deliver(record) {
    if (!this.active) return;
    this.queue.push(record);
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (!this.active || !this.queue.length) return;
      const records = this.queue.splice(0);
      this.callback(records, this);
    });
  }
}

async function flushMicrotasks(rounds = 8) {
  for (let index = 0; index < rounds; index++) await Promise.resolve();
}

function createHarness() {
  const document = new FakeDocument();
  const timers = new Map();
  let nextTimer = 1;
  const window = {
    setTimeout(callback, delay) {
      const id = nextTimer++;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    }
  };
  const localStorage = {
    values: new Map(),
    getItem(key) { return this.values.has(key) ? this.values.get(key) : null; },
    setItem(key, value) { this.values.set(key, String(value)); }
  };
  const sandbox = {
    window,
    document,
    localStorage,
    setTimeout: window.setTimeout,
    clearTimeout: window.clearTimeout,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    MutationObserver: class extends FakeMutationObserver {
      constructor(callback) { super(callback, document); }
    },
    TextEncoder,
    console,
    queueMicrotask,
    requestAnimationFrame: (callback) => callback(),
    HTMLIFrameElement: class {}
  };
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: () => [0, () => {}]
  };
  sandbox.__React = React;
  sandbox.React = React;
  sandbox.window.React = React;
  let registration;
  sandbox.window.__ModuleLoader__ = { load(value) { registration = value; } };

  vm.runInNewContext(clientSource, sandbox, { filename: "lib/client.js" });
  const exports = registration.factory((name) => {
    if (name === "react") return React;
    throw new Error("unexpected require: " + name);
  });
  const cleanups = [];
  const registrations = [];
  const ctx = {
    effect(factory) {
      const cleanup = factory();
      if (typeof cleanup === "function") cleanups.push(cleanup);
    },
    locale: {
      register: () => () => {},
      bind: () => (key) => key
    },
    slots: {
      inject: (name, callback) => callback(),
      register: (options, component) => {
        registrations.push({ options, component });
        return () => {};
      }
    }
  };
  exports.apply(ctx);

  return {
    document,
    timers,
    registrations,
    storage: localStorage,
    React,
    runTimers(delay) {
      for (const [id, timer] of [...timers]) {
        if (delay !== undefined && timer.delay > delay) continue;
        timers.delete(id);
        timer.callback();
      }
    },
    dispose() {
      for (const cleanup of cleanups.reverse()) cleanup();
    }
  };
}

function makeShimmer(document, label = "Deep diving") {
  const running = document.createElement("div");
  running.setAttribute("data-chat-running", "");
  const status = document.createElement("span");
  status.setAttribute("role", "status");
  status.appendChild(document.createTextNode("Deep diving"));
  const divider = document.createElement("span");
  divider.setAttribute("aria-hidden", "true");
  const content = document.createElement("span");
  const root = document.createElement("span");
  root.setAttribute("data-shimmer", "");
  const textWrapper = document.createElement("span");
  const visible = document.createElement("span");
  visible.appendChild(document.createTextNode(label));
  textWrapper.appendChild(visible);
  const decoration = document.createElement("span");
  decoration.setAttribute("aria-hidden", "true");
  decoration.setAttribute("inert", "inert");
  const sweep = document.createElement("span");
  const highlight = document.createElement("span");
  const decorativeText = document.createElement("span");
  decorativeText.setAttribute("data-shimmer-text", label);
  highlight.appendChild(decorativeText);
  sweep.appendChild(highlight);
  decoration.appendChild(sweep);
  root.append(textWrapper, decoration);
  content.append(root);
  running.append(status, divider, content);
  document.body.appendChild(running);
  return { running, root, visible, visibleText: visible.childNodes[0], decorativeText };
}

async function captureShimmer(harness, shimmer) {
  await flushMicrotasks();
  harness.runTimers(150);
  await flushMicrotasks();
  return shimmer;
}

function renderSettings(harness) {
  const registration = harness.registrations.find((item) => item.options.name === "settings.section");
  assert.ok(registration, "settings.section registration should exist");
  return registration.component({ t: (key) => key });
}

function findNode(tree, predicate) {
  if (!tree || typeof tree !== "object") return null;
  if (predicate(tree)) return tree;
  for (const child of tree.children || []) {
    const found = findNode(child, predicate);
    if (found) return found;
  }
  return null;
}

test("manifest targets DSH 0.3 shared modules and React 19", () => {
  assert.deepEqual(manifest.dsh.client.inject, [
    "@deepseek-ai/dsh-client-ui-slots",
    "@deepseek-ai/dsh-client-locale"
  ]);
  assert.equal(manifest.engines.dsh, ">=0.3.0-rc.4 <0.4.0");
  assert.equal(manifest.peerDependencies["@deepseek-ai/dsh-client-runtime"], undefined);
  assert.equal(manifest.peerDependencies.react, "^19.3.1");
  assert.equal(lockfile.packages[""].peerDependencies["@deepseek-ai/dsh-client-runtime"], undefined);
  assert.equal(lockfile.packages[""].peerDependencies.react, "^19.3.1");
});

test("takes over DSH 0.3 TextShimmer visible and decorative text", async () => {
  const harness = createHarness();
  const shimmer = makeShimmer(harness.document, "Deep diving for 12s ···");

  await captureShimmer(harness, shimmer);
  const expected = shimmer.visibleText.nodeValue;
  assert.notEqual(expected, "Deep diving for 12s ···");
  assert.ok(expected.endsWith("..."));
  assert.equal(shimmer.decorativeText.getAttribute("data-shimmer-text"), expected);
  assert.equal(shimmer.root.dataset.dshTspAnimation, "true");
  assert.equal(shimmer.root.style.values["--dsh-tsp-duration"], "1800ms");
  harness.dispose();
});

test("reapplies phrase after React updates the timer label", async () => {
  const harness = createHarness();
  const shimmer = makeShimmer(harness.document);
  await captureShimmer(harness, shimmer);
  const phrase = shimmer.visibleText.nodeValue;

  shimmer.visibleText.nodeValue = "Deep diving for 13s ···";
  shimmer.visibleText.parentElement.notify({
    type: "characterData",
    target: shimmer.visibleText
  });
  await flushMicrotasks();
  assert.equal(shimmer.visibleText.nodeValue, phrase);

  shimmer.decorativeText.setAttribute("data-shimmer-text", "Deep diving for 14s ···");
  await flushMicrotasks();
  assert.equal(shimmer.decorativeText.getAttribute("data-shimmer-text"), phrase);
  harness.dispose();
});

test("restores native text when disabled and reapplies when enabled", async () => {
  const harness = createHarness();
  const shimmer = makeShimmer(harness.document, "Deep diving for 15s ···");
  await captureShimmer(harness, shimmer);
  const phrase = shimmer.visibleText.nodeValue;

  assert.equal(shimmer.root.dataset.dshTspAnimation, "true");

  const settings = renderSettings(harness);
  const toggle = findNode(settings, (node) => node.type === "input" && node.props?.id === "dsh-tsp-enabled");
  assert.ok(toggle, "enable checkbox should exist");
  toggle.props.onChange({ target: { checked: false } });
  assert.equal(shimmer.visibleText.nodeValue, "Deep diving...");
  assert.equal(shimmer.decorativeText.getAttribute("data-shimmer-text"), "Deep diving...");
  assert.equal(shimmer.root.dataset.dshTspAnimation, undefined);

  shimmer.visibleText.nodeValue = "Deep diving for 16s ···";
  shimmer.decorativeText.setAttribute("data-shimmer-text", "Deep diving for 16s ···");
  await flushMicrotasks();
  assert.equal(shimmer.visibleText.nodeValue, "Deep diving for 16s ···");

  toggle.props.onChange({ target: { checked: true } });
  assert.notEqual(shimmer.visibleText.nodeValue, "Deep diving for 16s ···");
  assert.ok(shimmer.visibleText.nodeValue.endsWith("..."));
  assert.equal(shimmer.decorativeText.getAttribute("data-shimmer-text"), shimmer.visibleText.nodeValue);
  assert.equal(shimmer.root.dataset.dshTspAnimation, "true");

  toggle.props.onChange({ target: { checked: false } });
  assert.equal(shimmer.visibleText.nodeValue, "Deep diving...");
  assert.equal(shimmer.decorativeText.getAttribute("data-shimmer-text"), "Deep diving...");

  toggle.props.onChange({ target: { checked: true } });
  assert.notEqual(shimmer.visibleText.nodeValue, "Deep diving for 16s ···");
  await flushMicrotasks();

  harness.dispose();
  assert.equal(shimmer.visibleText.nodeValue, "Deep diving...");
  assert.equal(shimmer.decorativeText.getAttribute("data-shimmer-text"), "Deep diving...");
  assert.equal(shimmer.root.dataset.dshTspAnimation, undefined);
});

test("restores native text while RunningStatus is holding", async () => {
  const harness = createHarness();
  const shimmer = makeShimmer(harness.document, "Deep diving for 20s ···");
  await captureShimmer(harness, shimmer);
  assert.notEqual(shimmer.visibleText.nodeValue, "Deep diving for 20s ···");

  shimmer.running.setAttribute("data-holding", "");
  await flushMicrotasks();
  assert.equal(shimmer.visibleText.nodeValue, "Deep diving...");
  assert.equal(shimmer.decorativeText.getAttribute("data-shimmer-text"), "Deep diving...");
  assert.equal(shimmer.root.dataset.dshTspAnimation, undefined);

  shimmer.running.removeAttribute("data-holding");
  await flushMicrotasks();
  harness.runTimers(150);
  await flushMicrotasks();
  assert.notEqual(shimmer.visibleText.nodeValue, "Deep diving for 20s ···");
  assert.ok(shimmer.visibleText.nodeValue.endsWith("..."));
  harness.dispose();
});

test("re-captures a replaced visible text node without losing the active phrase", async () => {
  const harness = createHarness();
  const shimmer = makeShimmer(harness.document, "Deep diving for 21s ···");
  await captureShimmer(harness, shimmer);
  const phrase = shimmer.visibleText.nodeValue;

  const replacement = harness.document.createElement("span");
  replacement.appendChild(harness.document.createTextNode("Deep diving for 22s ···"));
  shimmer.visible.replaceChildren(replacement);
  await flushMicrotasks();
  harness.runTimers(150);
  await flushMicrotasks();

  assert.equal(replacement.childNodes[0].nodeValue, phrase);
  assert.equal(shimmer.decorativeText.getAttribute("data-shimmer-text"), phrase);
  harness.dispose();
  assert.equal(replacement.childNodes[0].nodeValue, "Deep diving...");
});

test("restores text when the RunningStatus container becomes aria-hidden", async () => {
  const harness = createHarness();
  const shimmer = makeShimmer(harness.document, "Deep diving for 23s ···");
  await captureShimmer(harness, shimmer);
  assert.notEqual(shimmer.visibleText.nodeValue, "Deep diving for 23s ···");

  shimmer.running.setAttribute("aria-hidden", "true");
  await flushMicrotasks();
  assert.equal(shimmer.visibleText.nodeValue, "Deep diving...");
  assert.equal(shimmer.decorativeText.getAttribute("data-shimmer-text"), "Deep diving...");
  assert.equal(shimmer.root.dataset.dshTspAnimation, undefined);
  harness.dispose();
});

test("takes over and restores the legacy turnStatus DOM", async () => {
  const harness = createHarness();
  const legacy = harness.document.createElement("div");
  legacy.setAttribute("role", "status");
  legacy.setAttribute("class", "Md3f7G_turnStatus");
  const text = harness.document.createTextNode("Deep diving");
  legacy.appendChild(text);
  harness.document.body.appendChild(legacy);
  await captureShimmer(harness, {});

  assert.ok(text.nodeValue.endsWith("..."));
  assert.notEqual(text.nodeValue, "Deep diving...");
  assert.equal(legacy.dataset.dshTspAnimation, "true");
  harness.dispose();
  assert.equal(text.nodeValue, "Deep diving...");
  assert.equal(legacy.dataset.dshTspAnimation, undefined);
});
