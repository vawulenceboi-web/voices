import Link from 'next/link'
import { ChevronRight, Mic2, Phone } from 'lucide-react'

const PLACES = [
  { href: '/clips', tint: 'purple', icon: Mic2, title: 'My Voice', text: 'Save a voice and make clips with it' },
  { href: '/calls', tint: 'black', icon: Phone, title: 'Calls', text: 'Call a candidate with live transcript and suggested replies' },
]

export default function Home() {
  return (
    <main className="studio-shell glass">
      <div className="studio-frame phone-test">
        <header className="studio-header"><h1>Voices</h1></header>
        <nav className="home-tiles" aria-label="Apps">
          {PLACES.map(({ href, tint, icon: Icon, title, text }) => (
            <Link key={href} href={href} className={`home-tile ${tint}`}>
              <Icon size={26} />
              <span><b>{title}</b>{text}</span>
              <ChevronRight size={20} />
            </Link>
          ))}
        </nav>
      </div>
    </main>
  )
}
