import type { Metadata } from 'next'

export const metadata: Metadata = {
  title: 'My Voice',
  description: 'Make clips in a saved voice.',
  manifest: '/clips.webmanifest',
  icons: { apple: '/apple-icon.png' },
  appleWebApp: { capable: true, title: 'My Voice', statusBarStyle: 'default' },
}

export default function ClipsLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return children
}
