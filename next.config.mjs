// Multi-core WebAssembly needs cross-origin isolation. Scoped to the on-device
// voice pages and its engine files so the rest of the app is unaffected.
const isolation = [
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  { key: 'Cross-Origin-Embedder-Policy', value: 'require-corp' },
]

/** @type {import('next').NextConfig} */
const nextConfig = {
  images: {
    unoptimized: true,
  },
  async headers() {
    return ['/phone-test', '/lines', '/voice-engine/:path*', '/ort/:path*'].map(source => ({ source, headers: isolation }))
  },
}

export default nextConfig
