import tseslint from "typescript-eslint";

const toWarn = (v) => {
  const sev = Array.isArray(v) ? v[0] : v;
  if (sev === "off") return v;
  return Array.isArray(v) ? ["warn", ...v.slice(1)] : "warn";
};

const asWarnings = (blocks) =>
  blocks.map((block) =>
    block.rules
      ? {
          ...block,
          rules: Object.fromEntries(
            Object.entries(block.rules).map(([id, v]) => [id, toWarn(v)]),
          ),
        }
      : block,
  );

export default tseslint.config(
  { ignores: ["data/**", "dist/**", "coverage/**", "node_modules/**", "web/**"] },
  ...asWarnings(tseslint.configs.strictTypeChecked),
  {
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ["eslint.config.js"] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/no-use-before-define": [
        "error",
        { functions: false, classes: false, variables: true, typedefs: false },
      ],
      "@typescript-eslint/restrict-template-expressions": [
        "warn",
        { allowNumber: true, allowAny: true },
      ],
    },
  },
  {
    files: ["src/crawlers/**", "src/access/**", "src/identity/**", "src/parser/**"],
    extends: [tseslint.configs.disableTypeChecked],
  },
  {
    files: ["**/*.test.ts", "tests/**"],
    extends: [tseslint.configs.disableTypeChecked],
  },
);
