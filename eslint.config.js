import hooks from "eslint-plugin-react-hooks";
import ts from "typescript-eslint";
// 只查会导致白屏的 Hooks 用法错误
export default [{ ignores: ["src/components/ui/**"] }, { files: ["src/**/*.{ts,tsx}"], languageOptions: { parser: ts.parser }, plugins: { "react-hooks": hooks }, linterOptions: { reportUnusedDisableDirectives: false }, rules: { "react-hooks/rules-of-hooks": "error" } }];
