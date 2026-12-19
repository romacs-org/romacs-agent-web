# Chromium smoke tests

Use current Node.js and Playwright 1.48+ with WebSocket routing.
From the checkout, with a system Chromium installation, run

```sh
qa=$(mktemp -d)
npm install --prefix "$qa" playwright
NODE_PATH="$qa/node_modules" CHROMIUM_PATH=/usr/bin/chromium node --test tests/browser/*.test.mjs
```

Without system Chromium, run `"$qa/node_modules/.bin/playwright" install chromium`
and omit `CHROMIUM_PATH` from the test command.
Each page loads the checkout's web assets through Playwright routes,
with synthetic sessions, workflows and events from fake-relay.mjs.
No service or login is needed. The Python tests cover HTTP on Unix sockets.
