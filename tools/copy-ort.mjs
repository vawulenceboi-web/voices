// Copies the ONNX Runtime browser files into public/ort (git-ignored) before dev and build.
import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const from = join(process.cwd(), 'node_modules/onnxruntime-web/dist')
const to = join(process.cwd(), 'public/ort')
mkdirSync(to, { recursive: true })
for (const file of [
  'ort.wasm.bundle.min.mjs',
  'ort.webgpu.bundle.min.mjs',
  'ort-wasm-simd-threaded.mjs',
  'ort-wasm-simd-threaded.wasm',
  'ort-wasm-simd-threaded.asyncify.mjs',
  'ort-wasm-simd-threaded.asyncify.wasm',
]) {
  copyFileSync(join(from, file), join(to, file))
}
