import { setFlagsFromString } from "node:v8";

// Keeps libpg-query's WebAssembly on V8's baseline tier (Liftoff). With
// dynamic tier-up, a few dozen plan parses make V8 recompile the parser's
// largest function with TurboFan on background threads, and that compile
// alone peaked at 0.6 to 1 GiB of native memory, past the api's 512 MiB
// container limit, which OOM-killed it. Liftoff parses a compiled plan as
// fast, about 0.03 ms on Node 24.22. V8 reads these flags when a module is
// compiled, so every module that imports libpg-query imports this one first;
// node rejects them in NODE_OPTIONS, and every launcher of dist/main.js gets
// them this way. libpg-query is the api's only WebAssembly.
setFlagsFromString("--no-wasm-tier-up --no-wasm-dynamic-tiering");
