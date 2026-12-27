import { createEslintConfig } from "./packages/config/eslint.mjs";

export default createEslintConfig({ tsconfigRootDir: import.meta.dirname });
