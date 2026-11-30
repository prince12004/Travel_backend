// Bundles the workspace packages (@travel/*, TypeScript source) into the server build;
// everything else stays in node_modules.
const nodeExternals = require("webpack-node-externals");
const fs = require("fs");
const path = require("path");

// node_modules may sit next to this file (standalone repository) or at the
// monorepo root (npm workspaces hoist packages there); use whichever exist.
const moduleDirs = [path.resolve(__dirname, "node_modules"), path.resolve(__dirname, "../../node_modules")].filter((dir) => fs.existsSync(dir));

module.exports = (options) => ({
  ...options,
  externals: moduleDirs.map((modulesDir) => nodeExternals({ modulesDir, allowlist: [/^@travel\//] })),
  resolve: { ...options.resolve, extensions: [".ts", ".js", ".json"] },
});
