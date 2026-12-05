// ESLint 10 flat config for Cloud Functions.
// The rules are those of the old .eslintrc.js: eslint:recommended, import errors and
// warnings (eslint-plugin-import-x, which supports ESLint 10), Google style and typescript-eslint's recommended set, with the same overrides.
import js from "@eslint/js";
import google from "eslint-config-google";
import {importX} from "eslint-plugin-import-x";
import globals from "globals";
import tseslint from "typescript-eslint";

// ESLint removed require-jsdoc and valid-jsdoc (v9); Google's config still names them.
const {"require-jsdoc": _requireJsdoc, "valid-jsdoc": _validJsdoc, ...googleRules} =
  google.rules;

export default tseslint.config(
  {ignores: ["lib/**", "generated/**", "eslint.config.mjs"]},
  js.configs.recommended,
  importX.flatConfigs.errors,
  importX.flatConfigs.warnings,
  importX.flatConfigs.typescript,
  {rules: googleRules},
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{js,ts}"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: {...globals.node, ...globals.es2015},
      parserOptions: {
        project: ["tsconfig.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "quotes": ["error", "double"],
      "import-x/no-unresolved": 0,
      "indent": ["error", 2],
      "linebreak-style": 0,
      // Keep typescript-eslint 7's behavior: an unused catch binding is fine
      // (safePushLink's source is embedded in the service worker, so its catch
      // blocks stay plain).
      "@typescript-eslint/no-unused-vars": ["error", {caughtErrors: "none"}],
    },
  },
);
