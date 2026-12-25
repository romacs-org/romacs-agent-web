// Run by ./check.  Imports nothing, so the checkout needs no node_modules.

// Values in, values out: these decide, and the other modules act on it.
const PURE = ["list", "media", "messages", "output", "pieces", "rows", "session", "text-width", "workers"];

const globals = names => Object.fromEntries(names.split(" ").map(name => [name, "readonly"]));
const BROWSER = globals(["AbortController addEventListener cancelAnimationFrame clearTimeout confirm console crypto",
  "dispatchEvent document Event EventTarget fetch getComputedStyle getSelection history IDBObjectStore Image indexedDB",
  "innerHeight innerWidth KeyboardEvent localStorage location matchMedia MutationObserver navigator",
  "performance queueMicrotask requestAnimationFrame ResizeObserver scrollTo scrollY setInterval",
  "setTimeout StorageEvent structuredClone URL visualViewport WebSocket window"].join(" "));
const NODE = globals("Buffer global process setImmediate");

const pure = PURE.map(name => `web/${name}.js`);
const correct = {
  "no-undef": "error",
  "no-unused-vars": ["error", {args: "after-used", argsIgnorePattern: "^_", ignoreRestSiblings: true}],
  "prefer-const": "error",
  "no-var": "error",
  "eqeqeq": ["error", "always", {null: "ignore"}],
  "no-empty": "error",
  "no-unreachable": "error",
  "no-dupe-keys": "error",
  "no-fallthrough": "error",
};

export default [
  {linterOptions: {reportUnusedDisableDirectives: "error"}, rules: correct},
  {files: ["web/*.js"], rules: {"no-shadow": "error"}},
  {files: ["web/*.js"], ignores: pure, languageOptions: {globals: BROWSER}},
  {files: ["tests/**/*.mjs"], languageOptions: {globals: {...BROWSER, ...NODE}}},
  // The pure modules get no browser globals, so no-undef reports the page,
  // storage, network and timers there.  What the language itself offers:
  {files: pure, languageOptions: {globals: globals("URL")}, rules: {
    "no-restricted-globals": ["error", "globalThis"],
    "no-restricted-properties": ["error",
      {object: "Date", property: "now", message: "Take the time as an argument."},
      {object: "Math", property: "random", message: "Take the number as an argument."}],
    "no-restricted-syntax": ["error",
      {selector: "NewExpression[callee.name='Date'][arguments.length=0], CallExpression[callee.name='Date']",
        message: "Take the time as an argument."},
      {selector: "ImportExpression", message: "Import at the top, where the rule below reads it."}],
    "no-restricted-imports": ["error", {patterns: [
      {regex: `^(?!\\./(?:${PURE.join("|")})\\.js$)`, message: "A pure module imports only pure modules (eslint.config.mjs)."}]}],
  }},
];
