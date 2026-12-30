const TABS = [['/clips', 'My Voice'], ['/lines', 'Lines'], ['/calls', 'Calls']]

/** Switches between the owner's pages. Never shown to candidates. */
export function AppTabs({ current }: { current: string }) {
  return (
    <nav className="app-tabs" aria-label="Apps">
      {/* Full page loads: the isolation Lines needs is set by headers. */}
      {TABS.map(([href, name]) => <a key={href} href={href} aria-current={href === current ? 'page' : undefined}>{name}</a>)}
    </nav>
  )
}
