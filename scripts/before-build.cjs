// electron-builder beforeBuild hook: returning false skips native rebuilds and electron-builder's own
// node_modules collector; scripts/after-pack.cjs populates the exact shipped dependency closure instead.
module.exports = async () => false
