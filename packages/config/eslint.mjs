import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import importX from "eslint-plugin-import-x";
import globals from "globals";
import tseslint from "typescript-eslint";

const TS_FILES = ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"];
const JS_FILES = ["**/*.js", "**/*.mjs", "**/*.cjs"];
// Build-tool config files sit outside the app tsconfig; lint them without type
// information instead of widening the compiler project.
const CONFIG_FILES = ["**/*.config.ts", "**/*.config.mts", "**/*.config.cts"];
// Files that may import development-only packages (tests, test helpers, configs, shared presets).
const DEV_DEPENDENCY_FILES = ["**/*.test.*", "**/*.config.*", "**/vitest.config.*", "packages/config/**", "apps/*/src/testing/**"];

const IGNORES = ["**/node_modules/**", "**/dist/**", "**/coverage/**", "apps/api/src/generated/**", "packages/config/test/fixtures/**"];

/**
 * Builds the flat ESLint configuration for the repository.
 * The root config passes its own directory as `tsconfigRootDir` so type-aware
 * linting resolves the workspace tsconfig files consistently from any cwd.
 */
export function createEslintConfig({ tsconfigRootDir }) {
  const importRules = {
    "import-x/no-extraneous-dependencies": [
      "error",
      {
        devDependencies: DEV_DEPENDENCY_FILES,
        optionalDependencies: false,
        peerDependencies: true,
        packageDir: tsconfigRootDir,
      },
    ],
  };

  return tseslint.config(
    { ignores: IGNORES },
    js.configs.recommended,
    ...tseslint.configs.recommendedTypeChecked.map((config) => ({
      ...config,
      files: config.files ?? TS_FILES,
    })),
    {
      files: [...TS_FILES, ...JS_FILES],
      languageOptions: {
        globals: { ...globals.node },
      },
    },
    {
      files: TS_FILES,
      ignores: CONFIG_FILES,
      languageOptions: {
        parserOptions: {
          projectService: true,
          tsconfigRootDir,
        },
      },
      plugins: {
        "import-x": importX,
      },
      rules: {
        ...importRules,
        "@typescript-eslint/no-explicit-any": "error",
        "no-console": "error",
      },
    },
    {
      files: CONFIG_FILES,
      plugins: {
        "import-x": importX,
      },
      rules: {
        ...tseslint.configs.disableTypeChecked.rules,
        ...importRules,
        "@typescript-eslint/no-explicit-any": "error",
        "no-console": "error",
      },
    },
    {
      files: ["apps/api/src/cli/**/*.ts"],
      rules: {
        // Command-line output is the user interface of the seed command.
        "no-console": "off",
      },
    },
    prettier,
  );
}
