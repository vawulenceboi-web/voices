import Link from 'next/link'

const TABS = [['/clips', 'My Voice'], ['/calls', 'Calls']]

/** Switches between the owner's two pages. Never shown to candidates. */
export function AppTabs({ current }: { current: string }) {
  return (
    <nav className="app-tabs" aria-label="Apps">
      {TABS.map(([href, name]) => <Link key={href} href={href} aria-current={href === current ? 'page' : undefined}>{name}</Link>)}
    </nav>
  )
}
