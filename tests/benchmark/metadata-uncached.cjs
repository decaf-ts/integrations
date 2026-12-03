/* global require, module */
/* eslint-disable @typescript-eslint/no-require-imports */
const {
  Metadata,
  DecorationKeys,
  DecorationState,
  resolvePendingDecorators,
} = require("@decaf-ts/decoration");

// The pre-cache Metadata.get algorithm, retained only as a benchmark control.
// Install before loading the harness; the change stays in its child process.
// All constructors, metadata writes, adapter code and dependencies stay the same.
function installUncachedMetadataLookup() {
  Metadata.get = function get(model, key) {
    if (key === DecorationKeys.CONSTRUCTOR) return this.constr(model);
    const resolvedModel = this.constr(model);
    const constructors = this.collectConstructorChain(resolvedModel);
    constructors
      .filter((c) => this.isDecorated(c) === DecorationState.PENDING)
      .forEach((constructor) => resolvePendingDecorators(constructor));
    if (constructors.length === 0) {
      const fallbackSymbol = Symbol.for(resolvedModel.toString());
      return this.innerGet(fallbackSymbol, key);
    }
    const collectedValues = constructors
      .map((ctor) => this.innerGet(this.Symbol(ctor), key))
      .filter((value) => value !== undefined);
    if (collectedValues.length === 0) return undefined;
    return this.mergeMetadataChain(collectedValues);
  };
}

module.exports = { installUncachedMetadataLookup };
