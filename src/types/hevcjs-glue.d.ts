// Emscripten module factory shipped as @hevcjs/core/wasm/hevc-decode.js.
declare module 'hevcjs-glue' {
  const factory: (opts?: Record<string, unknown>) => Promise<unknown>;
  export default factory;
}
