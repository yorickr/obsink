import stylistic from "@stylistic/eslint-plugin";
import sonarjs from "eslint-plugin-sonarjs";
import tseslint from "typescript-eslint";

const blockLike = ["if", "for", "while", "do", "switch", "try", "block-like"];
const declaration = ["const", "let", "var"];

export default tseslint.config(
  { ignores: ["main.js", "node_modules/**", "scripts/**", "src/protocol-constants.ts"] },
  {
    files: ["src/**/*.ts", "test/**/*.ts"],
    languageOptions: { parser: tseslint.parser },
    plugins: { "@stylistic": stylistic, sonarjs },
    rules: {
      "id-length": ["error", { min: 3, exceptions: ["i", "j", "_", "id", "ok", "on", "to", "at", "ws", "db"] }],
      "max-lines-per-function": ["error", { max: 60, skipBlankLines: true, skipComments: true }],
      "max-statements": ["error", 25],
      "max-depth": ["error", 3],
      complexity: ["error", 10],
      "sonarjs/no-duplicate-string": "error",
      "@stylistic/padding-line-between-statements": [
        "error",
        { blankLine: "always", prev: "*", next: "return" },
        { blankLine: "always", prev: "*", next: [...blockLike, "throw"] },
        { blankLine: "always", prev: blockLike, next: "*" },
        { blankLine: "always", prev: declaration, next: "*" },
        { blankLine: "any", prev: declaration, next: declaration },
        { blankLine: "always", prev: "*", next: "function" },
        { blankLine: "always", prev: "function", next: "*" },
      ],
    },
  },
);
