import { fileURLToPath, URL } from "node:url";

import js from "@eslint/js";
import stylistic from "@stylistic/eslint-plugin";
import { defineConfig, includeIgnoreFile } from "eslint/config";
import importPlugin from "eslint-plugin-import-x";
import tseslint from "typescript-eslint";

import { workspaceBoundaries } from "./tooling/workspace-boundaries.mjs";

const FUNCTION_DECLARATION = {
  selector:
    'FunctionDeclaration, :matches(ExportNamedDeclaration, ExportDefaultDeclaration)[declaration.type="FunctionDeclaration"]',
};

// Separate module-level implementations, including function-valued bindings and test cases.
const MODULE_BLOCK = {
  selector: [
    "Program > :matches(FunctionDeclaration, ClassDeclaration)",
    'Program > :matches(ExportNamedDeclaration, ExportDefaultDeclaration):matches([declaration.type="FunctionDeclaration"], [declaration.type="ClassDeclaration"])',
    "Program > VariableDeclaration:has(VariableDeclarator > :matches(ArrowFunctionExpression, FunctionExpression).init)",
    "Program > ExportNamedDeclaration:has(> VariableDeclaration > VariableDeclarator > :matches(ArrowFunctionExpression, FunctionExpression).init)",
    "Program > ExpressionStatement:has(> CallExpression > :matches(ArrowFunctionExpression, FunctionExpression))",
  ].join(", "),
};

export default defineConfig(
  includeIgnoreFile(fileURLToPath(new URL(".prettierignore", import.meta.url))),
  js.configs.recommended,
  {
    files: ["{apps,packages}/*/**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}"],
    plugins: {
      pilot: { rules: { "workspace-boundaries": workspaceBoundaries } },
    },
    rules: { "pilot/workspace-boundaries": "error" },
  },
  {
    files: ["**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}"],
    plugins: { "@stylistic": stylistic, import: importPlugin },
    rules: {
      "import/no-cycle": "error",
      "import/order": [
        "error",
        {
          groups: [
            "builtin",
            "external",
            "internal",
            "parent",
            "sibling",
            "index",
            "type",
          ],
          alphabetize: { order: "asc", caseInsensitive: true },
          "newlines-between": "always",
        },
      ],
      complexity: ["error", 20],
      "max-depth": ["warn", 4],
      "no-eval": "error",
      "no-promise-executor-return": "error",
      "array-callback-return": "error",
      "prefer-const": "error",
      eqeqeq: ["error", "always"],
      "@stylistic/padding-line-between-statements": [
        "error",
        {
          blankLine: "always",
          prev: FUNCTION_DECLARATION,
          next: FUNCTION_DECLARATION,
        },
        { blankLine: "always", prev: MODULE_BLOCK, next: "*" },
        { blankLine: "always", prev: "*", next: MODULE_BLOCK },
        {
          blankLine: "any",
          prev: "function-overload",
          next: FUNCTION_DECLARATION,
        },
      ],
      "@stylistic/lines-between-class-members": [
        "error",
        { enforce: [{ blankLine: "always", prev: "method", next: "method" }] },
      ],
    },
  },
  {
    files: ["**/*.{js,mjs,cjs,jsx}"],
    languageOptions: {
      globals: { setTimeout: "readonly", setInterval: "readonly" },
    },
    rules: {
      "no-new-func": "error",
      "no-implied-eval": "error",
    },
  },
  {
    files: ["**/*.jsx"],
    languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
  },
  {
    files: ["**/*.{ts,mts,cts,tsx}"],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: { parserOptions: { projectService: true } },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/consistent-type-exports": "error",
      "@typescript-eslint/switch-exhaustiveness-check": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/no-unnecessary-condition": "warn",
      "@typescript-eslint/prefer-nullish-coalescing": "error",
      "@typescript-eslint/prefer-optional-chain": "error",
      "@typescript-eslint/explicit-function-return-type": [
        "error",
        { allowExpressions: true },
      ],
      "@typescript-eslint/return-await": ["error", "in-try-catch"],
      "@typescript-eslint/no-shadow": "error",
      "@typescript-eslint/naming-convention": [
        "error",
        { selector: "variable", format: ["camelCase", "UPPER_CASE"] },
        { selector: "function", format: ["camelCase"] },
        { selector: "typeLike", format: ["PascalCase"] },
      ],
      curly: ["error", "all"],
    },
  },
);
