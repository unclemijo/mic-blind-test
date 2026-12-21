const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const submission = script.slice(
  script.indexOf("async function sendRatings(who)"),
  script.indexOf('document.getElementById("copy").addEventListener')
);

test("the complete inline script has valid syntax", () => {
  new vm.Script(script);
});

const cases = [
  { name: "boolean success", body: { success: true }, message: /accepted for delivery/ },
  { name: "string success", body: { success: "true" }, message: /accepted for delivery/ },
  { name: "boolean rejection", body: { success: false }, message: /did not confirm/ },
  { name: "string rejection", body: { success: "false" }, message: /did not confirm/ },
  { name: "missing success", body: {}, message: /did not confirm/ },
  { name: "null JSON", body: null, message: /did not confirm/ },
  { name: "unexpected success value", body: { success: 1 }, message: /did not confirm/ },
  { name: "HTML or malformed JSON", invalid: true, message: /unreadable response/ },
  { name: "HTTP error", status: 503, message: /HTTP 503/ },
  { name: "rate limit", status: 429, message: /HTTP 429/ },
  { name: "network failure", network: true, message: /network error/ },
  { name: "timeout waiting for headers", timeout: "headers", message: /timed out after 25 seconds/ },
  { name: "timeout reading the response body", timeout: "body", message: /timed out after 25 seconds/ }
];

for (const scenario of cases) {
  test(scenario.name, async () => {
    let handler, timerCallback, timerDelay, cleared, calls = 0, revealed = 0;
    const requests = [];
    const timerHandle = {};
    const radios = [{ disabled: false }, { disabled: false }];
    const resets = [{ hidden: false }, { hidden: false }];
    const selectors = new Map([
      [".rate input", radios],
      ["button.reset", resets]
    ]);
    const nodes = {
      send: {
        disabled: false,
        textContent: "Send my ratings",
        addEventListener(event, callback) {
          assert.equal(event, "click");
          handler = callback;
        }
      },
      status: { textContent: "" },
      listener: { value: "  Test Listener  ", readOnly: false },
      copy: { disabled: false }
    };
    const waitForAbort = signal => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const context = vm.createContext({
      AbortController,
      SyntaxError,
      WEB3FORMS_KEY: "test-only-access-key",
      summary: () => "Seth:\n  Clip 1: A9=3",
      rawResults: who => ({ listener: who }),
      showResults: () => { revealed++; },
      document: {
        getElementById: id => nodes[id],
        querySelectorAll: selector => {
          assert.ok(selectors.has(selector), `Unexpected selector: ${selector}`);
          return selectors.get(selector);
        }
      },
      setTimeout(callback, delay) {
        timerCallback = callback;
        timerDelay = delay;
        return timerHandle;
      },
      clearTimeout(handle) { cleared = handle; },
      async fetch(url, options) {
        calls++;
        requests.push({ url, options });
        if (scenario.network) throw new TypeError("Failed to fetch");
        if (scenario.timeout === "headers") return waitForAbort(options.signal);
        return {
          ok: !scenario.status,
          status: scenario.status || 200,
          async json() {
            if (scenario.timeout === "body") return waitForAbort(options.signal);
            if (scenario.invalid) throw new SyntaxError("Unexpected token <");
            return scenario.body;
          }
        };
      }
    });
    vm.runInContext("let sent = false;\n" + submission, context);
    const attempt = handler();
    assert.equal(timerDelay, 25000);
    assert.equal(nodes.send.disabled, true);
    assert.equal(nodes.send.textContent, "Finished");
    assert.equal(nodes.listener.readOnly, true);
    assert.ok(radios.every(radio => radio.disabled));
    assert.ok(resets.every(button => button.hidden), "reset buttons stay hidden once the key is revealed");
    assert.equal(revealed, 1);
    if (scenario.timeout) {
      await new Promise(resolve => setImmediate(resolve));
      timerCallback();
    }
    await attempt;
    assert.equal(requests.length, 1);
    const { url, options } = requests[0];
    assert.equal(url, "https://api.web3forms.com/submit");
    assert.equal(options.method, "POST");
    assert.equal(options.headers["Content-Type"], "application/json");
    assert.equal(options.headers.Accept, "application/json");
    assert.ok(options.signal instanceof AbortSignal);
    const payload = JSON.parse(options.body);
    assert.equal(payload.access_key, "test-only-access-key");
    assert.equal(payload.subject, "Mic blind test ratings from Test Listener");
    assert.equal(payload.from_name, "Mic Blind Test");
    assert.equal(payload.name, "Test Listener");
    assert.equal(payload.ratings, "Seth:\n  Clip 1: A9=3");
    assert.equal(JSON.parse(payload.data).listener, "Test Listener");
    for (const field of ["_subject", "_template", "_captcha"]) {
      assert.equal(Object.hasOwn(payload, field), false);
    }
    assert.equal(cleared, timerHandle);
    assert.match(nodes.status.textContent, scenario.message);
    assert.equal(nodes.copy.disabled, false);
    if (scenario.body?.success !== true && scenario.body?.success !== "true") {
      assert.match(nodes.status.textContent, /Press Copy my ratings/);
      assert.doesNotMatch(nodes.status.textContent, /accepted for delivery/);
    }
    await handler();
    assert.equal(calls, 1, "finishing again must not send a duplicate");
  });
}
