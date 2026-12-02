module.exports = {
  root: true,
  env: {
    es6: true,
    node: true,
  },
  extends: [
    "eslint:recommended",
    "plugin:import/errors",
    "plugin:import/warnings",
    "plugin:import/typescript",
    "google",
    "plugin:@typescript-eslint/recommended",
  ],
  parser: "@typescript-eslint/parser",
  parserOptions: {
    project: ["tsconfig.json", "tsconfig.dev.json"],
    sourceType: "module",
  },
  ignorePatterns: [
    "/.eslintrc.js", // This file (typescript-eslint 8 can't type-check it).
    "/lib/**/*", // Ignore built files.
    "/generated/**/*", // Ignore generated files.
  ],
  plugins: [
    "@typescript-eslint",
    "import",
  ],
  rules: {
    "quotes": ["error", "double"],
    "import/no-unresolved": 0,
    "indent": ["error", 2],
    "linebreak-style": 0,
    // typescript-eslint 8 (audit 3 EH-20) changed the default to "all"; keep
    // v7's behavior: an unused catch binding is fine (safePushLink's source is
    // embedded in the service worker, so its catch blocks stay plain).
    "@typescript-eslint/no-unused-vars": ["error", {caughtErrors: "none"}],
  },
};
