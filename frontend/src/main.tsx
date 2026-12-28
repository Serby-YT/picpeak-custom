import { StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './styles/prose-overrides.css'
import './i18n/config'
import App from './App.tsx'

// Short share links (/g/<token>) exist so chat messages stay short. The app
// itself only knows /gallery/<token>, and several places read the address
// directly, so swap it before anything renders.
if (window.location.pathname.startsWith('/g/')) {
  window.history.replaceState(
    null,
    '',
    `/gallery/${window.location.pathname.slice(3)}${window.location.search}${window.location.hash}`
  )
}

// After a new version goes live, a page opened before it still points at the old
// files. Loading one of those fails; a reload fetches the new version. Once per
// minute at most, so a real outage cannot turn into a reload loop.
window.addEventListener('vite:preloadError', (event) => {
  try {
    const last = Number(sessionStorage.getItem('reloaded-for-new-version')) || 0
    if (Date.now() - last < 60_000) return
    sessionStorage.setItem('reloaded-for-new-version', String(Date.now()))
  } catch {
    return
  }
  event.preventDefault()
  window.location.reload()
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/* Waits for the German texts, when those are needed */}
    <Suspense fallback={null}>
      <App />
    </Suspense>
  </StrictMode>,
)
